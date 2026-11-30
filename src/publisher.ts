import { PubSub } from "@google-cloud/pubsub";
import {
  FirehoseClient,
  PutRecordCommand,
} from "@aws-sdk/client-firehose";
import type { Envelope } from "./envelope.js";
import type { DeadLetterEnvelope } from "./deadletter.js";

/** Enqueues an envelope for downstream processing. */
export interface Publisher {
  publishEvent(envelope: Envelope): Promise<void>;
  /**
   * Enqueue a validate-stage dead-letter record (FGP-11). Implementations may
   * no-op when no dead-letter topic is configured (warehouse-only degrade).
   */
  publishDeadLetter(record: DeadLetterEnvelope): Promise<void>;
}

/**
 * Warehouse-only degrade: selected when `FGP_PUBSUB_TOPIC` is empty (the
 * Pub/Sub buffer is disabled in the IaC). Publishing is a no-op — matching the
 * gateway.tf comment "the gateway can no-op or buffer accordingly".
 */
export class NoopPublisher implements Publisher {
  async publishEvent(_envelope: Envelope): Promise<void> {
    // Intentionally does nothing.
  }

  async publishDeadLetter(_record: DeadLetterEnvelope): Promise<void> {
    // Intentionally does nothing.
  }
}

/**
 * Publishes to a Pub/Sub topic by short name. The `@google-cloud/pubsub`
 * client resolves the project from ADC / the metadata server on Cloud Run, so
 * only the topic name is needed here. The client is constructed lazily so that
 * importing this module (e.g. in tests) never touches credentials or network.
 *
 * A separate dead-letter topic carries validate-stage rejects. When it is unset
 * (empty `FGP_DEADLETTER_TOPIC`), {@link publishDeadLetter} no-ops — matching
 * the warehouse-only degrade for the main event path.
 */
export class PubSubPublisher implements Publisher {
  private client?: PubSub;
  private readonly clientFactory: () => PubSub;

  constructor(
    private readonly topicName: string,
    clientFactory?: () => PubSub,
    private readonly deadLetterTopicName?: string,
  ) {
    this.clientFactory = clientFactory ?? (() => new PubSub());
  }

  private getClient(): PubSub {
    if (!this.client) this.client = this.clientFactory();
    return this.client;
  }

  async publishEvent(envelope: Envelope): Promise<void> {
    // `json` publishes the envelope as a JSON object (not a stringified
    // string), which is what the BigQuery subscription expects.
    await this.getClient()
      .topic(this.topicName)
      .publishMessage({ json: envelope });
  }

  async publishDeadLetter(record: DeadLetterEnvelope): Promise<void> {
    // No dead-letter topic ⇒ no-op (warehouse-only / topic-disabled degrade).
    if (!this.deadLetterTopicName) return;
    await this.getClient()
      .topic(this.deadLetterTopicName)
      .publishMessage({ json: record });
  }
}

/**
 * The slice of the AWS SDK Firehose client this publisher uses. Narrowed to
 * `send(PutRecordCommand)` so tests can inject a fake without the SDK's types.
 */
export interface FirehoseSender {
  send(command: PutRecordCommand): Promise<unknown>;
}

/**
 * Publishes to an Amazon Data Firehose delivery stream (the AWS replacement for
 * the Pub/Sub buffer). The stream's destination is Snowflake, which maps each
 * record's top-level JSON keys onto `raw_pixel_events` columns, so the envelope
 * is sent as ONE JSON object per record. A trailing newline keeps records
 * line-delimited if the stream ever falls back to / backs up into S3.
 *
 * The AWS client resolves region + credentials from the default chain (the ECS
 * task role on Fargate) and is constructed lazily, so importing this module (e.g.
 * in tests) never touches credentials or network — exactly like
 * {@link PubSubPublisher}.
 *
 * A separate dead-letter stream carries validate-stage rejects. When it is unset
 * (empty `FGP_FIREHOSE_DEADLETTER_STREAM`), {@link publishDeadLetter} no-ops.
 */
export class FirehosePublisher implements Publisher {
  private client?: FirehoseSender;
  private readonly clientFactory: () => FirehoseSender;

  constructor(
    private readonly streamName: string,
    clientFactory?: () => FirehoseSender,
    private readonly deadLetterStreamName?: string,
  ) {
    this.clientFactory = clientFactory ?? (() => new FirehoseClient({}));
  }

  private getClient(): FirehoseSender {
    if (!this.client) this.client = this.clientFactory();
    return this.client;
  }

  private async put(stream: string, record: unknown): Promise<void> {
    await this.getClient().send(
      new PutRecordCommand({
        DeliveryStreamName: stream,
        Record: { Data: Buffer.from(JSON.stringify(record) + "\n", "utf8") },
      }),
    );
  }

  async publishEvent(envelope: Envelope): Promise<void> {
    await this.put(this.streamName, envelope);
  }

  async publishDeadLetter(record: DeadLetterEnvelope): Promise<void> {
    // No dead-letter stream ⇒ no-op (mirrors the Pub/Sub degrade).
    if (!this.deadLetterStreamName) return;
    await this.put(this.deadLetterStreamName, record);
  }
}

/** Trimmed env value, or undefined when unset/blank. */
function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

/**
 * Chooses the publisher from the environment:
 *
 *   1. `FGP_FIREHOSE_STREAM` set ⇒ {@link FirehosePublisher} (AWS). The optional
 *      `FGP_FIREHOSE_DEADLETTER_STREAM` names the dead-letter stream.
 *   2. else `FGP_PUBSUB_TOPIC` set ⇒ {@link PubSubPublisher} (GCP). The optional
 *      `FGP_DEADLETTER_TOPIC` names the dead-letter topic.
 *   3. else ⇒ {@link NoopPublisher} (warehouse-only degrade).
 *
 * Firehose wins when both are set so a migrated deployment can never silently
 * keep publishing to GCP.
 */
export function createPublisher(
  env: NodeJS.ProcessEnv = process.env,
): Publisher {
  const stream = envValue(env, "FGP_FIREHOSE_STREAM");
  if (stream) {
    return new FirehosePublisher(
      stream,
      undefined,
      envValue(env, "FGP_FIREHOSE_DEADLETTER_STREAM"),
    );
  }
  const topic = envValue(env, "FGP_PUBSUB_TOPIC");
  if (!topic) {
    return new NoopPublisher();
  }
  return new PubSubPublisher(
    topic,
    undefined,
    envValue(env, "FGP_DEADLETTER_TOPIC"),
  );
}
