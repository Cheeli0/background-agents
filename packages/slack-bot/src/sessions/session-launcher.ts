import { escapeMrkdwnText, postMessage } from "@open-inspect/shared/slack";
import type { CallbackContext } from "@open-inspect/shared/types/session-api";
import { isValidModel, normalizeModelId, type ValidModel } from "@open-inspect/shared/models";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import {
  checkHarnessCompatibility,
  checkModelProviderConnected,
  getHarnessLabel,
} from "@open-inspect/shared/harnesses";
import {
  getAuthoritativeModelAvailability,
  MODEL_PREFERENCES_UNAVAILABLE_MESSAGE,
  NO_CONNECTED_PROVIDER_MESSAGE,
  resolveDefaultModelFallback,
  selectableModels,
} from "../app-home/models";
import {
  notifyDroppedAttachments,
  preparePromptImageAttachments,
  type SlackImageAttachment,
} from "../attachments";
import { getUserRepoBranchPreference } from "../branch-preferences";
import {
  buildSessionCard,
  withSoloThreadHint,
  formatDisabledModelLaunchRefusal,
  formatHarnessLaunchRefusal,
  formatSessionDefaultsNotice,
  formatUnconnectedModelLaunchRefusal,
  type LaunchModelSource,
  type StartingStatus,
} from "../messages/blocks";
import { formatChannelContext, formatThreadContext } from "../messages/context";
import { branchPreferenceRepo, targetLabel, type SlackSessionTarget } from "../targets";
import { createLogger } from "../logger";
import {
  abandonLaunchPlan,
  claimLaunchPlan,
  finishLaunchPlan,
  postLaunchPlan,
  type LaunchClaim,
  type LaunchPlan,
} from "../progress/progress-message";
import type { SessionCard } from "../progress/plan";
import { armSoloThread } from "../solo-threads";
import type { Env } from "../types";
import type { SlackActorIdentity } from "../user-identity";
import {
  getAuthoritativeUserPreferences,
  resolveUserPreferences,
  type ResolvedUserPreferences,
} from "../user-preferences";
import { isDirectMessageChannel } from "../dm-utils";
import { checkPublicationAccess, createSession } from "./control-plane-client";
import { getAuthoritativeSlackSettings, type SlackSettings } from "../slack-settings";
import { deliverPrompt } from "./prompt-delivery";
import { buildThreadSession, storeThreadSession } from "./thread-session-store";
import {
  normalizeModelSelection,
  sameModelSelection,
  type SessionLaunchPlan,
} from "../inline-flags";

const log = createLogger("session-launcher");

export interface SlackLaunchSettings {
  enabledModels: ValidModel[];
  /** Undefined when connection status is unknown; admission then decides. */
  providerConnections?: ProviderConnection[];
  slackConfig: SlackSettings;
  userPreferences: ResolvedUserPreferences;
  modelSource: Exclude<LaunchModelSource, "request">;
}

export async function loadAuthoritativeSlackLaunchSettings(
  env: Env,
  userId: string,
  traceId?: string
): Promise<SlackLaunchSettings | null> {
  try {
    const [availability, slackConfig, prefs] = await Promise.all([
      getAuthoritativeModelAvailability(env, traceId),
      getAuthoritativeSlackSettings(env, traceId),
      getAuthoritativeUserPreferences(env, userId),
    ]);
    if (!availability || !slackConfig) return null;
    const userPreferences = resolveUserPreferences(
      prefs,
      slackConfig.defaultModel ?? env.DEFAULT_MODEL,
      slackConfig.harness
    );
    const modelSource =
      userPreferences.modelOrigin === "app-home"
        ? "app-home"
        : slackConfig.defaultModel
          ? "slack-default"
          : "system-default";
    return { ...availability, slackConfig, userPreferences, modelSource };
  } catch (error) {
    log.warn("slack.launch_settings.unavailable", {
      trace_id: traceId,
      user_id: userId,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return null;
  }
}

/**
 * How long a launch spends checking and posting its plan before it sends the
 * prompt anyway. Slack and the control plane answer well within this; the
 * Worker's time after the response is limited and the prompt needs most of it.
 */
export const LAUNCH_PLAN_BUDGET_MS = 5_000;

export interface StartSessionOptions {
  target: SlackSessionTarget;
  teamId?: string | null;
  channel: string;
  threadTs: string;
  messageText: string;
  actor: SlackActorIdentity;
  /**
   * Slack ts of the triggering message. Persisted on the thread mapping so
   * follow-ups can scope interim thread context to newer messages.
   */
  messageTs?: string;
  /** The message acknowledged with a reaction, which the turn's reply takes back. */
  reactionMessageTs?: string;
  previousMessages?: string[];
  channelName?: string;
  channelDescription?: string;
  /** Images attached to the triggering Slack message, normalized at ingress. */
  images?: SlackImageAttachment[];
  /** Supported images from earlier messages in the selected causal window. */
  contextImages?: SlackImageAttachment[];
  /** True when the triggering message had no user text, only images. */
  imageOnly?: boolean;
  launchPlan?: SessionLaunchPlan;
  launchSettings?: SlackLaunchSettings;
  /**
   * Shown once the session's plan is in the thread, so Slack's stop button
   * never shows alone. The caller clears it when the launch returns null.
   */
  startingStatus: StartingStatus;
  /** Slack titles the agent session with its first line. */
  statusTitle?: string;
  traceId?: string;
}

export interface StartSessionResult {
  sessionId: string;
  /** The first prompt's message, which keys the first turn's progress message. */
  messageId: string;
  /** The plan posted before the prompt, and whether it became the first turn's progress message. */
  plan?: { ts: string; claim: LaunchClaim };
  /** The plan's card, before the thread is armed as a solo thread. */
  card: SessionCard;
}

export async function startSessionAndSendPrompt(
  env: Env,
  options: StartSessionOptions
): Promise<StartSessionResult | null> {
  const {
    target,
    teamId,
    channel,
    threadTs,
    messageText,
    actor,
    messageTs,
    reactionMessageTs,
    previousMessages,
    channelName,
    channelDescription,
    images,
    contextImages,
    imageOnly,
    launchPlan,
    launchSettings: providedLaunchSettings,
    startingStatus,
    statusTitle,
    traceId,
  } = options;
  // Download image bytes before creating the session: an image-only request
  // whose images are all lost must never create a session it will not prompt.
  const preparedImages = await preparePromptImageAttachments(
    env,
    images ?? [],
    imageOnly ? [] : (contextImages ?? []),
    traceId
  );
  if (imageOnly && preparedImages.files.length === 0) {
    await notifyDroppedAttachments(
      env,
      channel,
      threadTs,
      { references: [], dropped: preparedImages.dropped },
      { traceId, nothingSent: true }
    );
    return null;
  }
  const launchSettings =
    providedLaunchSettings ??
    (await loadAuthoritativeSlackLaunchSettings(env, actor.userId, traceId));
  if (!launchSettings) {
    await postMessage(env.SLACK_BOT_TOKEN, channel, MODEL_PREFERENCES_UNAVAILABLE_MESSAGE, {
      thread_ts: threadTs,
    });
    return null;
  }
  const {
    enabledModels,
    providerConnections,
    slackConfig,
    userPreferences: userPrefs,
    modelSource,
  } = launchSettings;
  // The harness is the user's App Home choice, else the workspace setting. A
  // model it cannot run is refused, never moved to another harness, so a
  // session always runs where the user expects.
  const { harness } = userPrefs;
  // Provenance, not value, decides refusal versus fallback. A plan stored before
  // `modelRequested` existed may have come from `!model`, even one naming the
  // defaults' model, so it is treated as requested and never substituted.
  const modelRequested = launchPlan ? (launchPlan.modelRequested ?? true) : false;
  const source = launchPlan ? "request" : modelSource;
  // Deferred plans may outlive a model's enablement, and preferences may name a
  // retired model. Refuse the selected model rather than substituting one the
  // user never chose.
  const selected = launchPlan?.sessionDefaults ?? userPrefs;
  const selectedModel = normalizeModelId(selected.model);
  if (!isValidModel(selectedModel) || !enabledModels.includes(selectedModel)) {
    const model = selectedModel;
    log.info("slack.session.disabled_model_refused", { trace_id: traceId, model, source });
    await postMessage(
      env.SLACK_BOT_TOKEN,
      channel,
      formatDisabledModelLaunchRefusal(model, source),
      { thread_ts: threadTs }
    );
    return null;
  }
  let sessionDefaults = normalizeModelSelection(selected);
  const notConnected = providerConnections
    ? checkModelProviderConnected(harness, sessionDefaults.model, providerConnections)
    : null;
  if (notConnected && providerConnections) {
    const { model } = sessionDefaults;
    if (modelRequested || userPrefs.modelOrigin === "app-home") {
      // A model the user chose is refused, never swapped for one they did not choose.
      log.info("slack.session.unconnected_model_refused", {
        trace_id: traceId,
        model,
        source,
        provider: notConnected.provider,
      });
      await postMessage(
        env.SLACK_BOT_TOKEN,
        channel,
        formatUnconnectedModelLaunchRefusal(
          notConnected.message,
          modelRequested ? "request" : "app-home"
        ),
        { thread_ts: threadTs }
      );
      return null;
    }
    // A workspace or system default whose provider is not connected falls back
    // to a connected, enabled model the harness can run.
    const fallback = resolveDefaultModelFallback(
      env,
      model,
      { enabledModels, providerConnections },
      harness
    );
    if (!fallback) {
      log.info("slack.session.no_selectable_model", { trace_id: traceId, model, harness });
      const message =
        selectableModels({ enabledModels, providerConnections }, harness).length === 0
          ? NO_CONNECTED_PROVIDER_MESSAGE
          : `No enabled model from a connected provider can run on ${getHarnessLabel(harness)}. Change your agent harness in the Slack app's Home tab, or ask an admin to connect a provider under Settings › Model Providers.`;
      await postMessage(env.SLACK_BOT_TOKEN, channel, message, { thread_ts: threadTs });
      return null;
    }
    log.info("slack.session.default_model_fallback", {
      trace_id: traceId,
      model,
      fallback_model: fallback,
      source,
    });
    // Keeps a requested or preferred effort only when the fallback model supports it.
    sessionDefaults = normalizeModelSelection({
      model: fallback,
      reasoningEffort: sessionDefaults.reasoningEffort,
    });
  }
  const { model, reasoningEffort } = sessionDefaults;
  const differsFromUserDefaults =
    !isValidModel(userPrefs.model) ||
    !sameModelSelection(sessionDefaults, normalizeModelSelection(userPrefs));
  const incompatibility = checkHarnessCompatibility(harness, model);
  if (incompatibility) {
    log.info("slack.session.harness_model_refused", { trace_id: traceId, harness, model });
    await postMessage(
      env.SLACK_BOT_TOKEN,
      channel,
      formatHarnessLaunchRefusal(incompatibility.message, harness),
      { thread_ts: threadTs }
    );
    return null;
  }
  const preferenceRepo = branchPreferenceRepo(target);
  let branch: string | undefined;
  if (preferenceRepo) {
    const repoBranch = await getUserRepoBranchPreference(env, actor.userId, preferenceRepo.id);
    branch = repoBranch ?? userPrefs.branch;
  }

  const session = await createSession(env, {
    target,
    teamId,
    harness,
    model,
    reasoningEffort,
    branch,
    traceId,
    slackUserId: actor.userId,
    actorDisplayName: actor.displayName,
    actorEmail: actor.email,
    directMessage: isDirectMessageChannel(channel),
  });
  if (!session || "error" in session) {
    const failure = session?.error;
    let message = "Sorry, I couldn't create a session. Please try again.";
    if (
      failure?.status === 403 &&
      (failure.code === "not_member" ||
        (failure.code === "session_action_denied" && failure.reasonCode === "not_member"))
    ) {
      message = "you are not a member of this channel's team";
    } else if (failure?.status === 403 && failure.code === "github_provider_required") {
      message = env.WEB_APP_URL
        ? `A linked GitHub account is required to start sessions from Slack. Sign in with GitHub at ${env.WEB_APP_URL} to link your account, then try again.`
        : "A linked GitHub account is required to start sessions from Slack. Sign in with GitHub on the web to link your account, then try again.";
    } else if (
      failure?.status === 409 &&
      failure.code === "target_team_missing_grant" &&
      failure.repository
    ) {
      message = `This channel's team does not have access to repository ${escapeMrkdwnText(failure.repository)}.`;
    } else if (
      (failure?.code === "provider_not_connected" ||
        failure?.code === "provider_selection_unavailable") &&
      failure.message
    ) {
      // The control plane names the provider or connection and where to fix it.
      message = escapeMrkdwnText(failure.message);
    }
    await postMessage(env.SLACK_BOT_TOKEN, channel, message, { thread_ts: threadTs });
    return null;
  }

  // The plan goes up before the prompt, and the status after it: the turn can
  // neither end before its status is written nor make a tool call before its
  // plan exists. A session the channel is not confirmed to see gets no plan;
  // its tool-call updates are checked the same way.
  const card = buildSessionCard({
    sessionId: session.sessionId,
    webAppUrl: env.WEB_APP_URL,
    sessionDefaultsNotice: formatSessionDefaultsNotice({
      sessionDefaults,
      differsFromUserDefaults,
    }),
  });
  const launchThread = { channel, threadTs, traceId };
  // The plan is best effort and the prompt waits on it, so both share one
  // short budget: a plan that may have landed late is held off like any
  // other unknown post.
  const budget = AbortSignal.timeout(LAUNCH_PLAN_BUDGET_MS);
  const access = await Promise.race([
    checkPublicationAccess(env, session.sessionId, channel, traceId),
    new Promise<"unavailable">((resolve) =>
      budget.addEventListener("abort", () => resolve("unavailable"), { once: true })
    ),
  ]);
  const plan: LaunchPlan =
    access === "allowed" && !budget.aborted
      ? await postLaunchPlan(env, launchThread, card, budget)
      : { kind: "refused" };
  startingStatus.show(threadTs, statusTitle);
  await startingStatus.written();

  const callbackContext: CallbackContext = {
    source: "slack",
    channel,
    threadTs,
    repoFullName: targetLabel(target),
    model,
    reasoningEffort,
    ...(reactionMessageTs ? { reactionMessageTs } : {}),
  };
  const channelContext = channelName ? formatChannelContext(channelName, channelDescription) : "";
  const threadContext = previousMessages ? formatThreadContext(previousMessages) : "";
  let content = channelContext + threadContext + messageText;
  if (slackConfig.sessionInstructions) {
    content += `\n\n## Additional Instructions\n\n${slackConfig.sessionInstructions}`;
  }
  const delivery = await deliverPrompt(env, {
    sessionId: session.sessionId,
    content,
    authorId: `slack:${actor.userId}`,
    attachments: preparedImages,
    imageOnly: Boolean(imageOnly),
    callbackContext,
    channel,
    threadTs,
    traceId,
  });
  if (!delivery.ok) {
    // Runs alongside the failure notice, so a slow delete cannot hold it up.
    const abandoned = abandonLaunchPlan(env, launchThread, plan);
    // "no_images_delivered" already told the user nothing ran; the other
    // failures deserve an explicit retry hint against the created session.
    if (delivery.reason === "provider_not_connected") {
      // The control plane names the provider and where to connect it.
      await postMessage(env.SLACK_BOT_TOKEN, channel, escapeMrkdwnText(delivery.message), {
        thread_ts: threadTs,
      });
    } else if (delivery.reason !== "no_images_delivered") {
      await postMessage(
        env.SLACK_BOT_TOKEN,
        channel,
        "Session created but failed to send prompt. Please try again.",
        { thread_ts: threadTs }
      );
    }
    await abandoned;
    return null;
  }
  // First, before anything slow: the first tool call can arrive any time now.
  const claim = await claimLaunchPlan(
    env,
    {
      sessionId: session.sessionId,
      messageId: delivery.data.messageId,
      channel,
      threadTs,
      traceId,
    },
    plan,
    card
  );
  await storeThreadSession(
    env,
    channel,
    threadTs,
    buildThreadSession(session.sessionId, target, model, reasoningEffort, messageTs, teamId)
  );
  return {
    sessionId: session.sessionId,
    messageId: delivery.data.messageId,
    ...(plan.kind === "posted" ? { plan: { ts: plan.ts, claim } } : {}),
    card,
  };
}

/**
 * Finish a launch once it has committed: arm the thread as a solo thread for
 * the person who launched the session, and finish the session's plan, with
 * the solo hint exactly when the thread was armed.
 */
export async function announceLaunchedSession(
  env: Env,
  launch: {
    channel: string;
    threadTs: string;
    ownerUserId: string;
    session: StartSessionResult;
  },
  traceId?: string
): Promise<void> {
  const { channel, threadTs, ownerUserId, session } = launch;
  const armed = await armSoloThread(env, { channel, threadTs, ownerUserId }, traceId);
  if (!session.plan) return;
  await finishLaunchPlan(
    env,
    { sessionId: session.sessionId, messageId: session.messageId, channel, threadTs, traceId },
    session.plan.ts,
    session.plan.claim,
    armed ? withSoloThreadHint(session.card) : session.card,
    armed
  );
}
