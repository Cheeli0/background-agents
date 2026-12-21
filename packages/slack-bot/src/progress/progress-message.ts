/**
 * One progress message per turn: posted in the thread on the turn's first tool
 * call, edited as later tool calls arrive, and settled when the turn ends. A
 * session's first turn takes its launch's plan instead, posted before the
 * prompt is sent, with a "Starting work" step and the session's card under it.
 *
 * Tool-call callbacks, the launch and the turn's completion run in separate
 * invocations, in any order, so the turn's state is write-once KV keys rather
 * than one record updated in place (Workers KV allows one write a second per key):
 *
 * - that the launch's plan may have posted though Slack's answer was lost, so
 *   no tool-call update posts a second message for a while;
 * - the message's ts and its card, written by the update that posts it or by
 *   the launch as soon as the session accepts the prompt;
 * - the card with the solo hint, written by the launch once it arms the thread;
 * - how the turn ended, written by the first settle, even before any post;
 * - that Slack shows the ending, written once the final edit succeeds.
 *
 * Whichever side runs second applies the ending: a settle edits a posted
 * message, and an update that posted or edited after the turn ended edits its
 * own message to the ending. An update never posts once the turn has ended.
 *
 * https://docs.slack.dev/ai/developing-agents#posting-messages
 */

import { createKvCacheStore } from "@open-inspect/shared/cache-store";
import { ProtectedReadError } from "@open-inspect/shared/completion/extractor";
import { deleteMessage, postMessage, updateMessage } from "@open-inspect/shared/slack";
import type { ToolCallSummary } from "@open-inspect/shared/types/artifacts";
import { z } from "zod";
import { fetchToolCalls } from "../completion/extractor";
import { slackRetryDelayMs } from "../activity-status";
import { createLogger } from "../logger";
import { isThreadSessionClosed } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { renderProgress, type SessionCard, type TurnOutcome } from "./plan";

const log = createLogger("progress");

/** Long enough to outlive any turn; the keys are only read while their turn runs or settles. */
const PROGRESS_TTL_MS = 2 * 24 * 60 * 60 * 1000;
/**
 * How long tool-call updates hold off after a launch's plan may have posted.
 * Past this, an update posts the plan itself, without the card, rather than
 * risk showing nothing.
 */
const LAUNCH_CLAIM_TTL_MS = 60_000;
/** Wait before reading a settling turn's tool calls a second time. */
const SETTLE_READ_RETRY_DELAY_MS = 1_000;

type EndedOutcome = Exclude<TurnOutcome, "working">;

const cardSchema = z.object({
  sessionUrl: z.string().min(1).optional(),
  notices: z.array(z.string()),
});
// The card is kept with the ts, so every render that finds the message has it.
const postedSchema = z.object({ ts: z.string().min(1), card: cardSchema.optional() });
const endedSchema = z.object({ outcome: z.enum(["done", "failed", "stopped"]) });

export interface TurnRef {
  sessionId: string;
  messageId: string;
  channel: string;
  threadTs: string;
  traceId?: string;
}

type ProgressKey = "launching" | "posted" | "card" | "ended" | "shown";

const KEY_PREFIXES: Record<ProgressKey, string> = {
  launching: "progress-launching",
  posted: "progress",
  card: "progress-card",
  ended: "progress-ended",
  shown: "progress-shown",
};

function progressKey(turn: Pick<TurnRef, "sessionId" | "messageId">, key: ProgressKey): string {
  return `${KEY_PREFIXES[key]}:${turn.sessionId}:${turn.messageId}`;
}

async function readKey<T>(
  env: Env,
  turn: TurnRef,
  key: ProgressKey,
  schema: z.ZodType<T>
): Promise<T | null> {
  const parsed = schema.safeParse(
    await createKvCacheStore(env.SLACK_KV).get(progressKey(turn, key), "json")
  );
  return parsed.success ? parsed.data : null;
}

async function writeKey(
  env: Env,
  turn: TurnRef,
  key: ProgressKey,
  value: unknown,
  ttlMs = PROGRESS_TTL_MS
): Promise<void> {
  await createKvCacheStore(env.SLACK_KV).put(progressKey(turn, key), JSON.stringify(value), {
    ttlMs,
  });
}

/** The turn's message, with the card its launch set since posting, if any. */
async function readPosted(env: Env, turn: TurnRef): Promise<z.infer<typeof postedSchema> | null> {
  const posted = await readKey(env, turn, "posted", postedSchema);
  if (!posted) return null;
  const card = await readKey(env, turn, "card", cardSchema);
  return card ? { ...posted, card } : posted;
}

async function readLaunching(env: Env, turn: TurnRef): Promise<boolean> {
  return (await readKey(env, turn, "launching", z.object({}))) !== null;
}

async function readEnded(env: Env, turn: TurnRef): Promise<EndedOutcome | null> {
  return (await readKey(env, turn, "ended", endedSchema))?.outcome ?? null;
}

async function readShown(env: Env, turn: TurnRef): Promise<boolean> {
  return (await readKey(env, turn, "shown", z.object({}))) !== null;
}

function logBase(turn: TurnRef) {
  return {
    trace_id: turn.traceId,
    session_id: turn.sessionId,
    message_id: turn.messageId,
    channel: turn.channel,
  };
}

/** Edit the message to show how the turn ended, and record that Slack shows it. */
async function showEnding(
  env: Env,
  turn: TurnRef,
  ts: string,
  outcome: EndedOutcome,
  toolCalls: ToolCallSummary[],
  card: SessionCard | undefined
): Promise<void> {
  // Both final-edit paths come here: nothing is published in a closed thread.
  if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
  const rendered = renderProgress(toolCalls, outcome, card);
  const edit = () =>
    updateMessage(env.SLACK_BOT_TOKEN, turn.channel, ts, rendered.text, {
      blocks: rendered.blocks,
    });
  // Nothing settles the turn again once its completion is acknowledged, so a
  // refused final edit gets one more try here.
  let result = await edit();
  const retryDelayMs = slackRetryDelayMs(result);
  if (retryDelayMs !== null) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    // The thread may have closed during the wait.
    if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
    result = await edit();
  }
  if (!result.ok) {
    log.warn("slack.progress.settle", {
      ...logBase(turn),
      turn_outcome: outcome,
      slack_error: result.error,
    });
    return;
  }
  if (!(await readShown(env, turn))) await writeKey(env, turn, "shown", {});
}

/** Post or edit the turn's progress message from the tool calls made so far. Never throws. */
async function editWorking(
  env: Env,
  turn: TurnRef,
  ts: string,
  toolCalls: ToolCallSummary[],
  card: SessionCard | undefined
): Promise<void> {
  if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
  const rendered = renderProgress(toolCalls, "working", card);
  const result = await updateMessage(env.SLACK_BOT_TOKEN, turn.channel, ts, rendered.text, {
    blocks: rendered.blocks,
  });
  if (!result.ok)
    log.warn("slack.progress.update", { ...logBase(turn), slack_error: result.error });
}

export async function updateTurnProgress(env: Env, turn: TurnRef): Promise<void> {
  const base = logBase(turn);
  try {
    if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
    if (await readEnded(env, turn)) return;
    const toolCalls = await fetchToolCalls(
      env,
      turn.sessionId,
      turn.messageId,
      turn.channel,
      turn.traceId
    );
    // The turn may have ended while the tool calls were read: then a posted
    // message is the settle's to finish, and no new one is posted.
    if (await readEnded(env, turn)) return;
    const posted = await readPosted(env, turn);
    // The launch's plan may have posted: wait for the claim to lapse.
    if (!posted && (await readLaunching(env, turn))) return;
    let card = posted?.card;
    const rendered = renderProgress(toolCalls, "working", card);
    let ts: string;
    if (posted) {
      const result = await updateMessage(
        env.SLACK_BOT_TOKEN,
        turn.channel,
        posted.ts,
        rendered.text,
        { blocks: rendered.blocks }
      );
      if (!result.ok) {
        log.warn("slack.progress.update", { ...base, slack_error: result.error });
        return;
      }
      ts = posted.ts;
    } else {
      const result = await postMessage(env.SLACK_BOT_TOKEN, turn.channel, rendered.text, {
        thread_ts: turn.threadTs,
        blocks: rendered.blocks,
      });
      if (!result.ok) {
        log.warn("slack.progress.post", { ...base, slack_error: result.error });
        return;
      }
      // The launch claimed the turn while this posted: its plan stands, and
      // the next update edits it.
      // A failed write leaves the posted message in place rather than risk
      // deleting the only plan.
      const own = await writeOwnPosted(env, turn, result.ts).catch(() => true);
      if (own) {
        log.info("slack.progress.post", { ...base, outcome: "success" });
        ts = result.ts;
      } else {
        await deleteLosingPlan(env, turn, result.ts);
        // Show these tool calls on the plan that won instead.
        const winner = await readPosted(env, turn);
        if (!winner) return;
        ts = winner.ts;
        card = winner.card;
        await editWorking(env, turn, ts, toolCalls, card);
      }
    }
    // The launch may have replaced the card, such as with the solo hint,
    // while this edit was on its way: show the latest one.
    const latest = (await readPosted(env, turn))?.card;
    if (latest && JSON.stringify(latest) !== JSON.stringify(card)) {
      card = latest;
      if (!(await readEnded(env, turn))) await editWorking(env, turn, ts, toolCalls, card);
    }
    // A settle that ran meanwhile either found no message yet, or edited it
    // before this working edit landed. Either way this message needs the ending.
    const ended = await readEnded(env, turn);
    if (ended) await showEnding(env, turn, ts, ended, toolCalls, card);
  } catch (error) {
    log.warn("slack.progress.update", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

/**
 * Whether Slack's own response refused the post. A transport failure, a
 * timeout, an unreadable response or a 5xx can follow a post Slack accepted,
 * so it proves nothing.
 */
function isConfirmedRejection(error: string): boolean {
  return (
    !["network_error", "timeout", "cancelled", "delivery_unknown", "invalid_response"].includes(
      error
    ) && !/^http_5\d\d$/.test(error)
  );
}

/**
 * Read a turn's tool calls for a message that replaces the last one, trying
 * once more on failure. Null when publication was revoked, which leaves the
 * message as it is; an empty list when the read keeps failing.
 */
async function readCallsForReplace(
  env: Env,
  turn: TurnRef,
  logEvent: string
): Promise<ToolCallSummary[] | null> {
  const read = () =>
    fetchToolCalls(env, turn.sessionId, turn.messageId, turn.channel, turn.traceId);
  const denied = (error: unknown) => error instanceof ProtectedReadError && error.kind === "denied";
  return read().catch(async (error: unknown) => {
    if (denied(error)) return null;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_READ_RETRY_DELAY_MS));
    return read().catch((error: unknown): ToolCallSummary[] | null => {
      if (denied(error)) return null;
      log.warn(logEvent, {
        ...logBase(turn),
        outcome: "error",
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return [];
    });
  });
}

/** Where a launch posts its plan, before its session's first turn exists. */
export interface LaunchThread {
  channel: string;
  threadTs: string;
  traceId?: string;
}

/**
 * A launch's plan message: posted, refused by Slack, or possibly posted when
 * Slack's answer was lost.
 */
export type LaunchPlan = { kind: "posted"; ts: string } | { kind: "refused" } | { kind: "unknown" };

/**
 * Post a new session's plan, with its "Starting work" step and `card` under the
 * plan, before the session's first prompt is sent. Slack's stop button shows
 * once the launch sets the session to `processing`, so posting first keeps it
 * from showing alone. Call it only once the session may be published in the
 * channel. Never throws.
 */
export async function postLaunchPlan(
  env: Env,
  thread: LaunchThread,
  card: SessionCard,
  signal?: AbortSignal
): Promise<LaunchPlan> {
  const base = { trace_id: thread.traceId, channel: thread.channel };
  try {
    const rendered = renderProgress([], "working", card);
    const post = () =>
      postMessage(env.SLACK_BOT_TOKEN, thread.channel, rendered.text, {
        thread_ts: thread.threadTs,
        blocks: rendered.blocks,
        signal,
      });
    // Not tried again: the prompt waits on this post, and a turn whose plan
    // Slack refused gets one from its tool-call updates.
    const result = await post();
    if (result.ok) {
      log.info("slack.progress.post", { ...base, outcome: "success", first_turn: true });
      return { kind: "posted", ts: result.ts };
    }
    log.warn("slack.progress.post", { ...base, slack_error: result.error, first_turn: true });
    return isConfirmedRejection(result.error) ? { kind: "refused" } : { kind: "unknown" };
  } catch (error) {
    log.warn("slack.progress.post", {
      ...base,
      outcome: "error",
      first_turn: true,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return { kind: "unknown" };
  }
}

/** Whether the launch's plan became the first turn's progress message. */
export type LaunchClaim = "claimed" | "lost" | "none";

/**
 * Make the launch's plan the first turn's progress message. Call it as soon as
 * the session accepts the prompt: the first tool call can arrive any time
 * after. It only writes the turn's state; `finishLaunchPlan` does the Slack
 * work. A plan Slack refused leaves the turn to tool-call updates, and one
 * that may have landed holds them off until the claim lapses. Never throws.
 */
export async function claimLaunchPlan(
  env: Env,
  turn: TurnRef,
  plan: LaunchPlan,
  card: SessionCard
): Promise<LaunchClaim> {
  try {
    if (plan.kind === "refused") return "none";
    if (plan.kind === "unknown") {
      await writeKey(env, turn, "launching", {}, LAUNCH_CLAIM_TTL_MS);
      return "none";
    }
    return (await writeOwnPosted(env, turn, plan.ts, card)) ? "claimed" : "lost";
  } catch (error) {
    log.warn("slack.progress.claim", {
      ...logBase(turn),
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
    // Unknown: keep the plan rather than delete what may be the only one, and
    // hold tool-call updates off it as for a post whose answer was lost.
    await writeKey(env, turn, "launching", {}, LAUNCH_CLAIM_TTL_MS).catch(() => {});
    return "none";
  }
}

/**
 * Record `ts` as the turn's message unless another already is, and read it
 * back: an update and the launch can both find none and write at once. False
 * only when another message is confirmed as the turn's: a read-back that finds
 * nothing keeps `ts`, since deleting it could remove the only plan. Throws
 * when the write fails.
 */
async function writeOwnPosted(
  env: Env,
  turn: TurnRef,
  ts: string,
  card?: SessionCard
): Promise<boolean> {
  if (await readPosted(env, turn)) return false;
  try {
    await writeKey(env, turn, "posted", card ? { ts, card } : { ts });
  } catch (error) {
    // A competing write can make this one fail: then the other message won.
    const stored = await readPosted(env, turn);
    if (stored) return stored.ts === ts;
    throw error;
  }
  const stored = await readPosted(env, turn);
  return !stored || stored.ts === ts;
}

async function deleteLosingPlan(env: Env, turn: TurnRef, ts: string): Promise<void> {
  // A second plan that never moves would only mislead.
  const result = await deleteMessage(env.SLACK_BOT_TOKEN, turn.channel, ts);
  if (!result.ok)
    log.warn("slack.progress.delete", { ...logBase(turn), slack_error: result.error });
}

/**
 * Finish a claimed launch plan once the launch has committed: delete a plan
 * that lost the turn and put `card` under the winning one, show an ending
 * that came before the claim, and show `card` when it replaces the posted
 * one, such as with the solo hint.
 * Never throws.
 */
export async function finishLaunchPlan(
  env: Env,
  turn: TurnRef,
  ts: string,
  claim: LaunchClaim,
  card: SessionCard,
  cardChanged: boolean
): Promise<void> {
  const base = logBase(turn);
  try {
    if (claim === "none") return;
    if (claim === "lost") {
      await deleteLosingPlan(env, turn, ts);
      // The update's plan won the turn: give it the launch's card.
      const winner = await readPosted(env, turn);
      if (!winner) return;
      ts = winner.ts;
      cardChanged = true;
    }
    if (cardChanged) await writeKey(env, turn, "card", card);
    const endedBefore = await readEnded(env, turn);
    // Without an ending or a new card, tool-call updates keep the plan current.
    if (!endedBefore && !cardChanged) return;
    let calls = await readCallsForReplace(env, turn, "slack.progress.update");
    if (!calls) return;
    const ended = await readEnded(env, turn);
    // The turn ended during the read: its final tool calls may be newer.
    if (ended && !endedBefore)
      calls = await readCallsForReplace(env, turn, "slack.progress.settle");
    if (!calls) return;
    if (ended) {
      await showEnding(env, turn, ts, ended, calls, card);
      return;
    }
    // The thread may have closed while the tool calls were read.
    if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
    const rendered = renderProgress(calls, "working", card);
    const result = await updateMessage(env.SLACK_BOT_TOKEN, turn.channel, ts, rendered.text, {
      blocks: rendered.blocks,
    });
    if (!result.ok) {
      log.warn("slack.progress.update", { ...base, slack_error: result.error });
      return;
    }
    // A settle that ran during this edit may have shown its ending first.
    const endedSince = await readEnded(env, turn);
    if (!endedSince) return;
    const finalCalls = await readCallsForReplace(env, turn, "slack.progress.settle");
    if (finalCalls) await showEnding(env, turn, ts, endedSince, finalCalls, card);
  } catch (error) {
    log.warn("slack.progress.update", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

/**
 * Delete a launch's plan whose prompt was not accepted: no turn will move it,
 * and the launch tells the thread why. Never throws.
 */
export async function abandonLaunchPlan(
  env: Env,
  thread: LaunchThread,
  plan: LaunchPlan
): Promise<void> {
  if (plan.kind !== "posted") return;
  try {
    const remove = () => deleteMessage(env.SLACK_BOT_TOKEN, thread.channel, plan.ts);
    // Nothing else ever removes this plan, so a refused delete gets one more try.
    let result = await remove();
    const retryDelayMs = slackRetryDelayMs(result);
    if (retryDelayMs !== null) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      result = await remove();
    }
    if (!result.ok) {
      log.warn("slack.progress.abandon", {
        trace_id: thread.traceId,
        channel: thread.channel,
        slack_error: result.error,
      });
    }
  } catch (error) {
    log.warn("slack.progress.abandon", {
      trace_id: thread.traceId,
      channel: thread.channel,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

/**
 * Record how the turn ended and show it on its progress message. A turn whose
 * message is not posted yet gets the ending from the update or launch posting
 * it; a later turn that made no tool calls never posts one. Safe to call again: a later call
 * retries a final edit Slack refused. Never throws.
 */
export async function settleTurnProgress(
  env: Env,
  turn: TurnRef,
  outcome: EndedOutcome
): Promise<void> {
  const base = { ...logBase(turn), turn_outcome: outcome };
  try {
    if (await readShown(env, turn)) return;
    const recorded = await readEnded(env, turn);
    if (!recorded) await writeKey(env, turn, "ended", { outcome });
    const posted = await readPosted(env, turn);
    if (!posted) return;
    // The final edit replaces the message's last state, so a failed read gets
    // one more try, and then an ending with no steps rather than none at all.
    const calls = await readCallsForReplace(env, turn, "slack.progress.settle");
    if (!calls) {
      log.info("slack.progress.settle", { ...base, outcome: "publication_denied" });
      return;
    }
    await showEnding(env, turn, posted.ts, recorded ?? outcome, calls, posted.card);
    // The launch may have replaced the card, such as with the solo hint,
    // while this edit was on its way: show the ending again with it.
    const card = await readKey(env, turn, "card", cardSchema);
    if (card && JSON.stringify(card) !== JSON.stringify(posted.card)) {
      await showEnding(env, turn, posted.ts, recorded ?? outcome, calls, card);
    }
  } catch (error) {
    log.warn("slack.progress.settle", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}
