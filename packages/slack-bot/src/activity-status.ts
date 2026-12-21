/**
 * The thread's agent session status in Slack: `processing` while a turn runs,
 * `active` when it ends, `closed` when the thread is closed. Slack shows the
 * status in the user's sessions list and, while `processing`, a "Working…"
 * indicator with a native stop button (see `events/session-stopped.ts`).
 *
 * https://docs.slack.dev/ai/agent-sessions
 */

import { z } from "zod";
import { createLogger } from "./logger";
import { OUTBOUND_REQUEST_TIMEOUT_MS } from "./request-options";
import type { Env } from "./types";
import { isThreadSessionClosed, lookupThreadSession } from "./sessions/thread-session-store";

const SLACK_SET_STATUS_URL = "https://slack.com/api/agents.sessions.setStatus";
/** Slack's limit on a session title. */
const MAX_TITLE_LENGTH = 200;

const log = createLogger("agent-session-status");

export type AgentSessionStatus = "processing" | "active" | "suspended" | "closed";

/** Why the status is being set; names the log event. */
export type AgentSessionStatusEvent =
  "start" | "no_turn" | "refresh" | "turn_end" | "stopped" | "closed";

const slackSetStatusResponseSchema = z
  .object({
    ok: z.boolean(),
    error: z.string().optional(),
    warning: z.string().optional(),
    response_metadata: z.unknown().optional(),
  })
  .passthrough();

type AgentSessionStatusResult =
  | { ok: true; warning?: string }
  | { ok: false; error: string; retryAfter?: number; responseMetadata?: unknown };

/** A session title as one line Slack accepts, or undefined when nothing is left. */
export function formatSessionTitle(text: string | undefined): string | undefined {
  const line = (text ?? "")
    .replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, "")
    .split("\n")
    .map((part) => part.replace(/\s+/g, " ").trim())
    .find(Boolean);
  if (!line) return undefined;
  return line.length > MAX_TITLE_LENGTH ? `${line.slice(0, MAX_TITLE_LENGTH - 1)}…` : line;
}

export async function setAgentSessionStatus(
  token: string,
  channel: string,
  threadTs: string,
  status: AgentSessionStatus,
  options: { title?: string } = {}
): Promise<AgentSessionStatusResult> {
  let response: Response;
  try {
    response = await fetch(SLACK_SET_STATUS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        channel_id: channel,
        thread_ts: threadTs,
        status,
        // Slack uses the title only when this call creates the session.
        ...(options.title ? { title: options.title } : {}),
      }),
      signal: AbortSignal.timeout(STATUS_REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, error: "network_error" };
  }

  if (response.status === 429) {
    const retryHeader = response.headers.get("retry-after");
    const retryAfter = retryHeader ? parseInt(retryHeader, 10) : NaN;
    return {
      ok: false,
      error: "ratelimited",
      ...(Number.isFinite(retryAfter) ? { retryAfter } : {}),
    };
  }
  if (!response.ok) return { ok: false, error: `http_${response.status}` };

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    // The deadline also covers the body: a stalled body is a failure in transit.
    const timedOut =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, error: timedOut ? "network_error" : "invalid_response" };
  }
  try {
    const parsed = slackSetStatusResponseSchema.safeParse(body);
    if (!parsed.success) return { ok: false, error: "invalid_response" };
    const envelope = parsed.data;
    if (!envelope.ok) {
      return {
        ok: false,
        error: envelope.error ?? "invalid_response",
        ...(envelope.response_metadata ? { responseMetadata: envelope.response_metadata } : {}),
      };
    }
    return envelope.warning ? { ok: true, warning: envelope.warning } : { ok: true };
  } catch {
    return { ok: false, error: "invalid_response" };
  }
}

/** Wait before the one retry of a status write that failed in transit or on Slack's side. */
/**
 * Deadline for one status write. Short, so an activity refresh with its write
 * finishes inside the control plane's completion fence.
 */
export const STATUS_REQUEST_TIMEOUT_MS = Math.min(3_000, OUTBOUND_REQUEST_TIMEOUT_MS);
export const STATUS_RETRY_DELAY_MS = 1_000;
/** A rate limit asking for a longer wait than this is not retried. */
export const MAX_STATUS_RETRY_DELAY_MS = 5_000;

/**
 * How long to wait before retrying a failed Slack write, or null when it should
 * not be retried: only a failure in transit, on Slack's side, or a short rate
 * limit is worth one more try.
 */
export function slackRetryDelayMs(
  result: { ok: true } | { ok: false; error: string; retryAfter?: number }
): number | null {
  if (result.ok) return null;
  if (result.error === "ratelimited") {
    const delayMs = (result.retryAfter ?? STATUS_RETRY_DELAY_MS / 1000) * 1000;
    return delayMs <= MAX_STATUS_RETRY_DELAY_MS ? delayMs : null;
  }
  if (result.error === "network_error" || /^http_5\d\d$/.test(result.error)) {
    return STATUS_RETRY_DELAY_MS;
  }
  return null;
}

/**
 * Set the thread's session status, never throwing. A thread closed to this
 * session is left alone, except to mark it `closed`. A write that fails in
 * transit, on Slack's side or on a short rate limit is tried once more: a
 * `processing` status left behind lasts an hour, since Slack never clears it.
 */
export async function setAgentSessionStatusBestEffort(
  env: Env,
  channel: string,
  threadTs: string,
  status: AgentSessionStatus,
  meta: { event: AgentSessionStatusEvent; traceId?: string; sessionId?: string; title?: string }
): Promise<void> {
  const startTime = Date.now();
  const eventName = `slack.agent_session.${meta.event}`;
  const base = {
    trace_id: meta.traceId,
    session_id: meta.sessionId,
    status,
    channel,
    thread_ts: threadTs,
  };

  try {
    if (status !== "closed") {
      const closed = meta.sessionId
        ? await isThreadSessionClosed(env, channel, threadTs, meta.sessionId)
        : (await lookupThreadSession(env, channel, threadTs))?.closed;
      if (closed) return;
    }
    const write = () =>
      setAgentSessionStatus(env.SLACK_BOT_TOKEN, channel, threadTs, status, {
        title: formatSessionTitle(meta.title),
      });
    let result = await write();
    // A refresh is not retried: the next one comes within a minute, and a late
    // retry could land after the turn has ended and set `active`.
    const retryDelayMs = meta.event === "refresh" ? null : slackRetryDelayMs(result);
    if (retryDelayMs !== null) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      result = await write();
    }
    if (result.ok) {
      log.info(eventName, {
        ...base,
        outcome: "success",
        // `missing_agent_session_stopped_event_subscription` means the app manifest
        // lacks the event, so Slack shows no stop button.
        slack_warning: result.warning,
        duration_ms: Date.now() - startTime,
      });
      return;
    }
    log.warn(eventName, {
      ...base,
      outcome: "error",
      slack_error: result.error,
      slack_response_metadata: result.responseMetadata,
      retry_after: result.retryAfter,
      duration_ms: Date.now() - startTime,
    });
  } catch (error) {
    log.warn(eventName, {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
      duration_ms: Date.now() - startTime,
    });
  }
}
