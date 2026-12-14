import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatSessionTitle,
  setAgentSessionStatus,
  setAgentSessionStatusBestEffort,
} from "./activity-status";
import { closeThreadSession } from "./sessions/thread-session-store";
import type { Env } from "./types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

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

afterEach(() => vi.restoreAllMocks());

describe("formatSessionTitle", () => {
  it("uses the first non-empty line without mentions", () => {
    expect(formatSessionTitle("<@U123> \n\n  fix the   login bug\nmore detail")).toBe(
      "fix the login bug"
    );
  });

  it("caps the title at Slack's 200 characters", () => {
    const title = formatSessionTitle("a".repeat(250));
    expect(title).toHaveLength(200);
    expect(title?.endsWith("…")).toBe(true);
  });

  it("returns undefined when nothing is left", () => {
    expect(formatSessionTitle("<@U123>")).toBeUndefined();
    expect(formatSessionTitle(undefined)).toBeUndefined();
  });
});

describe("setAgentSessionStatus", () => {
  it("posts the session status, with a title when given", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ ok: true }));

    await expect(
      setAgentSessionStatus("xoxb-test", "C123", "111.222", "processing", { title: "Fix login" })
    ).resolves.toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledWith("https://slack.com/api/agents.sessions.setStatus", {
      method: "POST",
      headers: { Authorization: "Bearer xoxb-test", "Content-Type": "application/json" },
      body: JSON.stringify({
        channel_id: "C123",
        thread_ts: "111.222",
        status: "processing",
        title: "Fix login",
      }),
      signal: expect.any(AbortSignal),
    });
  });

  it("treats a body that times out as a failure in transit, and bad JSON as invalid", async () => {
    const stalled = new Response("{}", { status: 200 });
    vi.spyOn(stalled, "json").mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(stalled);
    await expect(setAgentSessionStatus("xoxb-test", "C123", "1.0", "active")).resolves.toEqual({
      ok: false,
      error: "network_error",
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("not json", { status: 200 }));
    await expect(setAgentSessionStatus("xoxb-test", "C123", "1.0", "active")).resolves.toEqual({
      ok: false,
      error: "invalid_response",
    });
  });

  it("returns Slack's warning on success", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ ok: true, warning: "missing_agent_session_stopped_event_subscription" })
    );
    await expect(setAgentSessionStatus("xoxb-test", "C123", "111.222", "active")).resolves.toEqual({
      ok: true,
      warning: "missing_agent_session_stopped_event_subscription",
    });
  });

  it("maps Slack rate limits to a failure envelope", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("", { status: 429, headers: { "retry-after": "7" } })
    );
    await expect(setAgentSessionStatus("xoxb-test", "C123", "111.222", "active")).resolves.toEqual({
      ok: false,
      error: "ratelimited",
      retryAfter: 7,
    });
  });

  it("returns Slack error envelopes without throwing", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ ok: false, error: "invalid_status" })
    );
    await expect(setAgentSessionStatus("xoxb-test", "C123", "111.222", "active")).resolves.toEqual({
      ok: false,
      error: "invalid_status",
    });
  });

  it("maps network errors and malformed responses to failure envelopes", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline"));
    await expect(setAgentSessionStatus("xoxb-test", "C123", "111.222", "active")).resolves.toEqual({
      ok: false,
      error: "network_error",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("nope", { status: 500 }));
    await expect(setAgentSessionStatus("xoxb-test", "C123", "111.222", "active")).resolves.toEqual({
      ok: false,
      error: "http_500",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ unexpected: true }));
    await expect(setAgentSessionStatus("xoxb-test", "C123", "111.222", "active")).resolves.toEqual({
      ok: false,
      error: "invalid_response",
    });
  });
});

describe("setAgentSessionStatusBestEffort", () => {
  it("sends the formatted title with the status", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ ok: true }));
    await setAgentSessionStatusBestEffort(memoryEnv(), "C123", "111.222", "processing", {
      event: "start",
      title: "<@U1> fix the login bug",
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      status: "processing",
      title: "fix the login bug",
    });
  });

  it("leaves a thread closed to the session alone, except to close it", async () => {
    const env = memoryEnv();
    await closeThreadSession(env, "C123", "111.222", "session-1");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ ok: true }));

    await setAgentSessionStatusBestEffort(env, "C123", "111.222", "processing", {
      event: "refresh",
      sessionId: "session-1",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await setAgentSessionStatusBestEffort(env, "C123", "111.222", "closed", {
      event: "closed",
      sessionId: "session-1",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["a network failure", () => Promise.reject(new Error("offline")), 2],
    ["a Slack server error", () => Promise.resolve(new Response("", { status: 503 })), 2],
    [
      "a short rate limit",
      () => Promise.resolve(new Response("", { status: 429, headers: { "retry-after": "2" } })),
      2,
    ],
    [
      "a long rate limit",
      () => Promise.resolve(new Response("", { status: 429, headers: { "retry-after": "60" } })),
      1,
    ],
    ["a Slack error envelope", () => Promise.resolve(jsonResponse({ ok: false, error: "x" })), 1],
  ] as const)("tries %s again only when it is transient", async (_case, respond, attempts) => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(respond);
      const write = setAgentSessionStatusBestEffort(memoryEnv(), "C123", "111.222", "active", {
        event: "turn_end",
      });
      await vi.runAllTimersAsync();
      await write;
      expect(fetchMock).toHaveBeenCalledTimes(attempts);
    } finally {
      vi.useRealTimers();
    }
  });

  it("succeeds on the retry", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(jsonResponse({ ok: true }));
      const write = setAgentSessionStatusBestEffort(memoryEnv(), "C123", "111.222", "active", {
        event: "turn_end",
      });
      await vi.runAllTimersAsync();
      await write;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never throws", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const env = memoryEnv();
    vi.mocked(env.SLACK_KV.get).mockRejectedValue(new Error("KV down"));
    await expect(
      setAgentSessionStatusBestEffort(env, "C123", "111.222", "active", {
        event: "turn_end",
        sessionId: "session-1",
      })
    ).resolves.toBeUndefined();
  });
});
