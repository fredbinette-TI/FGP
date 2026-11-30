import { describe, expect, it, vi } from "vitest";
import type { Envelope } from "../src/envelope.js";
import type { DeadLetterEnvelope } from "../src/deadletter.js";
import { PutRecordCommand } from "@aws-sdk/client-firehose";
import {
  createPublisher,
  FirehosePublisher,
  NoopPublisher,
  PubSubPublisher,
} from "../src/publisher.js";

const envelope: Envelope = {
  event_id: "e1",
  received_at: "2026-07-15T12:00:00.000Z",
  event_timestamp: null,
  event_name: null,
  pixel_id: null,
  account_id: null,
  source_ip: null,
  user_agent: null,
  raw_payload: { hello: "world" },
  http_headers: {},
  ingest_pipeline: "fgp-collector/skeleton",
  schema_version: 1,
};

const deadLetter: DeadLetterEnvelope = {
  error_id: "err-1",
  received_at: "2026-07-15T12:00:00.000Z",
  raw_payload: '{"event_name":"hack"}',
  error_stage: "validate",
  error_reason: "event_name_not_allowed",
  error_detail: "not allowed",
  source_ip: "198.51.100.0",
  ingest_pipeline: "fgp-collector/skeleton",
  attributes: {},
};

describe("createPublisher", () => {
  it("returns a NoopPublisher when FGP_PUBSUB_TOPIC is empty", () => {
    expect(createPublisher({ FGP_PUBSUB_TOPIC: "" })).toBeInstanceOf(
      NoopPublisher,
    );
  });

  it("returns a NoopPublisher when FGP_PUBSUB_TOPIC is unset", () => {
    expect(createPublisher({})).toBeInstanceOf(NoopPublisher);
  });

  it("returns a NoopPublisher when FGP_PUBSUB_TOPIC is whitespace", () => {
    expect(createPublisher({ FGP_PUBSUB_TOPIC: "   " })).toBeInstanceOf(
      NoopPublisher,
    );
  });

  it("returns a PubSubPublisher when a topic is configured", () => {
    expect(
      createPublisher({ FGP_PUBSUB_TOPIC: "fgp-pixel-events" }),
    ).toBeInstanceOf(PubSubPublisher);
  });
});

describe("NoopPublisher", () => {
  it("resolves without doing anything", async () => {
    await expect(new NoopPublisher().publishEvent(envelope)).resolves.toBeUndefined();
  });

  it("no-ops publishDeadLetter", async () => {
    await expect(
      new NoopPublisher().publishDeadLetter(deadLetter),
    ).resolves.toBeUndefined();
  });
});

describe("PubSubPublisher", () => {
  it("publishes the envelope as a JSON object exactly once to the named topic", async () => {
    const publishMessage = vi.fn().mockResolvedValue("msg-id");
    const topic = vi.fn().mockReturnValue({ publishMessage });
    const fakeClient = { topic } as unknown as import("@google-cloud/pubsub").PubSub;

    const publisher = new PubSubPublisher("fgp-pixel-events", () => fakeClient);
    await publisher.publishEvent(envelope);

    expect(topic).toHaveBeenCalledTimes(1);
    expect(topic).toHaveBeenCalledWith("fgp-pixel-events");
    expect(publishMessage).toHaveBeenCalledTimes(1);
    expect(publishMessage).toHaveBeenCalledWith({ json: envelope });
  });

  it("publishes a dead-letter to the configured dead-letter topic", async () => {
    const publishMessage = vi.fn().mockResolvedValue("msg-id");
    const topic = vi.fn().mockReturnValue({ publishMessage });
    const fakeClient = { topic } as unknown as import("@google-cloud/pubsub").PubSub;

    const publisher = new PubSubPublisher(
      "fgp-pixel-events",
      () => fakeClient,
      "fgp-deadletter-events",
    );
    await publisher.publishDeadLetter(deadLetter);

    expect(topic).toHaveBeenCalledWith("fgp-deadletter-events");
    expect(publishMessage).toHaveBeenCalledWith({ json: deadLetter });
  });

  it("no-ops publishDeadLetter when no dead-letter topic is configured", async () => {
    const publishMessage = vi.fn().mockResolvedValue("msg-id");
    const topic = vi.fn().mockReturnValue({ publishMessage });
    const fakeClient = { topic } as unknown as import("@google-cloud/pubsub").PubSub;

    const publisher = new PubSubPublisher("fgp-pixel-events", () => fakeClient);
    await publisher.publishDeadLetter(deadLetter);

    expect(topic).not.toHaveBeenCalled();
    expect(publishMessage).not.toHaveBeenCalled();
  });

  it("constructs the client lazily (not before the first publish)", async () => {
    const factory = vi.fn().mockReturnValue({
      topic: () => ({ publishMessage: vi.fn().mockResolvedValue("id") }),
    } as unknown as import("@google-cloud/pubsub").PubSub);

    const publisher = new PubSubPublisher("t", factory);
    expect(factory).not.toHaveBeenCalled();

    await publisher.publishEvent(envelope);
    await publisher.publishEvent(envelope);
    // Singleton: built once, reused across publishes.
    expect(factory).toHaveBeenCalledTimes(1);
  });
});

describe("createPublisher (Firehose)", () => {
  it("returns a FirehosePublisher when a stream is configured", () => {
    expect(
      createPublisher({ FGP_FIREHOSE_STREAM: "fgp-pixel-events" }),
    ).toBeInstanceOf(FirehosePublisher);
  });

  it("prefers Firehose over Pub/Sub when both are configured", () => {
    expect(
      createPublisher({
        FGP_FIREHOSE_STREAM: "fgp-pixel-events",
        FGP_PUBSUB_TOPIC: "fgp-pixel-events",
      }),
    ).toBeInstanceOf(FirehosePublisher);
  });

  it("ignores a whitespace-only stream name", () => {
    expect(createPublisher({ FGP_FIREHOSE_STREAM: "  " })).toBeInstanceOf(
      NoopPublisher,
    );
  });
});

describe("FirehosePublisher", () => {
  function fakeSender() {
    const commands: PutRecordCommand[] = [];
    const send = vi.fn(async (command: PutRecordCommand) => {
      commands.push(command);
      return { RecordId: "r1" };
    });
    return { send, commands };
  }

  function decode(command: PutRecordCommand): string {
    return Buffer.from(command.input.Record!.Data as Uint8Array).toString("utf8");
  }

  it("puts the envelope as one newline-terminated JSON record to the stream", async () => {
    const sender = fakeSender();
    const publisher = new FirehosePublisher("fgp-pixel-events", () => sender);

    await publisher.publishEvent(envelope);

    expect(sender.send).toHaveBeenCalledTimes(1);
    const cmd = sender.commands[0];
    expect(cmd).toBeInstanceOf(PutRecordCommand);
    expect(cmd.input.DeliveryStreamName).toBe("fgp-pixel-events");
    const text = decode(cmd);
    expect(text.endsWith("\n")).toBe(true);
    expect(JSON.parse(text)).toEqual(envelope);
  });

  it("builds the client lazily and reuses it", async () => {
    const sender = fakeSender();
    const factory = vi.fn(() => sender);
    const publisher = new FirehosePublisher("s", factory);
    expect(factory).not.toHaveBeenCalled();

    await publisher.publishEvent(envelope);
    await publisher.publishEvent(envelope);

    expect(factory).toHaveBeenCalledTimes(1);
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it("puts dead-letters to the dead-letter stream when configured", async () => {
    const sender = fakeSender();
    const publisher = new FirehosePublisher("main", () => sender, "dlq");

    await publisher.publishDeadLetter(deadLetter);

    expect(sender.commands[0].input.DeliveryStreamName).toBe("dlq");
    expect(JSON.parse(decode(sender.commands[0]))).toEqual(deadLetter);
  });

  it("no-ops dead-letters when no dead-letter stream is configured", async () => {
    const sender = fakeSender();
    const publisher = new FirehosePublisher("main", () => sender);

    await publisher.publishDeadLetter(deadLetter);

    expect(sender.send).not.toHaveBeenCalled();
  });

  it("propagates send failures so the caller can react", async () => {
    const publisher = new FirehosePublisher("main", () => ({
      send: vi.fn().mockRejectedValue(new Error("throttled")),
    }));
    await expect(publisher.publishEvent(envelope)).rejects.toThrow("throttled");
  });
});
