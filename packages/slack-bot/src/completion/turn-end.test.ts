import { TEST_MODELS } from "@open-inspect/shared/models";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setAgentSessionStatusBestEffort } from "../activity-status";
import { settleTurnProgress } from "../progress/progress-message";
import { readSessionWork } from "../sessions/control-plane-client";
import type { Env } from "../types";
import { endSlackTurn, turnOutcome } from "./delivery";
import type { SlackCompletionJob } from "./job";

vi.mock("../activity-status", () => ({ setAgentSessionStatusBestEffort: vi.fn() }));
vi.mock("../progress/progress-message", () => ({ settleTurnProgress: vi.fn() }));
vi.mock("../sessions/control-plane-client", () => ({ readSessionWork: vi.fn() }));

const env = {} as Env;

function job(overrides: Partial<SlackCompletionJob> = {}): SlackCompletionJob {
  return {
    version: 1,
    deliveryId: "11111111-1111-4111-8111-111111111111",
    source: "session",
    sessionId: "session-1",
    messageId: "message-1",
    success: true,
    channel: "C123",
    threadTs: "111.222",
    traceId: "trace-1",
    context: { repoFullName: "acme/app", model: TEST_MODELS.default },
    ...overrides,
  } as SlackCompletionJob;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readSessionWork).mockResolvedValue("idle");
});

describe("turnOutcome", () => {
  it.each([
    [{ success: true }, "done"],
    [{ success: false, error: "Execution was stopped" }, "stopped"],
    [{ success: false, error: "Sandbox crashed" }, "failed"],
    [{ success: false }, "failed"],
  ] as const)("reads %j as %s", (fields, outcome) => {
    expect(turnOutcome(fields)).toBe(outcome);
  });
});

describe("endSlackTurn", () => {
  it("settles the progress message and sets the session back to active", async () => {
    await endSlackTurn(job({ success: false, error: "Execution was stopped" }), env);

    expect(settleTurnProgress).toHaveBeenCalledWith(
      env,
      {
        sessionId: "session-1",
        messageId: "message-1",
        channel: "C123",
        threadTs: "111.222",
        traceId: "trace-1",
      },
      "stopped"
    );
    expect(setAgentSessionStatusBestEffort).toHaveBeenCalledWith(env, "C123", "111.222", "active", {
      event: "turn_end",
      traceId: "trace-1",
      sessionId: "session-1",
    });
  });

  it("leaves a turn that started meanwhile showing as processing", async () => {
    vi.mocked(readSessionWork).mockResolvedValue("busy");
    await endSlackTurn(job(), env);
    expect(readSessionWork).toHaveBeenCalledWith(env, "session-1", "C123", "trace-1");
    expect(settleTurnProgress).toHaveBeenCalledOnce();
    expect(setAgentSessionStatusBestEffort).not.toHaveBeenCalled();
  });

  it("still ends the status when the session's work can't be read", async () => {
    vi.mocked(readSessionWork).mockResolvedValue("unknown");
    await endSlackTurn(job(), env);
    expect(setAgentSessionStatusBestEffort).toHaveBeenCalledOnce();
  });

  it("leaves the status of an automation thread alone", async () => {
    await endSlackTurn(job({ source: "automation" }), env);
    expect(settleTurnProgress).toHaveBeenCalledOnce();
    expect(setAgentSessionStatusBestEffort).not.toHaveBeenCalled();
  });
});
