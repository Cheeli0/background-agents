import { githubAutofixOriginSchema, type GitHubAutofixFeedback } from "@open-inspect/shared";
import { MAX_WEB_PROMPT_CHARS } from "@open-inspect/shared/types/prompts";
import {
  MAX_SESSION_ATTACHMENTS_PER_MESSAGE,
  type ResolvedSessionAttachment,
} from "@open-inspect/shared/types/session-attachments";
import { autofixPromptFits, buildAutofixPrompt } from "../autofix/prompt";
import type { MessageRow } from "./types";

/**
 * Auto-merge: whenever a turn is dispatched (after the agent finishes one, or once a booting
 * sandbox is ready), the oldest queued message leads it. The messages directly behind it join the
 * same turn while they match it; the first one that doesn't ends the batch and waits for the next
 * turn. Merging only removes turn boundaries: it never changes the order the agent reads messages.
 *
 * Two messages match when they have the same author with the same access, the same model and
 * reasoning effort once inherited from the session, and the same kind:
 *
 * - "chat": prompts typed into a session (web, extension).
 * - "autofix": pull request feedback, only for the same pull request.
 *
 * Everything else has no kind and runs one turn per message: Slack and Linear, whose replies are
 * posted per message, and tasks (automations, child sessions, API prompts), which each report
 * their own result.
 */
export type BatchKind = "chat" | "autofix";

/** What one original message contributes to a batch's prompt. */
export type BatchSource = Pick<MessageRow, "content" | "attachments" | "origin_context">;

/** Parses a message's stored attachments column. */
export type ParseAttachments = (
  attachments: string | null
) => ResolvedSessionAttachment[] | undefined;

/**
 * The model and reasoning effort a message would run with, after inheriting the session's. Two
 * messages share a turn only when these are equal, so one that names the session's model matches
 * one that names none.
 */
export type ResolveTurnSettings = (message: MessageRow) => string;

/** The prompt a batch delivers, rebuilt from its members' original messages. */
export interface BatchPrompt {
  content: string;
  /** Every member's attachments, in member order; null when there are none. */
  attachments: ResolvedSessionAttachment[] | null;
}

export interface PlannedBatch extends BatchPrompt {
  kind: BatchKind;
  /** The lead first, then each absorbed message in queue order. */
  messages: MessageRow[];
}

const CHAT_SOURCES: ReadonlySet<MessageRow["source"]> = new Set(["web", "extension"]);

export function batchKindOf(message: MessageRow): BatchKind | null {
  if (CHAT_SOURCES.has(message.source) && message.callback_context === null) return "chat";
  if (message.source === "github" && message.autofix_pr_key !== null) return "autofix";
  return null;
}

/** The structured feedback an Autofix message was queued with, or null when it can't be read. */
export function autofixFeedbackOf(message: Pick<MessageRow, "origin_context">) {
  if (!message.origin_context) return null;
  try {
    const parsed = githubAutofixOriginSchema.safeParse(JSON.parse(message.origin_context));
    return parsed.success ? (parsed.data.feedback ?? null) : null;
  } catch {
    return null;
  }
}

/** One prompt over several of the same author's queued prompts, in the order they were sent. */
export function buildChatBatchPrompt(contents: readonly string[]): string {
  const total = contents.length;
  return [
    `You have ${total} messages from the same user, delivered together. Read all of them before you act, then address each one. Where they conflict, the later message wins.`,
    ...contents.map((content, index) => `--- Message ${index + 1} of ${total} ---\n\n${content}`),
  ].join("\n\n");
}

/**
 * The prompt a batch of `kind` delivers for `members`, in member order, or null when a member's
 * pull request feedback can't be read. Nothing stores the merged prompt: the lead's row keeps
 * what its author wrote, and a requeued batch rebuilds its prompt from its members.
 */
export function buildBatchPrompt(
  kind: BatchKind,
  members: readonly BatchSource[],
  parseAttachments: ParseAttachments
): BatchPrompt | null {
  if (kind === "autofix") {
    const feedback = members.map(autofixFeedbackOf);
    if (feedback.some((piece) => piece === null)) return null;
    return {
      content: buildAutofixPrompt(feedback as GitHubAutofixFeedback[]),
      attachments: null,
    };
  }
  const attachments = members.flatMap((member) => parseAttachments(member.attachments) ?? []);
  return {
    content: buildChatBatchPrompt(members.map((member) => member.content)),
    attachments: attachments.length > 0 ? attachments : null,
  };
}

function fitsOnePrompt(kind: BatchKind, prompt: BatchPrompt): boolean {
  return kind === "autofix"
    ? autofixPromptFits(prompt.content)
    : prompt.content.length <= MAX_WEB_PROMPT_CHARS &&
        (prompt.attachments?.length ?? 0) <= MAX_SESSION_ATTACHMENTS_PER_MESSAGE;
}

/** The same author, acting with the same access: MCP connections, memories and git identity. */
function sameAuthorAndAccess(lead: MessageRow, candidate: MessageRow): boolean {
  return (
    candidate.author_id === lead.author_id &&
    (candidate.admitted_canonical_user_id ?? null) === (lead.admitted_canonical_user_id ?? null) &&
    (candidate.mcp_eligible ?? 0) === (lead.mcp_eligible ?? 0)
  );
}

function matches(
  kind: BatchKind,
  lead: MessageRow,
  candidate: MessageRow,
  turnSettings: ResolveTurnSettings
): boolean {
  if (batchKindOf(candidate) !== kind || !sameAuthorAndAccess(lead, candidate)) return false;
  if (turnSettings(candidate) !== turnSettings(lead)) return false;
  return (
    kind === "chat" ||
    (candidate.autofix_pr_key === lead.autofix_pr_key &&
      // Feedback whose payload can't be recovered runs on its own, with the prompt it was queued with.
      autofixFeedbackOf(candidate) !== null)
  );
}

/**
 * The batch `lead` would deliver from `pending` (queue order, oldest first), or null when the
 * message directly behind it can't join. The batch takes the unbroken run of matching messages
 * behind the lead, and stops before it would exceed the per-prompt ceilings that apply to a single
 * message of its kind.
 */
export function planBatch(
  lead: MessageRow,
  pending: readonly MessageRow[],
  parseAttachments: ParseAttachments,
  turnSettings: ResolveTurnSettings
): PlannedBatch | null {
  const kind = batchKindOf(lead);
  if (!kind || (kind === "autofix" && autofixFeedbackOf(lead) === null)) return null;
  const messages = [lead];
  let prompt: BatchPrompt | null = null;
  for (const candidate of pending) {
    if (candidate.id === lead.id) continue;
    if (!matches(kind, lead, candidate, turnSettings)) break;
    const next = buildBatchPrompt(kind, [...messages, candidate], parseAttachments);
    if (!next || !fitsOnePrompt(kind, next)) break;
    messages.push(candidate);
    prompt = next;
  }
  return prompt ? { kind, messages, ...prompt } : null;
}
