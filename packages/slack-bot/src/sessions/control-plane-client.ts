import {
  createSessionResponseSchema,
  sendPromptResponseSchema,
  type CreateSessionResponse,
  type SendPromptResponse,
} from "@open-inspect/shared/types/session-api";
import type { SessionAttachmentReference } from "@open-inspect/shared/types/session-attachments";
import type { ActorEnrollmentOutcome } from "@open-inspect/shared/types/actors";
import { enrollActor as enrollServiceActor } from "@open-inspect/shared/actor-enrollment";
import { listArtifactsResponseSchema } from "@open-inspect/shared/types/artifacts";
import { ProtectedReadError } from "@open-inspect/shared/completion/extractor";
import type { HarnessId } from "@open-inspect/shared/harnesses";
import { signedControlPlaneFetch, type ControlPlaneEnv } from "../internal-auth";
import { createLogger } from "../logger";
import { buildSessionTargetRequestFields, targetId, type SlackSessionTarget } from "../targets";
import type { CallbackContext } from "@open-inspect/shared/types/session-api";
import { OUTBOUND_REQUEST_TIMEOUT_MS } from "../request-options";
import type { SlackActorIdentity } from "../user-identity";
import { z } from "zod";

const log = createLogger("handler");

// Each field is read independently, so one malformed field does not discard the others.
const optionalString = z.string().optional().catch(undefined);
const controlPlaneErrorBodySchema = z.object({
  error: optionalString,
  code: optionalString,
  reason_code: optionalString,
  repository: optionalString,
});

type ControlPlaneErrorBody = z.infer<typeof controlPlaneErrorBodySchema>;

async function readErrorBody(response: Response): Promise<ControlPlaneErrorBody> {
  const parsed = controlPlaneErrorBodySchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data : {};
}

interface CreateSessionOptions {
  target: SlackSessionTarget;
  teamId?: string | null;
  harness: HarnessId;
  model: string;
  reasoningEffort?: string;
  branch?: string;
  traceId?: string;
  slackUserId?: string;
  actorDisplayName?: string;
  actorEmail?: string;
  /** A one-to-one conversation with the actor, the only Slack origin that uses personal memory. */
  directMessage?: boolean;
}

export type SendPromptResult =
  | { ok: true; data: SendPromptResponse }
  | { ok: false; reason: "stale" | "forbidden" | "transient" | "channel_scope_denied" }
  /**
   * The control plane refused the prompt's model; `message` is its explanation.
   * "provider_not_connected": the model's provider is not connected.
   * "harness_model_incompatible": the session's harness cannot run the model.
   */
  | { ok: false; reason: "harness_model_incompatible" | "provider_not_connected"; message: string };

export interface CreateSessionFailure {
  error: {
    status: number;
    code?: string;
    reasonCode?: string;
    repository?: string;
    /** The control plane's explanation, relayed as is for refusals written for users. */
    message?: string;
  };
}

export async function checkPublicationAccess(
  env: ControlPlaneEnv,
  sessionId: string,
  channel: string,
  traceId?: string
): Promise<"allowed" | "denied" | "unavailable"> {
  const url = new URL(`https://internal/sessions/${encodeURIComponent(sessionId)}/artifacts`);
  url.searchParams.set("channel", `slack:${channel}`);
  url.searchParams.set("purpose", "slack-post");
  try {
    const response = await signedControlPlaneFetch(
      env,
      { method: "GET", url: url.toString(), traceId },
      { signal: AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS) }
    );
    if (response.status === 403 || response.status === 404) return "denied";
    if (!response.ok) return "unavailable";
    return listArtifactsResponseSchema.safeParse(await response.json()).success
      ? "allowed"
      : "unavailable";
  } catch {
    return "unavailable";
  }
}

export async function requirePublicationAccess(
  env: ControlPlaneEnv,
  sessionId: string,
  channel: string,
  traceId?: string
): Promise<void> {
  const access = await checkPublicationAccess(env, sessionId, channel, traceId);
  if (access !== "allowed")
    throw new ProtectedReadError(
      `Control plane publication access ${access}`,
      access === "denied" ? 403 : undefined
    );
}

/**
 * Present the actor's Slack profile before any other request that carries the
 * actor. The control plane links a new actor to an existing user by email
 * only when it enrolls the actor, and refuses a new Slack actor that has no
 * email (`email_required`); a known actor enrolls with or without one.
 * Callers stop on any other outcome rather than send requests carrying an
 * actor the control plane has not linked.
 */
export async function enrollActor(
  env: ControlPlaneEnv,
  actor: SlackActorIdentity,
  traceId?: string
): Promise<ActorEnrollmentOutcome> {
  const result = await enrollServiceActor(
    "slack-bot",
    env,
    {
      actor: `slack:${actor.userId}`,
      profile: { displayName: actor.displayName, email: actor.email },
      traceId,
    },
    AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS)
  );
  if (result.outcome !== "enrolled") {
    log.warn("control_plane.enroll_actor", {
      trace_id: traceId,
      slack_user_id: actor.userId,
      outcome: result.outcome,
      http_status: result.httpStatus,
      error_code: result.errorCode,
      error: result.error,
    });
  }
  return result.outcome;
}

export async function createSession(
  env: ControlPlaneEnv,
  options: CreateSessionOptions
): Promise<CreateSessionResponse | CreateSessionFailure | null> {
  const {
    target,
    teamId,
    harness,
    model,
    reasoningEffort,
    branch,
    traceId,
    slackUserId,
    actorDisplayName,
    actorEmail,
    directMessage,
  } = options;
  const startTime = Date.now();
  const base = {
    trace_id: traceId,
    target_id: targetId(target),
    harness,
    model,
    reasoning_effort: reasoningEffort,
    branch,
    slack_user_id: slackUserId,
  };
  try {
    const url = "https://internal/sessions";
    const body = JSON.stringify({
      ...buildSessionTargetRequestFields(target, branch),
      teamId,
      harness,
      model,
      reasoningEffort,
      actorDisplayName,
      actorEmail,
      ...(directMessage ? { directMessage } : {}),
    });
    const response = await signedControlPlaneFetch(
      env,
      {
        method: "POST",
        url,
        body,
        actor: slackUserId ? `slack:${slackUserId}` : undefined,
        traceId,
      },
      { signal: AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS) }
    );
    if (!response.ok) {
      log.error("control_plane.create_session", {
        ...base,
        outcome: "error",
        http_status: response.status,
        duration_ms: Date.now() - startTime,
      });
      const body = await readErrorBody(response);
      return {
        error: {
          status: response.status,
          code: body.code,
          reasonCode: body.reason_code,
          repository: body.repository,
          message: body.error,
        },
      };
    }
    const result = createSessionResponseSchema.safeParse(await response.json());
    if (!result.success) {
      log.error("control_plane.create_session", {
        ...base,
        outcome: "error",
        error: new Error("Invalid control plane create session response"),
        duration_ms: Date.now() - startTime,
      });
      return null;
    }
    log.info("control_plane.create_session", {
      ...base,
      outcome: "success",
      session_id: result.data.sessionId,
      http_status: 200,
      duration_ms: Date.now() - startTime,
    });
    return result.data;
  } catch (e) {
    log.error("control_plane.create_session", {
      ...base,
      outcome: "error",
      error: e instanceof Error ? e : new Error(String(e)),
      duration_ms: Date.now() - startTime,
    });
    return null;
  }
}

export interface SendPromptOptions {
  sessionId: string;
  channel: string;
  content: string;
  authorId: string;
  model?: string;
  reasoningEffort?: string;
  callbackContext?: CallbackContext;
  attachments?: SessionAttachmentReference[];
  traceId?: string;
}

export async function sendPrompt(
  env: ControlPlaneEnv,
  options: SendPromptOptions
): Promise<SendPromptResult> {
  const {
    sessionId,
    channel,
    content,
    authorId,
    model,
    reasoningEffort,
    callbackContext,
    attachments,
    traceId,
  } = options;
  const startTime = Date.now();
  const base = { trace_id: traceId, session_id: sessionId, source: "slack" };
  try {
    const url = new URL(`https://internal/sessions/${sessionId}/prompt`);
    url.searchParams.set("channel", `slack:${channel}`);
    const body = JSON.stringify({
      content,
      source: "slack",
      model,
      reasoningEffort,
      callbackContext,
      ...(attachments?.length ? { attachments } : {}),
    });
    const response = await signedControlPlaneFetch(
      env,
      {
        method: "POST",
        url: url.toString(),
        body,
        actor: authorId.startsWith("slack:") ? authorId : undefined,
        traceId,
      },
      { signal: AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS) }
    );
    if (!response.ok) {
      const body = await readErrorBody(response);
      log.error("control_plane.send_prompt", {
        ...base,
        outcome: "error",
        http_status: response.status,
        error_code: body.code,
        duration_ms: Date.now() - startTime,
      });
      if (body.code === "slack_channel_scope_denied") {
        return { ok: false, reason: "channel_scope_denied" };
      }
      // The control plane always explains this refusal; the reply relays its message.
      if (response.status === 400 && body.code === "HARNESS_MODEL_INCOMPATIBLE" && body.error) {
        return { ok: false, reason: "harness_model_incompatible", message: body.error };
      }
      if (response.status === 400 && body.code === "provider_not_connected" && body.error) {
        return { ok: false, reason: "provider_not_connected", message: body.error };
      }
      return {
        ok: false,
        reason:
          response.status === 404 ? "stale" : response.status === 403 ? "forbidden" : "transient",
      };
    }
    const result = sendPromptResponseSchema.safeParse(await response.json());
    if (!result.success) {
      log.error("control_plane.send_prompt", {
        ...base,
        outcome: "error",
        error: new Error("Invalid control plane send prompt response"),
        duration_ms: Date.now() - startTime,
      });
      return { ok: false, reason: "transient" };
    }
    log.info("control_plane.send_prompt", {
      ...base,
      outcome: "success",
      message_id: result.data.messageId,
      http_status: 200,
      duration_ms: Date.now() - startTime,
    });
    return { ok: true, data: result.data };
  } catch (e) {
    log.error("control_plane.send_prompt", {
      ...base,
      outcome: "error",
      error: e instanceof Error ? e : new Error(String(e)),
      duration_ms: Date.now() - startTime,
    });
    return { ok: false, reason: "transient" };
  }
}

export type StopSessionResult = "stopped" | "forbidden" | "not_found" | "error";

/**
 * Stop a session's running turn as `slack:<userId>`. The control plane's
 * `lifecycle` permission decides whether that person may stop it.
 */
export async function stopSession(
  env: ControlPlaneEnv,
  sessionId: string,
  slackUserId: string,
  traceId?: string
): Promise<StopSessionResult> {
  const base = { trace_id: traceId, session_id: sessionId, slack_user_id: slackUserId };
  try {
    const response = await signedControlPlaneFetch(
      env,
      {
        method: "POST",
        url: `https://internal/sessions/${encodeURIComponent(sessionId)}/stop`,
        actor: `slack:${slackUserId}`,
        traceId,
      },
      { signal: AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS) }
    );
    if (response.ok) return "stopped";
    log.warn("control_plane.stop_session", { ...base, http_status: response.status });
    if (response.status === 401 || response.status === 403) return "forbidden";
    if (response.status === 404) return "not_found";
    return "error";
  } catch (error) {
    log.warn("control_plane.stop_session", {
      ...base,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return "error";
  }
}

/** Whether a session has a turn running or waiting to run. */
export type SessionWork = "busy" | "idle" | "unknown";

const messagePageSchema = z.object({ messages: z.array(z.unknown()) });

/**
 * Read whether the session has a turn running or queued, as the channel's
 * publisher. Slack's session status must only leave `processing` when nothing
 * is: a turn ending or being stopped says nothing about a follow-up queued
 * behind it.
 */
export async function readSessionWork(
  env: ControlPlaneEnv,
  sessionId: string,
  channel: string,
  traceId?: string
): Promise<SessionWork> {
  const countOf = async (status: "pending" | "processing") => {
    const url = new URL(`https://internal/sessions/${encodeURIComponent(sessionId)}/messages`);
    url.searchParams.set("status", status);
    // Only Slack prompts: a web prompt's completion never clears Slack's status.
    url.searchParams.set("source", "slack");
    url.searchParams.set("limit", "1");
    url.searchParams.set("channel", `slack:${channel}`);
    url.searchParams.set("purpose", "slack-post");
    const response = await signedControlPlaneFetch(
      env,
      { method: "GET", url: url.toString(), traceId },
      { signal: AbortSignal.timeout(OUTBOUND_REQUEST_TIMEOUT_MS) }
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return messagePageSchema.parse(await response.json()).messages.length;
  };
  try {
    // Pending first: a prompt dispatched between the reads is then seen as
    // processing. Read concurrently, it could miss both.
    if ((await countOf("pending")) > 0) return "busy";
    return (await countOf("processing")) > 0 ? "busy" : "idle";
  } catch (error) {
    log.warn("control_plane.session_work", {
      trace_id: traceId,
      session_id: sessionId,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return "unknown";
  }
}
