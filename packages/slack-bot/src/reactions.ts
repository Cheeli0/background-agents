import { addReaction, removeReaction } from "@open-inspect/shared/slack";
import { createLogger } from "./logger";
import type { Env } from "./types";

const log = createLogger("reactions");

/** The reaction that acknowledges a request the bot is working on. */
export const WORKING_REACTION = "eyes";

/** React to a request the bot took on. Returns whether the reaction is there. Never throws. */
export async function addWorkingReaction(
  env: Env,
  channel: string,
  messageTs: string,
  traceId?: string
): Promise<boolean> {
  try {
    const result = await addReaction(env.SLACK_BOT_TOKEN, channel, messageTs, WORKING_REACTION);
    if (result.ok || result.error === "already_reacted") return true;
    // A timed-out request may still have added it, so it is cleaned up like one that did.
    if (result.error === "delivery_unknown") return true;
    log.warn("slack.reaction.add", {
      trace_id: traceId,
      channel,
      message_ts: messageTs,
      reaction: WORKING_REACTION,
      slack_error: result.error,
    });
  } catch (error) {
    log.warn("slack.reaction.add", {
      trace_id: traceId,
      channel,
      message_ts: messageTs,
      reaction: WORKING_REACTION,
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
  return false;
}

/** Take back the reaction from a request that never started a turn. Never throws. */
export async function removeWorkingReaction(
  env: Env,
  channel: string,
  messageTs: string,
  traceId?: string
): Promise<void> {
  try {
    const result = await removeReaction(env.SLACK_BOT_TOKEN, channel, messageTs, WORKING_REACTION);
    if (result.ok || result.error === "no_reaction") return;
    log.warn("slack.reaction.remove", {
      trace_id: traceId,
      channel,
      message_ts: messageTs,
      reaction: WORKING_REACTION,
      slack_error: result.error,
    });
  } catch (error) {
    log.warn("slack.reaction.remove", {
      trace_id: traceId,
      channel,
      message_ts: messageTs,
      reaction: WORKING_REACTION,
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}
