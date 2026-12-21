import { TEST_MODELS } from "@open-inspect/shared/models";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeSlackCompletions } from "./consumer";
import { endSlackTurn, processSlackCompletion } from "./delivery";
import type { SlackCompletionJob } from "./job";
import type { Env } from "../types";
import type * as DeliveryModule from "./delivery";

vi.mock("./delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof DeliveryModule>();
  return { ...actual, processSlackCompletion: vi.fn(), endSlackTurn: vi.fn() };
});

function makeEnv(): Env {
  return {} as Env;
}

function job(): SlackCompletionJob {
  return {
    version: 1,
    deliveryId: "11111111-1111-4111-8111-111111111111",
    source: "session",
    sessionId: "session-1",
    messageId: "message-1",
    success: true,
    channel: "C123",
    threadTs: "111.222",
    context: { repoFullName: "acme/app", model: TEST_MODELS.default },
  };
}

function batch(body: unknown) {
  const message = {
    id: "queue-message-1",
    timestamp: new Date(),
    body,
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  };
  return {
    queue: "slack-completions",
    messages: [message],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
    message,
  };
}

describe("consumeSlackCompletions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(processSlackCompletion).mockReset();
    vi.mocked(endSlackTurn).mockReset();
  });

  it("processes and acknowledges a valid completion", async () => {
    vi.mocked(processSlackCompletion).mockResolvedValue({ kind: "ack" });
    const input = batch(job());

    await consumeSlackCompletions(input as unknown as MessageBatch<unknown>, makeEnv());

    expect(processSlackCompletion).toHaveBeenCalledWith(job(), expect.any(Object));
    expect(input.message.ack).toHaveBeenCalledOnce();
    expect(input.message.retry).not.toHaveBeenCalled();
    expect(endSlackTurn).toHaveBeenCalledWith(job(), expect.any(Object));
  });

  it("retries only an explicit safe pre-publication unavailable result", async () => {
    vi.mocked(processSlackCompletion).mockResolvedValue({ kind: "retry" });
    const input = batch(job());

    await consumeSlackCompletions(input as unknown as MessageBatch<unknown>, makeEnv());

    expect(input.message.retry).toHaveBeenCalledOnce();
    expect(input.message.retry).toHaveBeenCalledWith();
    expect(input.message.ack).not.toHaveBeenCalled();
    // The agent's turn is over; only its reply waits for the retry, which may
    // never come back to this consumer.
    expect(endSlackTurn).toHaveBeenCalledWith(job(), expect.any(Object));
  });

  it("acknowledges invalid jobs without processing them", async () => {
    const input = batch({ version: 99 });

    await consumeSlackCompletions(input as unknown as MessageBatch<unknown>, makeEnv());

    expect(processSlackCompletion).not.toHaveBeenCalled();
    expect(input.message.ack).toHaveBeenCalledOnce();
  });

  it("acknowledges unhandled errors instead of assuming replay safety", async () => {
    vi.mocked(processSlackCompletion).mockRejectedValue(new Error("unexpected"));
    const input = batch(job());

    await consumeSlackCompletions(input as unknown as MessageBatch<unknown>, makeEnv());

    expect(input.message.ack).toHaveBeenCalledOnce();
    expect(input.message.retry).not.toHaveBeenCalled();
    expect(endSlackTurn).toHaveBeenCalledOnce();
  });
});
