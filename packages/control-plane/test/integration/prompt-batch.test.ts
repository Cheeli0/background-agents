import {
  githubAutofixSessionResponseSchema,
  type GitHubAutofixSessionCommand,
} from "@open-inspect/shared";
import { TEST_MODELS } from "@open-inspect/shared/models";
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventRepository } from "../../src/session/event-repository";
import { MessageRepository } from "../../src/session/message-repository";
import { SessionAttachmentRepository } from "../../src/session/session-attachment-repository";
import { cleanD1Tables } from "./cleanup";
import {
  closeWebSocket,
  collectMessages,
  initNamedSession,
  openSandboxWs,
  queryDO,
  seedSandboxAuth,
} from "./helpers";
import { runInSessionDO } from "./session-do-access";

const SANDBOX_TOKEN = "prompt-batch-sandbox-token";
const SANDBOX_ID = "prompt-batch-sandbox";
const OWNER = "b".repeat(32);

type Command = Record<string, unknown> & {
  type: string;
  messageId?: string;
  content?: string;
  author?: { gitIdentity?: { mode: string } };
};

beforeEach(cleanD1Tables);
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanD1Tables();
});

/** A session with a connected sandbox, busy with a first prompt so later ones queue behind it. */
async function busySession() {
  const name = `prompt-batch-${crypto.randomUUID()}`;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO users (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`
  )
    .bind(OWNER, "Owner", 1, 1)
    .run();
  const { stub } = await initNamedSession(name, { userId: OWNER, canonicalUserId: OWNER });
  await seedSandboxAuth(stub, { authToken: SANDBOX_TOKEN, sandboxId: SANDBOX_ID });
  const { ws } = await openSandboxWs(name, { authToken: SANDBOX_TOKEN, sandboxId: SANDBOX_ID });
  expect(ws).not.toBeNull();
  const sandboxWs = ws!;
  sandboxWs.accept();

  const prompt = async (
    content: string,
    extra: Record<string, unknown> = {}
  ): Promise<{ messageId: string; deduplicated: boolean }> => {
    const response = await stub.fetch("http://internal/internal/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content,
        authorId: OWNER,
        canonicalUserId: OWNER,
        source: "web",
        ...extra,
      }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const autofix = async (
    command: Extract<GitHubAutofixSessionCommand, { type: "enqueue_feedback" }>
  ) => {
    const response = await stub.fetch("http://internal/internal/autofix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
    return githubAutofixSessionResponseSchema.parse(await response.json());
  };
  /** Finish the running turn and return the next prompt command the sandbox receives. */
  const completeAndTakeNext = async (messageId: string): Promise<Command | null> => {
    const next = collectMessages(sandboxWs, {
      until: (message) => message.type === "prompt" && message.messageId !== messageId,
    });
    sandboxWs.send(
      JSON.stringify({
        type: "execution_complete",
        messageId,
        success: true,
        sandboxId: SANDBOX_ID,
        timestamp: Date.now() / 1000,
      })
    );
    const messages = (await next) as Command[];
    return messages.find((m) => m.type === "prompt" && m.messageId !== messageId) ?? null;
  };

  const firstDispatch = collectMessages(sandboxWs, { until: (m) => m.type === "prompt" });
  const first = await prompt("First prompt");
  await firstDispatch;
  return { stub, sandboxWs, prompt, autofix, completeAndTakeNext, firstId: first.messageId };
}

function feedback(
  id: number,
  reviewer: { id: string; login: string },
  pullRequestNumber = 1,
  attemptLimit: number | null = null
): Extract<GitHubAutofixSessionCommand, { type: "enqueue_feedback" }> {
  const url = `https://github.com/acme/web/pull/${pullRequestNumber}#issuecomment-${id}`;
  return {
    type: "enqueue_feedback",
    feedbackKey: `github:pr_comment:${id}`,
    pullRequest: { repositoryId: "123", number: pullRequestNumber, artifactId: "pr" },
    prompt: `Address comment ${id}`,
    author: reviewer,
    origin: {
      kind: "pr_comment",
      authorType: "human",
      feedbackUrl: url,
      feedback: { version: 1, kind: "pr_comment", url, body: `Please fix ${id}` },
    },
    attemptLimit,
  };
}

const ALICE = { id: "7", login: "alice" };
const BOB = { id: "8", login: "bob" };

describe("auto-merge", () => {
  it("delivers the unbroken run of one author's matching prompts in one turn", async () => {
    const s = await busySession();
    const b = await s.prompt("Second");
    const c = await s.prompt("Third");
    const slack = await s.prompt("From Slack", { source: "slack" });
    const d = await s.prompt("Fourth");
    const otherModel = await s.prompt("Other model", { model: TEST_MODELS.reasoning });

    const batch = await s.completeAndTakeNext(s.firstId);
    expect(batch?.messageId).toBe(b.messageId);
    expect(batch?.content).toContain("You have 2 messages from the same user");
    expect(batch?.content).toMatch(/Second[\s\S]*Third/);
    // The Slack message ends the run: nothing behind it jumps ahead.
    expect(batch?.content).not.toContain("From Slack");
    expect(batch?.content).not.toContain("Fourth");

    // The absorbed rows are gone; one processing message carries the batch.
    const rows = await queryDO<{ id: string; status: string }>(
      s.stub,
      `SELECT id, status FROM messages ORDER BY created_at, rowid`
    );
    expect(rows).toEqual([
      { id: s.firstId, status: "completed" },
      { id: b.messageId, status: "processing" },
      { id: slack.messageId, status: "pending" },
      { id: d.messageId, status: "pending" },
      { id: otherModel.messageId, status: "pending" },
    ]);
    // One timeline user message per original message, each under the lead's id.
    const events = await queryDO<{ id: string; message_id: string; data: string }>(
      s.stub,
      `SELECT id, message_id, data FROM events WHERE type = 'user_message' AND message_id = ?
       ORDER BY timeline_sequence`,
      b.messageId
    );
    expect(events.map((event) => event.id)).toEqual([
      `user_message:${b.messageId}`,
      `user_message:${c.messageId}`,
    ]);
    expect(events.map((event) => JSON.parse(event.data).content)).toEqual(["Second", "Third"]);

    // The lead keeps what its author wrote; the messages API lists what its turn also delivered,
    // and every prompt still counts.
    const listed = await (
      await s.stub.fetch("http://internal/internal/messages")
    ).json<{
      messages: Array<{
        id: string;
        content: string;
        batchedMessages?: Array<{ id: string; content: string }>;
      }>;
    }>();
    const lead = listed.messages.find((message) => message.id === b.messageId);
    expect(lead?.content).toBe("Second");
    expect(lead?.batchedMessages?.map(({ id, content }) => [id, content])).toEqual([
      [c.messageId, "Third"],
    ]);

    // Then each message runs in queue order: Slack alone, and a different model ends the run.
    const next = await s.completeAndTakeNext(b.messageId);
    expect(next).toMatchObject({ messageId: slack.messageId, content: "From Slack" });
    const fourth = await s.completeAndTakeNext(slack.messageId);
    expect(fourth).toMatchObject({ messageId: d.messageId, content: "Fourth" });
    const last = await s.completeAndTakeNext(d.messageId);
    expect(last).toMatchObject({ messageId: otherModel.messageId, content: "Other model" });
    await closeWebSocket(s.sandboxWs);
  });

  it("resolves a retried request absorbed into a batch to the batch's lead", async () => {
    const s = await busySession();
    const b = await s.prompt("Second", { clientRequestId: "req-b" });
    await s.prompt("Third", { clientRequestId: "req-c" });
    await s.completeAndTakeNext(s.firstId);

    const retried = await s.prompt("Third", { clientRequestId: "req-c" });
    expect(retried).toMatchObject({ messageId: b.messageId, deduplicated: true });
    expect(
      await queryDO<{ count: number }>(s.stub, `SELECT COUNT(*) AS count FROM messages`)
    ).toEqual([{ count: 2 }]);

    const conflicting = await s.stub.fetch("http://internal/internal/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "Something else",
        authorId: OWNER,
        canonicalUserId: OWNER,
        source: "web",
        clientRequestId: "req-c",
      }),
    });
    expect(conflicting.status).toBe(409);
    await closeWebSocket(s.sandboxWs);
  });

  it("delivers one reviewer's feedback on a pull request in one turn, in queue order", async () => {
    const s = await busySession();
    const one = await s.autofix(feedback(1, ALICE));
    await s.autofix(feedback(2, ALICE));
    const bob = await s.autofix(feedback(3, BOB));
    const web = await s.prompt("A web prompt in between");
    const later = await s.autofix(feedback(4, ALICE));
    const messageId = (result: typeof one) =>
      result.kind === "enqueued" ? result.messageId : undefined;

    const batch = await s.completeAndTakeNext(s.firstId);
    expect(batch?.messageId).toBe(messageId(one));
    expect(batch?.content).toContain("Address the following 2 pieces of pull request feedback");
    expect(batch?.content).toMatch(/Please fix 1[\s\S]*Please fix 2/);
    expect(batch?.content).not.toContain("Please fix 3");
    // One reviewer's batch commits as that reviewer, as a single piece of feedback does.
    expect(batch?.author?.gitIdentity?.mode).toBe("attributed-user");

    // A redelivered webhook for absorbed feedback resolves to the lead, not a second turn.
    const duplicate = await s.autofix(feedback(2, ALICE));
    expect(duplicate).toEqual({ kind: "duplicate", messageId: batch?.messageId });

    // Another reviewer, a web prompt and the feedback behind them each get their own turn.
    const next = await s.completeAndTakeNext(batch!.messageId!);
    expect(next?.messageId).toBe(messageId(bob));
    const then = await s.completeAndTakeNext(next!.messageId!);
    expect(then?.messageId).toBe(web.messageId);
    const after = await s.completeAndTakeNext(web.messageId);
    expect(after?.messageId).toBe(messageId(later));
    await closeWebSocket(s.sandboxWs);
  });

  it("counts each absorbed piece of feedback against the pull request's attempt limit", async () => {
    const s = await busySession();
    await s.autofix(feedback(1, ALICE, 1, 3));
    await s.autofix(feedback(2, ALICE, 1, 3));
    await s.autofix(feedback(3, ALICE, 1, 3));
    await s.completeAndTakeNext(s.firstId);

    expect(await s.autofix(feedback(4, ALICE, 1, 3))).toEqual({
      kind: "rejected",
      reason: "attempt_limit",
    });
    await closeWebSocket(s.sandboxWs);
  });

  it("stops the whole batch", async () => {
    const s = await busySession();
    const b = await s.prompt("Second");
    await s.prompt("Third");
    await s.completeAndTakeNext(s.firstId);

    const stopped = await s.stub.fetch("http://internal/internal/stop", { method: "POST" });
    expect(stopped.status).toBe(200);
    s.sandboxWs.send(
      JSON.stringify({
        type: "execution_complete",
        messageId: b.messageId,
        success: false,
        error: "Stopped",
        sandboxId: SANDBOX_ID,
        timestamp: Date.now() / 1000,
      })
    );
    await vi.waitFor(async () => {
      expect(
        await queryDO<{ status: string }>(
          s.stub,
          `SELECT status FROM messages WHERE status IN ('pending', 'processing')`
        )
      ).toEqual([]);
    });
    await closeWebSocket(s.sandboxWs);
  });
});

describe("batch claim storage", () => {
  it("merges, requeues whole, and cancels whole", async () => {
    const { stub } = await initNamedSession(`prompt-batch-store-${crypto.randomUUID()}`);
    await runInSessionDO(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const transaction = <T>(callback: () => T) => state.storage.transactionSync(callback);
      const attachments = new SessionAttachmentRepository(sql);
      const messages = new MessageRepository(
        sql,
        transaction,
        attachments,
        new EventRepository(sql, transaction)
      );
      const authorId = (
        sql.exec(`SELECT id FROM participants LIMIT 1`).toArray()[0] as { id: string }
      ).id;
      for (const [id, createdAt] of [
        ["lead", 1],
        ["follower", 2],
      ] as const) {
        messages.createMessage({
          id,
          authorId,
          content: id,
          source: "web",
          clientRequestId: `req-${id}`,
          requestFingerprint: `fp-${id}`,
          status: "pending",
          createdAt,
        });
      }
      attachments.create({
        id: "att-1",
        mimeType: "image/png",
        sizeBytes: 1,
        objectKey: "k",
        createdAt: 1,
      });
      attachments.claimForMessage("follower", ["att-1"]);

      const member = (id: string, position: number) => ({
        member_id: id,
        lead_id: "lead",
        position,
        author_id: authorId,
        source: "web" as const,
        content: id,
        attachments: null,
        origin_context: null,
        client_request_id: `req-${id}`,
        request_fingerprint: `fp-${id}`,
        autofix_feedback_key: null,
        autofix_pr_key: null,
        created_at: position + 1,
      });
      const userMessage = (memberId: string) => ({
        memberId,
        event: {
          type: "user_message" as const,
          content: memberId,
          messageId: "lead",
          timestamp: 1,
        },
      });
      expect(
        messages.startMessageProcessing(
          "lead",
          10,
          [userMessage("lead"), userMessage("follower")],
          [member("lead", 0), member("follower", 1)]
        )
      ).toBe(true);

      // The lead keeps what its author wrote; the merged prompt is rebuilt from the members.
      expect(messages.getMessageContent("lead")).toBe("lead");
      expect(messages.getMessageCount()).toBe(2);
      expect(messages.getMessageById("follower")).toBeNull();
      expect(sql.exec(`SELECT message_id FROM attachments WHERE id = 'att-1'`).toArray()).toEqual([
        { message_id: "lead" },
      ]);
      expect(messages.findPromptRequest("req-follower")).toEqual({
        messageId: "lead",
        authorId,
        requestFingerprint: "fp-follower",
      });
      expect(messages.findPromptRequest("req-lead")?.requestFingerprint).toBe("fp-lead");

      // Requeue removes every user message of the batch but keeps its members.
      messages.updateMessageToPending("lead");
      expect(sql.exec(`SELECT id FROM events WHERE type = 'user_message'`).toArray()).toEqual([]);
      expect(messages.getBatchMembers("lead").map((m) => m.member_id)).toEqual([
        "lead",
        "follower",
      ]);
      // The queue shows what the authors wrote, not the merged prompt.
      expect(
        messages
          .listQueuedPrompts()
          .map(({ message, content, status }) => ({ id: message.id, content, status }))
      ).toEqual([{ id: "lead", content: "lead\n\nfollower", status: "pending" }]);

      // Removing a requeued batch removes it whole.
      expect(messages.cancelPendingMessage("lead")).toBe(true);
      expect(messages.getBatchMembers("lead")).toEqual([]);
      expect(messages.findPromptRequest("req-follower")).toBeNull();
      expect(sql.exec(`SELECT message_id FROM attachments WHERE id = 'att-1'`).toArray()).toEqual([
        { message_id: null },
      ]);
    });
  });

  it("claims nothing when an absorbed message is no longer pending", async () => {
    const { stub } = await initNamedSession(`prompt-batch-race-${crypto.randomUUID()}`);
    await runInSessionDO(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const transaction = <T>(callback: () => T) => state.storage.transactionSync(callback);
      const messages = new MessageRepository(
        sql,
        transaction,
        new SessionAttachmentRepository(sql),
        new EventRepository(sql, transaction)
      );
      const authorId = (
        sql.exec(`SELECT id FROM participants LIMIT 1`).toArray()[0] as { id: string }
      ).id;
      messages.createMessage({
        id: "lead",
        authorId,
        content: "lead",
        source: "web",
        status: "pending",
        createdAt: 1,
      });
      const member = (id: string, position: number) => ({
        member_id: id,
        lead_id: "lead",
        position,
        author_id: authorId,
        source: "web" as const,
        content: id,
        attachments: null,
        origin_context: null,
        client_request_id: null,
        request_fingerprint: null,
        autofix_feedback_key: null,
        autofix_pr_key: null,
        created_at: position + 1,
      });
      expect(
        messages.startMessageProcessing("lead", 10, [], [member("lead", 0), member("gone", 1)])
      ).toBe(false);
      expect(messages.getMessageStatus("lead")).toBe("pending");
      expect(messages.getMessageContent("lead")).toBe("lead");
      expect(messages.getBatchMembers("lead")).toEqual([]);
    });
  });
});
