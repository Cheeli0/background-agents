import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as SlackModule from "@open-inspect/shared/slack";
import { deleteMessage, postMessage, updateMessage } from "@open-inspect/shared/slack";
import { ProtectedReadError } from "@open-inspect/shared/completion/extractor";
import { fetchToolCalls } from "../completion/extractor";
import { closeThreadSession } from "../sessions/thread-session-store";
import type { Env } from "../types";
import {
  abandonLaunchPlan,
  claimLaunchPlan,
  finishLaunchPlan,
  postLaunchPlan,
  settleTurnProgress,
  updateTurnProgress,
} from "./progress-message";

vi.mock("@open-inspect/shared/slack", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackModule>()),
  postMessage: vi.fn(),
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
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
      delete: vi.fn(async (key: string) => {
        store.delete(key);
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
  vi.mocked(deleteMessage).mockReset().mockResolvedValue({ ok: true });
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

describe("launch plan", () => {
  const card = { sessionUrl: "https://app.test/session/session-1", notices: [] };
  const hinted = { ...card, notices: ["You can reply without mentioning me."] };
  const thread = { channel: "C123", threadTs: "111.222" };
  const posted = { kind: "posted", ts: "222.333" } as const;
  const hasLink = (mock: typeof postMessage | typeof updateMessage, call = 0) =>
    (
      (vi.mocked(mock).mock.calls[call]?.at(-1) as { blocks: Array<{ type: string }> }).blocks ?? []
    ).some((block) => block.type === "actions");
  const textOf = (mock: typeof postMessage | typeof updateMessage, call = 0) =>
    JSON.stringify(vi.mocked(mock).mock.calls[call]?.at(-1));
  const steps = (mock: typeof postMessage | typeof updateMessage, call = 0) =>
    planOf(mock, call).tasks.map((task) => [task.title, task.status]);

  it("posts the plan before the turn exists, and the turn's edits keep its card", async () => {
    const env = memoryEnv();
    const plan = await postLaunchPlan(env, thread, card);
    expect(plan).toEqual(posted);
    expect(postMessage).toHaveBeenCalledWith(
      "xoxb-test",
      "C123",
      "Working on it: Starting work",
      expect.objectContaining({ thread_ts: "111.222" })
    );
    expect(steps(postMessage)).toEqual([["Starting work", "in_progress"]]);
    expect(hasLink(postMessage)).toBe(true);
    expect(await claimLaunchPlan(env, turn, plan, card)).toBe("claimed");

    toolCalls("read");
    await updateTurnProgress(env, turn);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(steps(updateMessage)).toEqual([
      ["Starting work", "complete"],
      ["Exploring the code", "in_progress"],
    ]);
    expect(hasLink(updateMessage)).toBe(true);

    await settleTurnProgress(env, turn, "done");
    expect(planOf(updateMessage, 1).title).toBe("Finished");
    expect(hasLink(updateMessage, 1)).toBe(true);
  });

  it("claims without calling Slack", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await settleTurnProgress(env, turn, "done");
    vi.mocked(updateMessage).mockClear();
    expect(await claimLaunchPlan(env, turn, posted, card)).toBe("claimed");
    expect(updateMessage).not.toHaveBeenCalled();
    expect(deleteMessage).not.toHaveBeenCalled();
  });

  it("settles a claimed plan even when the launch never finishes", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    toolCalls("read");
    await settleTurnProgress(env, turn, "done");
    expect(planOf(updateMessage).title).toBe("Finished");
    expect(vi.mocked(updateMessage).mock.calls[0][2]).toBe("222.333");
  });

  it("leaves an unchanged plan to tool-call updates", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    await finishLaunchPlan(env, turn, "222.333", "claimed", card, false);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it("shows a replaced card now, and in every later edit", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    toolCalls();
    await finishLaunchPlan(env, turn, "222.333", "claimed", hinted, true);
    expect(textOf(updateMessage)).toContain("You can reply without mentioning me.");

    toolCalls("read");
    await updateTurnProgress(env, turn);
    expect(textOf(updateMessage, 1)).toContain("You can reply without mentioning me.");
    await settleTurnProgress(env, turn, "done");
    expect(textOf(updateMessage, 2)).toContain("You can reply without mentioning me.");
  });

  it("shows the ending of a turn that settled before the plan was claimed", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await settleTurnProgress(env, turn, "done");
    await claimLaunchPlan(env, turn, posted, card);
    await finishLaunchPlan(env, turn, "222.333", "claimed", card, false);
    expect(updateMessage).toHaveBeenCalledOnce();
    expect(planOf(updateMessage).title).toBe("Finished");
    expect(hasLink(updateMessage)).toBe(true);
  });

  it("shows an ended turn's ending again with the replaced card", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    toolCalls("read", "edit");
    await settleTurnProgress(env, turn, "done");
    vi.mocked(updateMessage).mockClear();
    await finishLaunchPlan(env, turn, "222.333", "claimed", hinted, true);
    expect(updateMessage).toHaveBeenCalledOnce();
    expect(planOf(updateMessage).title).toBe("Finished");
    expect(steps(updateMessage)).toHaveLength(3);
    expect(textOf(updateMessage)).toContain("You can reply without mentioning me.");
  });

  it("shows fresh tool calls when the turn ends while the card's calls are read", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    vi.mocked(fetchToolCalls).mockImplementationOnce(async () => {
      toolCalls("read", "edit");
      await settleTurnProgress(env, turn, "done");
      return calls();
    });
    await finishLaunchPlan(env, turn, "222.333", "claimed", hinted, true);
    const last = vi.mocked(updateMessage).mock.calls.length - 1;
    expect(planOf(updateMessage, last).title).toBe("Finished");
    expect(steps(updateMessage, last)).toEqual([
      ["Starting work", "complete"],
      ["Exploring the code", "complete"],
      ["Editing files", "complete"],
    ]);
  });

  it("shows the ending with fresh tool calls when the turn ends during the card edit", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    toolCalls();
    vi.mocked(updateMessage).mockImplementationOnce(async () => {
      toolCalls("read", "edit");
      await settleTurnProgress(env, turn, "done");
      return { ok: true };
    });
    await finishLaunchPlan(env, turn, "222.333", "claimed", hinted, true);
    const last = vi.mocked(updateMessage).mock.calls.length - 1;
    expect(planOf(updateMessage, last).title).toBe("Finished");
    expect(steps(updateMessage, last)).toHaveLength(3);
  });

  it("shows the replaced card when a settle that read the old one finishes last", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    toolCalls("read");
    vi.mocked(fetchToolCalls).mockImplementationOnce(async () => {
      // The launch replaces the card while the settle reads its tool calls.
      toolCalls("read");
      await finishLaunchPlan(env, turn, "222.333", "claimed", hinted, true);
      return calls("read");
    });
    await settleTurnProgress(env, turn, "done");
    const last = vi.mocked(updateMessage).mock.calls.length - 1;
    expect(planOf(updateMessage, last).title).toBe("Finished");
    expect(textOf(updateMessage, last)).toContain("You can reply without mentioning me.");
  });

  it("publishes no replaced card in a thread that closed while it read", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    vi.mocked(fetchToolCalls).mockImplementationOnce(async () => {
      await closeThreadSession(env, "C123", "111.222", "session-1");
      return calls("read");
    });
    await finishLaunchPlan(env, turn, "222.333", "claimed", hinted, true);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it("makes no catch-up edit in a thread that closed during an update's edit", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    toolCalls("read");
    vi.mocked(updateMessage).mockImplementationOnce(async () => {
      // The thread closes, and the launch replaces the card, during this edit.
      await closeThreadSession(env, "C123", "111.222", "session-1");
      await env.SLACK_KV.put(
        `progress-card:${turn.sessionId}:${turn.messageId}`,
        JSON.stringify(hinted)
      );
      return { ok: true };
    });
    await updateTurnProgress(env, turn);
    expect(updateMessage).toHaveBeenCalledOnce();
  });

  it("loses the turn to an update that posted first, and deletes its plan once finished", async () => {
    const env = memoryEnv();
    toolCalls("read");
    await updateTurnProgress(env, turn);
    const claim = await claimLaunchPlan(env, turn, { kind: "posted", ts: "999.000" }, card);
    expect(claim).toBe("lost");
    expect(deleteMessage).not.toHaveBeenCalled();
    vi.mocked(updateMessage).mockClear();
    await finishLaunchPlan(env, turn, "999.000", claim, card, false);
    expect(deleteMessage).toHaveBeenCalledWith("xoxb-test", "C123", "999.000");
    // The update's plan carries the launch's card from now on.
    expect(vi.mocked(updateMessage).mock.calls[0][2]).toBe("222.333");
    expect(hasLink(updateMessage)).toBe(true);

    toolCalls("read", "edit");
    await updateTurnProgress(env, turn);
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toBe("222.333");
  });

  it("deletes an update's post that lands after the launch claimed the turn", async () => {
    const env = memoryEnv();
    toolCalls("read");
    vi.mocked(postMessage).mockImplementationOnce(async () => {
      await claimLaunchPlan(env, turn, { kind: "posted", ts: "999.000" }, card);
      return { ok: true, channel: "C123", ts: "222.333" };
    });
    await updateTurnProgress(env, turn);
    expect(deleteMessage).toHaveBeenCalledWith("xoxb-test", "C123", "222.333");
    // Its tool calls go to the plan that won.
    expect(vi.mocked(updateMessage).mock.calls[0][2]).toBe("999.000");
    expect(steps(updateMessage)).toEqual([
      ["Starting work", "complete"],
      ["Exploring the code", "in_progress"],
    ]);

    toolCalls("read", "edit");
    await updateTurnProgress(env, turn);
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toBe("999.000");
  });

  it("loses the turn when an update's write lands just after the launch's", async () => {
    const env = memoryEnv();
    const put = vi.mocked(env.SLACK_KV.put);
    const write = put.getMockImplementation()!;
    put.mockImplementation(async (key, value) => {
      await write(key, value);
      if (typeof value === "string" && JSON.parse(value).ts === "999.000")
        await write(key, JSON.stringify({ ts: "222.333" }));
    });
    expect(await claimLaunchPlan(env, turn, { kind: "posted", ts: "999.000" }, card)).toBe("lost");
  });

  it("keeps its plan when the read-back finds nothing", async () => {
    const env = memoryEnv();
    const get = vi.mocked(env.SLACK_KV.get) as unknown as ReturnType<
      typeof vi.fn<(key: string, type?: string) => Promise<unknown>>
    >;
    const read = get.getMockImplementation()!;
    let reads = 0;
    get.mockImplementation(async (key, type) =>
      key.startsWith("progress:") && ++reads > 1 ? null : read(key, type)
    );
    expect(await claimLaunchPlan(env, turn, posted, card)).toBe("claimed");
  });

  it("loses the turn when its write fails against an update's", async () => {
    const env = memoryEnv();
    const put = vi.mocked(env.SLACK_KV.put);
    const write = put.getMockImplementation()!;
    put.mockImplementationOnce(async (key) => {
      await write(key, JSON.stringify({ ts: "999.000" }));
      throw new Error("429 too many writes");
    });
    expect(await claimLaunchPlan(env, turn, posted, card)).toBe("lost");
  });

  it("shows a card the launch replaced while an update's edit was on its way", async () => {
    const env = memoryEnv();
    await claimLaunchPlan(env, turn, posted, card);
    toolCalls("read");
    vi.mocked(updateMessage).mockImplementationOnce(async () => {
      await finishLaunchPlan(env, turn, "222.333", "claimed", hinted, true);
      return { ok: true };
    });
    await updateTurnProgress(env, turn);
    const last = vi.mocked(updateMessage).mock.calls.length - 1;
    expect(textOf(updateMessage, last)).toContain("You can reply without mentioning me.");
    expect(steps(updateMessage, last)).toEqual([
      ["Starting work", "complete"],
      ["Exploring the code", "in_progress"],
    ]);
  });

  it("keeps its plan when the claim's write fails", async () => {
    const env = memoryEnv();
    vi.mocked(env.SLACK_KV.put).mockRejectedValueOnce(new Error("kv down"));
    expect(await claimLaunchPlan(env, turn, posted, card)).toBe("none");
    expect(deleteMessage).not.toHaveBeenCalled();
    // Tool-call updates hold off rather than post a second plan.
    toolCalls("read");
    await updateTurnProgress(env, turn);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("leaves the turn's plan to tool-call updates when Slack refused the launch's post", async () => {
    const env = memoryEnv();
    vi.mocked(postMessage).mockResolvedValueOnce({ ok: false, error: "channel_not_found" });
    const plan = await postLaunchPlan(env, thread, card);
    expect(plan).toEqual({ kind: "refused" });
    expect(await claimLaunchPlan(env, turn, plan, card)).toBe("none");

    toolCalls("read");
    await updateTurnProgress(env, turn);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(steps(postMessage, 1)).toEqual([["Exploring the code", "in_progress"]]);
  });

  it.each([
    ["ratelimited"],
    ["delivery_unknown"],
    ["network_error"],
    ["http_503"],
    ["invalid_response"],
  ])("never tries the post again before the prompt: %s", async (error) => {
    const env = memoryEnv();
    vi.mocked(postMessage).mockResolvedValueOnce({ ok: false, error, retryAfter: 1 } as never);
    const plan = await postLaunchPlan(env, thread, card);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(plan).toEqual(error === "ratelimited" ? { kind: "refused" } : { kind: "unknown" });
  });

  it("holds tool-call updates off when the post may have landed", async () => {
    const env = memoryEnv();
    expect(await claimLaunchPlan(env, turn, { kind: "unknown" }, card)).toBe("none");
    toolCalls("read");
    await updateTurnProgress(env, turn);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("deletes a plan whose prompt was not accepted, once more after a refusal", async () => {
    vi.useFakeTimers();
    try {
      const env = memoryEnv();
      vi.mocked(deleteMessage).mockResolvedValueOnce({
        ok: false,
        error: "network_error",
      } as never);
      const abandoned = abandonLaunchPlan(env, thread, posted);
      await vi.runAllTimersAsync();
      await abandoned;
      expect(deleteMessage).toHaveBeenCalledTimes(2);
      expect(vi.mocked(deleteMessage).mock.calls[1]).toEqual(["xoxb-test", "C123", "222.333"]);
      expect(updateMessage).not.toHaveBeenCalled();

      vi.mocked(deleteMessage).mockClear();
      await abandonLaunchPlan(env, thread, { kind: "refused" });
      expect(deleteMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
