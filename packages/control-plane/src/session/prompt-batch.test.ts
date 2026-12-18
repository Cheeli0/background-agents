import { MAX_GITHUB_AUTOFIX_PROMPT_BYTES } from "@open-inspect/shared";
import { MAX_WEB_PROMPT_CHARS } from "@open-inspect/shared/types/prompts";
import type { ResolvedSessionAttachment } from "@open-inspect/shared/types/session-attachments";
import { describe, expect, it } from "vitest";
import { buildAutofixPrompt } from "../autofix/prompt";
import {
  autofixFeedbackOf,
  batchKindOf,
  buildBatchPrompt,
  planBatch,
  type ParseAttachments,
} from "./prompt-batch";
import type { MessageRow } from "./types";

let sequence = 0;
function message(overrides: Partial<MessageRow> = {}): MessageRow {
  sequence += 1;
  return {
    id: `msg-${sequence}`,
    author_id: "part-1",
    content: `prompt ${sequence}`,
    source: "web",
    model: null,
    reasoning_effort: null,
    attachments: null,
    callback_context: null,
    client_request_id: null,
    request_fingerprint: null,
    autofix_feedback_key: null,
    autofix_pr_key: null,
    origin_context: null,
    status: "pending",
    error_message: null,
    stop_confirmation_deadline: null,
    reported_cost_usd: 0,
    created_at: sequence,
    started_at: null,
    completed_at: null,
    admitted_canonical_user_id: "user-1",
    mcp_eligible: 1,
    ...overrides,
  };
}

function feedbackMessage(
  id: number,
  { pr = "github:1:1", reviewer = "a", body = `fix ${id}` } = {}
): MessageRow {
  const url = `https://github.com/acme/web/pull/1#issuecomment-${id}`;
  return message({
    source: "github",
    author_id: `reviewer-${reviewer}`,
    autofix_pr_key: pr,
    autofix_feedback_key: `github:pr_comment:${id}`,
    origin_context: JSON.stringify({
      kind: "pr_comment",
      authorType: "human",
      feedbackUrl: url,
      feedback: { version: 1, kind: "pr_comment", url, body },
    }),
    admitted_canonical_user_id: null,
    mcp_eligible: 0,
  });
}

const SESSION_MODEL = "anthropic/claude-sonnet-4-6";
/** Messages without a model or effort inherit the session's, as dispatch resolves them. */
const sessionSettings = (m: MessageRow) =>
  JSON.stringify([m.model ?? SESSION_MODEL, m.reasoning_effort ?? "medium"]);
const noAttachments: ParseAttachments = () => undefined;
const plan = (lead: MessageRow, queue: MessageRow[], parse = noAttachments) =>
  planBatch(lead, queue, parse, sessionSettings);
const ids = (planned: ReturnType<typeof planBatch>) => planned?.messages.map((m) => m.id) ?? null;

describe("batchKindOf", () => {
  it("merges chat typed into a session and pull request feedback only", () => {
    expect(batchKindOf(message())).toBe("chat");
    expect(batchKindOf(message({ source: "extension" }))).toBe("chat");
    expect(batchKindOf(feedbackMessage(1))).toBe("autofix");
    for (const source of ["slack", "linear", "automation", "agent", "api"] as const) {
      expect(batchKindOf(message({ source }))).toBeNull();
    }
    // A GitHub @mention is not Autofix feedback.
    expect(batchKindOf(message({ source: "github" }))).toBeNull();
    // A chat prompt with a callback expects its own reply.
    expect(batchKindOf(message({ callback_context: "{}" }))).toBeNull();
  });
});

describe("planBatch", () => {
  it("runs a lone prompt on its own", () => {
    const lead = message();
    expect(plan(lead, [lead])).toBeNull();
  });

  it("merges the author's prompts across web and the extension", () => {
    const lead = message();
    const second = message({ source: "extension" });
    const third = message();
    const planned = plan(lead, [lead, second, third]);
    expect(planned?.kind).toBe("chat");
    expect(ids(planned)).toEqual([lead.id, second.id, third.id]);
    expect(planned?.content).toContain("You have 3 messages from the same user");
  });

  it("matches a prompt that names the session's model with one that inherits it", () => {
    const lead = message();
    const named = message({ model: SESSION_MODEL, reasoning_effort: "medium" });
    expect(ids(plan(lead, [lead, named]))).toEqual([lead.id, named.id]);
  });

  it.each([
    ["another author", { author_id: "part-2" }],
    ["different access", { mcp_eligible: 0 }],
    ["another account", { admitted_canonical_user_id: "user-2" }],
    ["another model", { model: "openai/gpt-5.5" }],
    ["another reasoning effort", { reasoning_effort: "high" }],
    ["a message with no kind", { source: "slack" as const }],
  ])("ends the batch at %s, even when a match follows", (_case, overrides) => {
    const lead = message();
    const before = message();
    const breaker = message(overrides);
    const after = message();
    expect(ids(plan(lead, [lead, before, breaker, after]))).toEqual([lead.id, before.id]);
  });

  it("keeps queue order: PR comment, web, PR comment, web runs as four turns", () => {
    const queue = [feedbackMessage(1), message(), feedbackMessage(2), message()];
    for (let i = 0; i < queue.length; i++) {
      expect(plan(queue[i], queue.slice(i))).toBeNull();
    }
  });

  it("stops growing a chat batch before it would exceed the prompt length", () => {
    const half = "x".repeat(MAX_WEB_PROMPT_CHARS / 2);
    const lead = message({ content: half });
    const second = message({ content: "short" });
    const tooLong = message({ content: half });
    const afterwards = message({ content: "short" });
    const planned = plan(lead, [lead, second, tooLong, afterwards]);
    expect(ids(planned)).toEqual([lead.id, second.id]);
    expect(planned!.content.length).toBeLessThanOrEqual(MAX_WEB_PROMPT_CHARS);
  });

  it("stops growing a chat batch before it would exceed the attachment limit", () => {
    const withAttachments = (count: number) =>
      message({
        attachments: JSON.stringify(Array.from({ length: count }, (_, i) => `${sequence}-${i}`)),
      });
    const parse = (attachments: string | null) =>
      attachments
        ? (JSON.parse(attachments) as string[]).map(
            (attachmentId) => ({ attachmentId }) as unknown as ResolvedSessionAttachment
          )
        : undefined;
    const lead = withAttachments(3);
    const second = withAttachments(3);
    const third = withAttachments(1);
    const planned = plan(lead, [lead, second, third], parse);
    expect(ids(planned)).toEqual([lead.id, second.id]);
    expect(planned?.attachments).toHaveLength(6);
  });

  it("rebuilds the same prompt from the original messages", () => {
    const lead = feedbackMessage(1);
    const second = feedbackMessage(2);
    const planned = plan(lead, [lead, second]);
    expect(buildBatchPrompt("autofix", [lead, second], noAttachments)).toEqual({
      content: planned!.content,
      attachments: null,
    });
    // The lead keeps what its author wrote; nothing stores the merged prompt.
    expect(lead.content).toBe("prompt " + lead.id.slice(4));
  });

  it("merges one reviewer's feedback on the same pull request", () => {
    const lead = feedbackMessage(1);
    const second = feedbackMessage(2);
    const planned = plan(lead, [lead, second]);
    expect(planned?.kind).toBe("autofix");
    expect(ids(planned)).toEqual([lead.id, second.id]);
    expect(planned?.content).toBe(
      buildAutofixPrompt([autofixFeedbackOf(lead)!, autofixFeedbackOf(second)!])
    );
  });

  it("ends a feedback batch at another reviewer or another pull request", () => {
    const lead = feedbackMessage(1);
    expect(
      plan(lead, [lead, feedbackMessage(2, { reviewer: "b" }), feedbackMessage(3)])
    ).toBeNull();
    expect(
      plan(lead, [lead, feedbackMessage(4, { pr: "github:1:2" }), feedbackMessage(5)])
    ).toBeNull();
  });

  it("lets feedback without a recoverable payload run on its own", () => {
    const lead = feedbackMessage(1);
    const unreadable = { ...feedbackMessage(2), origin_context: "{not json" };
    const second = feedbackMessage(3);
    expect(plan(lead, [lead, unreadable, second])).toBeNull();
    expect(plan(unreadable, [unreadable, second])).toBeNull();
  });

  it("stops growing a feedback batch before it would exceed the prompt byte limit", () => {
    const body = "y".repeat(MAX_GITHUB_AUTOFIX_PROMPT_BYTES / 2);
    const lead = feedbackMessage(1, { body });
    const second = feedbackMessage(2, { body });
    expect(plan(lead, [lead, second])).toBeNull();
  });
});

describe("buildAutofixPrompt", () => {
  it("keeps the single-feedback prompt shape", () => {
    const single = buildAutofixPrompt([autofixFeedbackOf(feedbackMessage(1))!]);
    expect(single.startsWith("Address the following pull request feedback")).toBe(true);
    expect(single).toContain('"kind": "pr_comment"');
    expect(single).not.toContain("[\n");
  });

  it("serializes several pieces as one array under one preamble", () => {
    const prompt = buildAutofixPrompt([
      autofixFeedbackOf(feedbackMessage(1))!,
      autofixFeedbackOf(feedbackMessage(2))!,
    ]);
    expect(prompt.match(/<github_feedback_data>/g)).toHaveLength(1);
    expect(prompt).toContain("Address the following 2 pieces of pull request feedback");
    expect(prompt).toContain("<github_feedback_data>\n\n[");
  });
});
