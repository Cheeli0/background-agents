/**
 * Slack's native stop button. While a thread's session is `processing`, Slack
 * shows a stop button and sends `agent_session_stopped` when someone clicks it.
 * The bot stops the thread's session as that person, and moves the session
 * out of `processing`, which Slack leaves to the app.
 *
 * https://docs.slack.dev/ai/agent-sessions#stopping
 * https://docs.slack.dev/reference/events/agent_session_stopped
 */

import { postEphemeral } from "@open-inspect/shared/slack";
import { setAgentSessionStatusBestEffort } from "../activity-status";
import { createLogger } from "../logger";
import { enrollActor, readSessionWork, stopSession } from "../sessions/control-plane-client";
import { lookupThreadSession } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { resolveSlackActorIdentity } from "../user-identity";

const log = createLogger("session-stopped");

export const AGENT_SESSION_STOPPED_EVENT = "agent_session_stopped";

const FORBIDDEN_NOTICE = "You don't have permission to stop this session.";
const ERROR_NOTICE = "I couldn't stop the session. Try again, or stop it from the web app.";
const NOT_STARTED_NOTICE =
  "The session hasn't started yet, so there was nothing to stop. If it starts, you can stop it then.";
const QUEUED_NOTICE =
  "Anything that was running has stopped, but another request is queued or already running. Use Stop again if you want to stop that one too.";

export async function handleAgentSessionStopped(
  event: { channel: string; thread_ts: string; user: string },
  env: Env,
  traceId: string | undefined
): Promise<void> {
  const { channel, thread_ts: threadTs, user } = event;
  const base = { trace_id: traceId, channel, thread_ts: threadTs, slack_user_id: user };
  const notify = async (notice: string) => {
    const posted = await postEphemeral(env.SLACK_BOT_TOKEN, channel, user, notice, {
      thread_ts: threadTs,
    }).catch(() => null);
    if (!posted?.ok) {
      log.warn("slack.agent_session_stopped.notice", { ...base, slack_error: posted?.error });
    }
  };
  const setStatus = (status: "active" | "closed", sessionId?: string) =>
    setAgentSessionStatusBestEffort(env, channel, threadTs, status, {
      event: "stopped",
      traceId,
      sessionId,
    });

  const mapping = await lookupThreadSession(env, channel, threadTs);
  if (mapping?.closed) {
    // The thread's session is finished; only the indicator is left to clear.
    // `closed` is the one status a closed thread still takes.
    log.info("slack.agent_session_stopped", { ...base, outcome: "closed" });
    await setStatus("closed");
    return;
  }
  if (!mapping) {
    // No session yet: a launch failed, or one is still starting and can't be
    // stopped. Clear the indicator either way, so a failed launch can't leave it
    // stuck; a launch that does start shows `processing` again with its first
    // activity refresh.
    log.info("slack.agent_session_stopped", { ...base, outcome: "no_session" });
    await setStatus("active");
    await notify(NOT_STARTED_NOTICE);
    return;
  }

  const actor = await resolveSlackActorIdentity(env.SLACK_BOT_TOKEN, user);
  const enrollment = await enrollActor(env, actor, traceId);
  const result =
    enrollment === "enrolled"
      ? await stopSession(env, mapping.sessionId, user, traceId)
      : enrollment === "unavailable"
        ? "error"
        : "forbidden";
  log.info("slack.agent_session_stopped", {
    ...base,
    session_id: mapping.sessionId,
    outcome: result,
  });

  if (result === "stopped") {
    // Stop ends the running turn only; a queued prompt still runs after it.
    if ((await readSessionWork(env, mapping.sessionId, channel, traceId)) === "busy") {
      await notify(QUEUED_NOTICE);
      return;
    }
    // The turn's completion settles its progress message as stopped.
    await setStatus("active", mapping.sessionId);
    return;
  }
  // The session keeps running, so it stays `processing`. The control plane
  // answers 404 to someone who may not read the session, so that is a refusal.
  await notify(result === "error" ? ERROR_NOTICE : FORBIDDEN_NOTICE);
}
