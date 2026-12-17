/**
 * The `text_match` condition: keyword / exact / regex matching over the text a
 * source carries (a Slack message or a GitHub comment). Shared by every source
 * that has such text; `appliesTo` and the per-event catalog decide where it is
 * offered.
 */

import type { ConditionRegistry } from "./conditions";
import { GITHUB_COMMENT_TEXT_MAX_LENGTH } from "./github/webhook-types";
import { SLACK_TEXT_MAX_LENGTH } from "./slack/normalizer";
import type { AutomationEvent, TextMatchValue } from "./types";

/** Max length of a user-supplied `text_match` regex pattern (characters). */
export const REGEX_PATTERN_MAX_LENGTH = 200;

/** Regex flags accepted for the `text_match` `regex` operator. */
export const ALLOWED_REGEX_FLAGS = new Set(["i", "m"]);

/**
 * A quantified group that itself contains a quantifier, such as `(a+)+`, can backtrack
 * exponentially on a comment or message. Such patterns are rejected.
 */
const NESTED_QUANTIFIER = /\([^()]*[+*}][^()]*\)[+*{]/;

/** True when every flag character is on the allowlist (empty/undefined is allowed). */
function flagsAllowed(flags: string | undefined): boolean {
  if (!flags) return true;
  for (const flag of flags) {
    if (!ALLOWED_REGEX_FLAGS.has(flag)) return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The text a `text_match` runs over, with the bound its normalizer already caps
 * it at. Undefined when the event carries no such text: the condition does not
 * apply to it (other sources) or the event has none (older producers).
 */
function matchableText(event: AutomationEvent): { text: string; maxLength: number } | undefined {
  switch (event.source) {
    case "slack":
      return { text: event.text, maxLength: SLACK_TEXT_MAX_LENGTH };
    case "github":
      return event.commentBody === undefined
        ? undefined
        : { text: event.commentBody, maxLength: GITHUB_COMMENT_TEXT_MAX_LENGTH };
    default:
      return undefined;
  }
}

export function textMatches(
  operator: "contains" | "exact" | "regex",
  { pattern, flags }: TextMatchValue,
  text: string
): boolean {
  const caseInsensitive = flags?.includes("i") ?? false;
  if (operator === "contains") {
    return caseInsensitive
      ? text.toLowerCase().includes(pattern.toLowerCase())
      : text.includes(pattern);
  }
  if (operator === "exact") {
    return caseInsensitive ? text.toLowerCase() === pattern.toLowerCase() : text === pattern;
  }
  if (pattern.length > REGEX_PATTERN_MAX_LENGTH) return false;
  if (NESTED_QUANTIFIER.test(pattern)) return false;
  if (!flagsAllowed(flags)) return false;
  try {
    return new RegExp(pattern, flags ?? "").test(text);
  } catch {
    return false;
  }
}

export const textMatchConditions = {
  text_match: {
    appliesTo: ["slack", "github"] as const,
    validate(c: { operator: "contains" | "exact" | "regex"; value: TextMatchValue }) {
      const value = c.value as unknown;
      if (!isRecord(value)) {
        return "text_match value must be an object with a pattern";
      }
      const { pattern, flags } = value;
      if (typeof pattern !== "string" || pattern === "") return "Text match pattern is required";
      if (pattern.length > REGEX_PATTERN_MAX_LENGTH) {
        return `Pattern exceeds the ${REGEX_PATTERN_MAX_LENGTH}-character limit`;
      }
      if (flags !== undefined && typeof flags !== "string") {
        return "text_match flags must be a string";
      }
      if (!flagsAllowed(flags)) return "Unsupported regex flag";
      if (c.operator === "regex") {
        if (NESTED_QUANTIFIER.test(pattern)) {
          return "Regex pattern must not repeat a group that already contains a repeat";
        }
        try {
          new RegExp(pattern, flags ?? "");
        } catch {
          return "Invalid regex pattern";
        }
      }
      return null;
    },
    evaluate(
      c: { operator: "contains" | "exact" | "regex"; value: TextMatchValue },
      event: AutomationEvent
    ) {
      // Sources with no text to match are not subject to the condition.
      if (event.source !== "slack" && event.source !== "github") return true;
      const matchable = matchableText(event);
      // Defensive input bound — the normalizers already cap text at this length.
      if (!matchable || matchable.text.length > matchable.maxLength) return false;
      return textMatches(c.operator, c.value, matchable.text);
    },
  },
} satisfies Partial<ConditionRegistry>;
