import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as SlackModule from "@open-inspect/shared/slack";
import { postEphemeral } from "@open-inspect/shared/slack";
import { setAgentSessionStatusBestEffort } from "../activity-status";
import { enrollActor, readSessionWork, stopSession } from "../sessions/control-plane-client";
import { lookupThreadSession } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { resolveSlackActorIdentity } from "../user-identity";
import { handleAgentSessionStopped } from "./session-stopped";

vi.mock("@open-inspect/shared/slack", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackModule>()),
  postEphemeral: vi.fn(),
}));
vi.mock("../activity-status", () => ({ setAgentSessionStatusBestEffort: vi.fn() }));
vi.mock("../sessions/control-plane-client", () => ({
  enrollActor: vi.fn(),
  readSessionWork: vi.fn(),
  stopSession: vi.fn(),
}));
vi.mock("../sessions/thread-session-store", () => ({ lookupThreadSession: vi.fn() }));
vi.mock("../user-identity", () => ({ resolveSlackActorIdentity: vi.fn() }));

const env = { SLACK_BOT_TOKEN: "xoxb-test" } as Env;
const event = { channel: "C123", thread_ts: "111.222", user: "U123" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(lookupThreadSession).mockResolvedValue({
    sessionId: "session-1",
    repoId: "acme/app",
    repoFullName: "acme/app",
    model: "anthropic/claude-sonnet-5-5",
    createdAt: 1,
  } as Awaited<ReturnType<typeof lookupThreadSession>>);
  vi.mocked(resolveSlackActorIdentity).mockResolvedValue({
    userId: "U123",
    senderLabel: "Ajan (U123)",
    displayName: "Ajan",
  });
  vi.mocked(enrollActor).mockResolvedValue("enrolled");
  vi.mocked(readSessionWork).mockResolvedValue("idle");
  vi.mocked(postEphemeral).mockResolvedValue({ ok: true } as never);
});

describe("handleAgentSessionStopped", () => {
  it("stops the thread's session as the person who clicked stop", async () => {
    vi.mocked(stopSession).mockResolvedValue("stopped");

    await handleAgentSessionStopped(event, env, "trace-1");

    expect(stopSession).toHaveBeenCalledWith(env, "session-1", "U123", "trace-1");
    expect(setAgentSessionStatusBestEffort).toHaveBeenCalledWith(env, "C123", "111.222", "active", {
      event: "stopped",
      traceId: "trace-1",
      sessionId: "session-1",
    });
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it("keeps the status and says so when a queued request will still run", async () => {
    vi.mocked(stopSession).mockResolvedValue("stopped");
    vi.mocked(readSessionWork).mockResolvedValue("busy");
    await handleAgentSessionStopped(event, env, "trace-1");
    expect(readSessionWork).toHaveBeenCalledWith(env, "session-1", "C123", "trace-1");
    expect(setAgentSessionStatusBestEffort).not.toHaveBeenCalled();
    expect(postEphemeral).toHaveBeenCalledWith(
      "xoxb-test",
      "C123",
      "U123",
      expect.stringContaining("queued"),
      { thread_ts: "111.222" }
    );
  });

  it("marks a thread whose session is closed as closed", async () => {
    vi.mocked(lookupThreadSession).mockResolvedValue({
      sessionId: "session-1",
      closed: true,
    } as Awaited<ReturnType<typeof lookupThreadSession>>);
    await handleAgentSessionStopped(event, env, "trace-1");
    expect(stopSession).not.toHaveBeenCalled();
    // `active` would be skipped for a closed thread; `closed` is not.
    expect(setAgentSessionStatusBestEffort).toHaveBeenCalledWith(env, "C123", "111.222", "closed", {
      event: "stopped",
      traceId: "trace-1",
      sessionId: undefined,
    });
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it("clears a thread with no session yet and says nothing was stopped", async () => {
    vi.mocked(lookupThreadSession).mockResolvedValue(null);
    await handleAgentSessionStopped(event, env, "trace-1");
    expect(stopSession).not.toHaveBeenCalled();
    expect(setAgentSessionStatusBestEffort).toHaveBeenCalledWith(env, "C123", "111.222", "active", {
      event: "stopped",
      traceId: "trace-1",
      sessionId: undefined,
    });
    expect(postEphemeral).toHaveBeenCalledWith(
      "xoxb-test",
      "C123",
      "U123",
      expect.stringContaining("hasn't started yet"),
      { thread_ts: "111.222" }
    );
  });

  it.each([
    ["the control plane refuses", "enrolled", "forbidden", "permission"],
    ["the session is hidden from the person", "enrolled", "not_found", "permission"],
    ["the person cannot be enrolled", "admission_denied", undefined, "permission"],
    ["the stop fails", "enrolled", "error", "couldn't stop"],
    ["enrollment is unavailable", "unavailable", undefined, "couldn't stop"],
  ] as const)(
    "keeps the session processing and tells the person when %s",
    async (_case, enrollment, stop, notice) => {
      vi.mocked(enrollActor).mockResolvedValue(enrollment);
      if (stop) vi.mocked(stopSession).mockResolvedValue(stop);

      await handleAgentSessionStopped(event, env, "trace-1");

      if (enrollment !== "enrolled") expect(stopSession).not.toHaveBeenCalled();
      expect(setAgentSessionStatusBestEffort).not.toHaveBeenCalled();
      expect(postEphemeral).toHaveBeenCalledWith(
        "xoxb-test",
        "C123",
        "U123",
        expect.stringContaining(notice),
        { thread_ts: "111.222" }
      );
    }
  );
});
