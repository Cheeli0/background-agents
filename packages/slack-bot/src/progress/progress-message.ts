/**
 * One progress message per turn: posted in the thread on the turn's first tool
 * call, edited as later tool calls arrive, and settled when the turn ends.
 *
 * Tool-call callbacks and the turn's completion run in separate invocations,
 * in either order, so the turn's state is three write-once KV keys rather than
 * one record updated in place (Workers KV allows one write a second per key):
 *
 * - the message's ts, written by the update that posts it;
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
import { postMessage, updateMessage } from "@open-inspect/shared/slack";
import type { ToolCallSummary } from "@open-inspect/shared/types/artifacts";
import { z } from "zod";
import { fetchToolCalls } from "../completion/extractor";
import { slackRetryDelayMs } from "../activity-status";
import { createLogger } from "../logger";
import { isThreadSessionClosed } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { renderProgress, type TurnOutcome } from "./plan";

const log = createLogger("progress");

/** Long enough to outlive any turn; the keys are only read while their turn runs or settles. */
const PROGRESS_TTL_MS = 2 * 24 * 60 * 60 * 1000;
/** Wait before reading a settling turn's tool calls a second time. */
const SETTLE_READ_RETRY_DELAY_MS = 1_000;

type EndedOutcome = Exclude<TurnOutcome, "working">;

const postedSchema = z.object({ ts: z.string().min(1) });
const endedSchema = z.object({ outcome: z.enum(["done", "failed", "stopped"]) });

export interface TurnRef {
  sessionId: string;
  messageId: string;
  channel: string;
  threadTs: string;
  traceId?: string;
}

type ProgressKey = "posted" | "ended" | "shown";

const KEY_PREFIXES: Record<ProgressKey, string> = {
  posted: "progress",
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

async function writeKey(env: Env, turn: TurnRef, key: ProgressKey, value: unknown): Promise<void> {
  await createKvCacheStore(env.SLACK_KV).put(progressKey(turn, key), JSON.stringify(value), {
    ttlMs: PROGRESS_TTL_MS,
  });
}

const readPosted = (env: Env, turn: TurnRef) => readKey(env, turn, "posted", postedSchema);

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
  toolCalls: ToolCallSummary[]
): Promise<void> {
  // Both final-edit paths come here: nothing is published in a closed thread.
  if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
  const rendered = renderProgress(toolCalls, outcome);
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
    const rendered = renderProgress(toolCalls, "working");
    const posted = await readPosted(env, turn);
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
      await writeKey(env, turn, "posted", { ts: result.ts });
      log.info("slack.progress.post", { ...base, outcome: "success" });
      ts = result.ts;
    }
    // A settle that ran meanwhile either found no message yet, or edited it
    // before this working edit landed. Either way this message needs the ending.
    const ended = await readEnded(env, turn);
    if (ended) await showEnding(env, turn, ts, ended, toolCalls);
  } catch (error) {
    log.warn("slack.progress.update", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

/**
 * Record how the turn ended and show it on its progress message. A turn whose
 * message is not posted yet gets the ending from the update posting it; a turn
 * that made no tool calls never posts one. Safe to call again: a later call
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
    const read = () =>
      fetchToolCalls(env, turn.sessionId, turn.messageId, turn.channel, turn.traceId);
    // The final edit replaces the message's last state, so a failed read gets
    // one more try, and then an ending with no steps rather than none at all.
    // A denied read means publication was revoked: leave the message as it is.
    const denied = (error: unknown) =>
      error instanceof ProtectedReadError && error.kind === "denied";
    const calls = await read().catch(async (error: unknown) => {
      if (denied(error)) return null;
      await new Promise((resolve) => setTimeout(resolve, SETTLE_READ_RETRY_DELAY_MS));
      return read().catch((error: unknown): ToolCallSummary[] | null => {
        if (denied(error)) return null;
        log.warn("slack.progress.settle", {
          ...base,
          outcome: "error",
          error: error instanceof Error ? error : new Error(String(error)),
        });
        return [];
      });
    });
    if (!calls) {
      log.info("slack.progress.settle", { ...base, outcome: "publication_denied" });
      return;
    }
    await showEnding(env, turn, posted.ts, recorded ?? outcome, calls);
  } catch (error) {
    log.warn("slack.progress.settle", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}
