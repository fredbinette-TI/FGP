import { PubSub } from "@google-cloud/pubsub";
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
 * Chooses the publisher from the environment: a real {@link PubSubPublisher}
 * when `FGP_PUBSUB_TOPIC` names a topic, else a {@link NoopPublisher}. The
 * optional `FGP_DEADLETTER_TOPIC` names the validate-stage dead-letter topic;
 * empty ⇒ dead-letters no-op (matching the warehouse-only degrade).
 */
export function createPublisher(
  env: NodeJS.ProcessEnv = process.env,
): Publisher {
  const topic = env.FGP_PUBSUB_TOPIC;
  if (!topic || topic.trim() === "") {
    return new NoopPublisher();
  }
  const deadLetterTopic = env.FGP_DEADLETTER_TOPIC?.trim();
  return new PubSubPublisher(
    topic,
    undefined,
    deadLetterTopic ? deadLetterTopic : undefined,
  );
}
