/**
 * Slack condition handlers (slack_channel / slack_actor). The shared `text_match` handler lives in
 * `../text-match`.
 *
 * Co-located with the rest of the slack trigger source (source definition,
 * normalizer) and assembled into the central registry by `../registry`. Kept
 * here — rather than inline in the registry — so the source owns its conditions,
 * matching the sentry/webhook modules.
 */

import type { ConditionRegistry } from "../conditions";
import type { AutomationEvent, TriggerCondition } from "../types";

type SlackChannelCondition = Extract<TriggerCondition, { type: "slack_channel" }>;

export type SlackChannelConditionParseResult =
  { success: true; condition: SlackChannelCondition } | { success: false; error: string };

/**
 * True when `value` is an array of one or more non-empty strings. The condition
 * value arrives as untrusted JSON typed only by assertion, so the handlers below
 * verify the runtime shape before it is persisted — a bare string would satisfy
 * the TypeScript type's `.length` check and then be iterated character-by-character
 * when the watched-channel index is built.
 */
function isNonEmptyStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((v) => typeof v === "string" && v !== "")
  );
}

/**
 * Parse an untrusted Slack Channel condition into its canonical persisted form.
 * Channel IDs are trimmed and unknown properties are discarded.
 */
export function parseSlackChannelCondition(condition: unknown): SlackChannelConditionParseResult {
  if (typeof condition !== "object" || condition === null) {
    return { success: false, error: "Slack Channel condition must be an object" };
  }
  const candidate = condition as Record<string, unknown>;
  if (candidate.type !== "slack_channel") {
    return { success: false, error: "Slack Channel condition type must be slack_channel" };
  }
  if (candidate.operator !== "any_of") {
    return { success: false, error: "Slack Channel operator must be any_of" };
  }
  if (!Array.isArray(candidate.value) || candidate.value.length === 0) {
    return {
      success: false,
      error: "Slack Channel requires at least one nonblank channel ID",
    };
  }
  const channelIds = candidate.value.map((channelId) =>
    typeof channelId === "string" ? channelId.trim() : ""
  );
  if (channelIds.some((channelId) => channelId.length === 0)) {
    return {
      success: false,
      error: "Slack Channel requires at least one nonblank channel ID",
    };
  }
  return {
    success: true,
    condition: {
      type: "slack_channel",
      operator: "any_of",
      value: channelIds,
    },
  };
}

/** True when a Slack trigger has at least one valid watched-channel condition. */
export function hasValidSlackChannelCondition(conditions: unknown[]): boolean {
  return conditions.some((condition) => parseSlackChannelCondition(condition).success);
}

/**
 * True when the conditions hold a non-empty Slack User include list, which then
 * names every author that may trigger the automation. An automation that
 * accepts bot messages must have one, so an unlisted bot (such as one that
 * reacts to the automation's own output) cannot start runs.
 */
export function hasSlackActorIncludeList(conditions: TriggerCondition[]): boolean {
  return conditions.some(
    (condition) =>
      condition.type === "slack_actor" &&
      condition.operator === "include" &&
      condition.value.length > 0
  );
}

/** Normalize validated Slack Channel conditions before persistence. */
export function normalizeSlackChannelConditions(
  conditions: TriggerCondition[]
): TriggerCondition[] {
  return conditions.map((condition) => {
    if (condition.type !== "slack_channel") return condition;
    const parsed = parseSlackChannelCondition(condition);
    return parsed.success ? parsed.condition : condition;
  });
}

/**
 * Slack-only condition handlers. `slack_actor` is a distinct slack-only handler — the
 * github/linear `actor` handler passes through for slack, so it cannot be reused.
 */
export const slackConditions = {
  slack_channel: {
    appliesTo: ["slack"] as const,
    validate(c: SlackChannelCondition) {
      const parsed = parseSlackChannelCondition(c);
      return parsed.success ? null : parsed.error;
    },
    evaluate(c: { value: string[] }, event: AutomationEvent) {
      if (event.source !== "slack") return true;
      return c.value.includes(event.channelId);
    },
  },
  slack_actor: {
    appliesTo: ["slack"] as const,
    validate(c: { value: string[] }) {
      return isNonEmptyStringArray(c.value) ? null : "slack_actor requires at least one user ID";
    },
    /** Lists hold user ids (`U…`) and bot ids (`B…`); either of the author's ids matches. */
    evaluate(c: { operator: "include" | "exclude"; value: string[] }, event: AutomationEvent) {
      if (event.source !== "slack") return true;
      const inList = [event.actorUserId, event.botId].some(
        (id) => id !== undefined && c.value.includes(id)
      );
      return c.operator === "include" ? inList : !inList;
    },
  },
} satisfies Partial<ConditionRegistry>;
