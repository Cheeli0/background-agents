/**
 * GitHub slash commands: a comment on a pull request or issue that starts a line
 * with a command such as `/custom-review`.
 *
 * A command automation is an ordinary `issue_comment.created` GitHub event
 * automation whose `text_match` condition has the exact shape built here, so it
 * needs no storage of its own and the generic event pipeline admits it. Clients
 * read the command back from the condition with `getGitHubCommand`.
 */

import type { TriggerCondition } from "../types";

export const GITHUB_COMMAND_EVENT_TYPE = "issue_comment.created";

export const GITHUB_COMMAND_MAX_LENGTH = 64;

/** Regex flags of a command condition: `^` anchors at the start of any line of the comment. */
const COMMAND_FLAGS = "m";
const COMMAND_PATTERN_PREFIX = "^";
const COMMAND_PATTERN_SUFFIX = "(?:\\s|$)";
const COMMAND_SHAPE = /^\/[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

type TextMatchCondition = Extract<TriggerCondition, { type: "text_match" }>;

export type GitHubCommandParseResult =
  { success: true; command: string } | { success: false; error: string };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function unescapeRegExp(text: string): string {
  return text.replace(/\\(.)/g, "$1");
}

/** Validate a command as typed: a leading slash, then letters, digits, `_`, `-`, `.` or `:`. */
export function parseGitHubCommand(input: string): GitHubCommandParseResult {
  const command = input.trim();
  if (!COMMAND_SHAPE.test(command)) {
    return {
      success: false,
      error:
        "Command must start with / and a letter or number, followed by letters, numbers, or - _ . : (no spaces)",
    };
  }
  if (command.length > GITHUB_COMMAND_MAX_LENGTH) {
    return {
      success: false,
      error: `Command must be at most ${GITHUB_COMMAND_MAX_LENGTH} characters`,
    };
  }
  return { success: true, command };
}

/**
 * The condition matching a comment with `command` at the start of a line and nothing
 * but a word break after it, so `/review` does not match `/reviewer`.
 */
export function buildGitHubCommandCondition(command: string): TextMatchCondition {
  return {
    type: "text_match",
    operator: "regex",
    value: {
      pattern: `${COMMAND_PATTERN_PREFIX}${escapeRegExp(command)}${COMMAND_PATTERN_SUFFIX}`,
      flags: COMMAND_FLAGS,
    },
  };
}

/** The command a condition built by `buildGitHubCommandCondition` matches, or null for any other. */
function commandOfCondition(condition: TriggerCondition): string | null {
  if (condition.type !== "text_match" || condition.operator !== "regex") return null;
  const { pattern, flags } = condition.value;
  if (flags !== COMMAND_FLAGS) return null;
  if (!pattern.startsWith(COMMAND_PATTERN_PREFIX) || !pattern.endsWith(COMMAND_PATTERN_SUFFIX)) {
    return null;
  }
  const escaped = pattern.slice(
    COMMAND_PATTERN_PREFIX.length,
    pattern.length - COMMAND_PATTERN_SUFFIX.length
  );
  const parsed = parseGitHubCommand(unescapeRegExp(escaped));
  if (!parsed.success) return null;
  return buildGitHubCommandCondition(parsed.command).value.pattern === pattern
    ? parsed.command
    : null;
}

/**
 * The command of a GitHub command automation, or null when the trigger is not one:
 * an issue comment event with a command condition.
 */
export function getGitHubCommand(
  eventType: string | null | undefined,
  conditions: readonly TriggerCondition[]
): string | null {
  if (eventType !== GITHUB_COMMAND_EVENT_TYPE) return null;
  for (const condition of conditions) {
    const command = commandOfCondition(condition);
    if (command !== null) return command;
  }
  return null;
}

/** True for the condition `buildGitHubCommandCondition` builds, whatever its command. */
export function isGitHubCommandCondition(condition: TriggerCondition): boolean {
  return commandOfCondition(condition) !== null;
}
