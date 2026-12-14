import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as SlackModule from "@open-inspect/shared/slack";
import { postMessage, updateMessage } from "@open-inspect/shared/slack";
import { ProtectedReadError } from "@open-inspect/shared/completion/extractor";
import { fetchToolCalls } from "../completion/extractor";
import { closeThreadSession } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { settleTurnProgress, updateTurnProgress } from "./progress-message";

vi.mock("@open-inspect/shared/slack", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackModule>()),
  postMessage: vi.fn(),
  updateMessage: vi.fn(),
}));
vi.mock("../completion/extractor", () => ({ fetchToolCalls: vi.fn() }));

const turn = { sessionId: "session-1", messageId: "msg-1", channel: "C123", threadTs: "111.222" };

function memoryEnv(): Env {
  const store = new Map<string, string>();
  return {
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_KV: {
      get: vi.fn(async (key: string, type?: string) => {
        const value = store.get(key);
        if (value === undefined) return null;
        return type === "json" ? JSON.parse(value) : value;
      }),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
    },
  } as unknown as Env;
}

const calls = (...tools: string[]) => tools.map((tool) => ({ tool, summary: `Used ${tool}` }));

function toolCalls(...tools: string[]) {
  vi.mocked(fetchToolCalls).mockResolvedValue(calls(...tools));
}

/** How many times each progress key was written. */
function writesPerKey(env: Env): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [key] of vi.mocked(env.SLACK_KV.put).mock.calls) {
    const name = String(key).split(":")[0];
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

function planOf(mock: typeof postMessage | typeof updateMessage, call = 0) {
  const options = vi.mocked(mock).mock.calls[call]?.at(-1) as { blocks: unknown[] };
  return options.blocks[0] as { title: string; tasks: Array<{ title: string; status: string }> };
}

beforeEach(() => {
  vi.mocked(postMessage)
    .mockReset()
    .mockResolvedValue({ ok: true, channel: "C123", ts: "222.333" });
  vi.mocked(updateMessage).mockReset().mockResolvedValue({ ok: true });
  vi.mocked(fetchToolCalls).mockReset();
});

describe("updateTurnProgress", () => {
  it("posts the progress message on the turn's first tool call, then edits it", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    expect(postMessage).toHaveBeenCalledWith(
      "xoxb-test",
      "C123",
      "Working on it: Exploring the code",
      expect.objectContaining({ thread_ts: "111.222" })
    );

    toolCalls("read", "edit");
    await updateTurnProgress(env, turn);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(updateMessage).toHaveBeenCalledWith(
      "xoxb-test",
      "C123",
      "222.333",
      "Working on it: Editing files",
      expect.anything()
    );
    expect(planOf(updateMessage).tasks.map((task) => task.status)).toEqual([
      "complete",
      "in_progress",
    ]);
  });

  it("does nothing in a thread closed to the session", async () => {
    const env = memoryEnv();
    await closeThreadSession(env, "C123", "111.222", "session-1");
    await updateTurnProgress(env, turn);
    expect(fetchToolCalls).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("never reopens a settled message, even when the turn ends mid-read", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    // The turn settles while this update is reading tool calls.
    vi.mocked(fetchToolCalls).mockImplementationOnce(async () => {
      toolCalls("read");
      await settleTurnProgress(env, turn, "done");
      return calls("read");
    });
    await updateTurnProgress(env, turn);
    expect(updateMessage).toHaveBeenCalledOnce();
    expect(planOf(updateMessage).title).toBe("Finished");

    await updateTurnProgress(env, turn);
    expect(updateMessage).toHaveBeenCalledOnce();
  });

  it("posts nothing once the turn has ended", async () => {
    const env = memoryEnv();
    await settleTurnProgress(env, turn, "done");
    toolCalls("read");
    await updateTurnProgress(env, turn);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("finishes its own message when the turn ends while it posts", async () => {
    const env = memoryEnv();
    toolCalls("read", "bash");
    vi.mocked(postMessage).mockImplementationOnce(async () => {
      // The settle finds no message yet, so the poster applies the ending.
      await settleTurnProgress(env, turn, "failed");
      return { ok: true, channel: "C123", ts: "222.333" };
    });

    await updateTurnProgress(env, turn);

    expect(postMessage).toHaveBeenCalledOnce();
    expect(updateMessage).toHaveBeenCalledOnce();
    const plan = planOf(updateMessage);
    expect(plan.title).toBe("Stopped with an error");
    expect(plan.tasks.at(-1)).toMatchObject({ title: "Running commands", status: "error" });
    // A later settle sees the ending is shown and does nothing.
    await settleTurnProgress(env, turn, "failed");
    expect(updateMessage).toHaveBeenCalledOnce();
  });

  it("never throws when the control plane read fails", async () => {
    vi.mocked(fetchToolCalls).mockRejectedValue(new Error("403"));
    await expect(updateTurnProgress(memoryEnv(), turn)).resolves.toBeUndefined();
    expect(postMessage).not.toHaveBeenCalled();
  });
});

describe("settleTurnProgress", () => {
  it("posts nothing for a turn that never posted progress", async () => {
    await settleTurnProgress(memoryEnv(), turn, "done");
    expect(fetchToolCalls).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it("shows how the turn ended, once", async () => {
    const env = memoryEnv();
    toolCalls("read", "bash");
    await updateTurnProgress(env, turn);

    await settleTurnProgress(env, turn, "stopped");
    await settleTurnProgress(env, turn, "done");

    expect(updateMessage).toHaveBeenCalledOnce();
    const plan = planOf(updateMessage);
    expect(plan.title).toBe("Stopped");
    expect(plan.tasks.at(-1)).toMatchObject({ title: "Running commands", status: "error" });
    // Workers KV takes one write a second per key, so each key is written once.
    expect(writesPerKey(env)).toEqual({ progress: 1, "progress-ended": 1, "progress-shown": 1 });
  });

  it("shows the ending without steps when the tool calls can't be read", async () => {
    vi.useFakeTimers();
    try {
      const env = memoryEnv();
      toolCalls("read");
      await updateTurnProgress(env, turn);
      vi.mocked(fetchToolCalls).mockRejectedValue(new Error("503"));

      const settle = settleTurnProgress(env, turn, "done");
      await vi.runAllTimersAsync();
      await settle;

      expect(fetchToolCalls).toHaveBeenCalledTimes(3);
      expect(planOf(updateMessage).title).toBe("Finished");
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries the final edit again when Slack refused it, without reopening the message", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    // Too long a wait to retry in place.
    vi.mocked(updateMessage).mockResolvedValueOnce({
      ok: false,
      error: "ratelimited",
      retryAfter: 30,
    });

    await settleTurnProgress(env, turn, "done");
    // A late working edit stays out even though the final edit failed.
    await updateTurnProgress(env, turn);
    expect(updateMessage).toHaveBeenCalledOnce();

    await settleTurnProgress(env, turn, "done");
    await settleTurnProgress(env, turn, "done");
    expect(updateMessage).toHaveBeenCalledTimes(2);
    expect(planOf(updateMessage, 1).title).toBe("Finished");
  });

  it("retries a final edit refused on a short rate limit", async () => {
    vi.useFakeTimers();
    try {
      const env = memoryEnv();
      toolCalls("read");
      await updateTurnProgress(env, turn);
      vi.mocked(updateMessage).mockResolvedValueOnce({
        ok: false,
        error: "ratelimited",
        retryAfter: 1,
      });

      const settle = settleTurnProgress(env, turn, "done");
      await vi.runAllTimersAsync();
      await settle;

      expect(updateMessage).toHaveBeenCalledTimes(2);
      expect(planOf(updateMessage, 1).title).toBe("Finished");
      // Shown, so a later settle leaves it alone.
      await settleTurnProgress(env, turn, "done");
      expect(updateMessage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the message alone when the thread closed before the turn ended", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    await closeThreadSession(env, "C123", "111.222", "session-1");

    await settleTurnProgress(env, turn, "done");
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it("leaves the message alone when publication is denied", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    vi.mocked(fetchToolCalls).mockRejectedValue(new ProtectedReadError("denied", 404));

    await settleTurnProgress(env, turn, "done");
    expect(fetchToolCalls).toHaveBeenCalledTimes(2);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it("sends no final edit from an update when the thread closed while it edited", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    // The thread closes and the turn ends while the working edit is in flight.
    vi.mocked(updateMessage).mockImplementationOnce(async () => {
      await closeThreadSession(env, "C123", "111.222", "session-1");
      await settleTurnProgress(env, turn, "done");
      return { ok: true };
    });

    await updateTurnProgress(env, turn);
    expect(updateMessage).toHaveBeenCalledOnce();
  });
});
