import { getHarnessLabel, type HarnessId } from "@open-inspect/shared/harnesses";
import { getModelDisplayName } from "@open-inspect/shared/models";
import { escapeMrkdwnText } from "@open-inspect/shared/slack";
import { setAgentSessionStatusBestEffort } from "../activity-status";
import type { ModelSelection } from "../inline-flags";
import type { BackgroundTaskScheduler, Env } from "../types";

const WORKING_MESSAGE_TEXT = "Starting work...";

const SOLO_THREAD_HINT =
  "You can reply without mentioning me while you are the only person in this thread.";

/**
 * The `processing` status one request shows while it starts a turn. A request
 * can end before any turn runs (a refusal, a clarification, a failed launch),
 * and nothing else would then clear the status, so the request clears it.
 */
export interface StartingStatus {
  /** Show `processing`. Slack titles the session with the first line of `title` when this creates it. */
  show(threadTs: string, title?: string): void;
  /**
   * The request ended without starting a turn: take back the status it showed,
   * if any. `next` is asked first, for a request on an existing session: it
   * returns `keep` while the session's own turn is running or queued, or
   * `closed` when the thread was closed to it.
   */
  clear(next?: () => Promise<"active" | "closed" | "keep">): void;
  /**
   * Settles once every status write so far has landed. A request awaits it
   * before sending its prompt, so a slow `processing` write can't land after
   * the turn it announced has already ended and set `active`.
   */
  written(): Promise<void>;
}

export function createStartingStatus(
  scheduleBackground: BackgroundTaskScheduler,
  env: Env,
  channel: string,
  traceId?: string
): StartingStatus {
  // Each write waits for the one before it, so a clear never lands before the show it undoes.
  let last: Promise<void> | undefined;
  let shownThreadTs: string | undefined;
  const write = (threadTs: string, run: () => Promise<void>) => {
    const next = (last ?? Promise.resolve()).then(run);
    last = next;
    scheduleBackground(next);
    return threadTs;
  };
  return {
    show(threadTs, title) {
      shownThreadTs = write(threadTs, () =>
        setAgentSessionStatusBestEffort(env, channel, threadTs, "processing", {
          event: "start",
          traceId,
          title,
        })
      );
    },
    clear(next) {
      const threadTs = shownThreadTs;
      if (!threadTs) return;
      shownThreadTs = undefined;
      write(threadTs, async () => {
        const status = next ? await next() : "active";
        if (status === "keep") return;
        await setAgentSessionStatusBestEffort(env, channel, threadTs, status, {
          event: "no_turn",
          traceId,
        });
      });
    },
    written() {
      return (last ?? Promise.resolve()).catch(() => undefined);
    },
  };
}

/**
 * Describe a session's model and reasoning when they are not the user's App
 * Home defaults. Returns undefined for the common case so the acknowledgement
 * stays bare unless there is something to report.
 */
export function formatSessionDefaultsNotice(launch: {
  sessionDefaults: ModelSelection;
  differsFromUserDefaults: boolean;
}): string | undefined {
  if (!launch.differsFromUserDefaults) return undefined;
  const parts = [getModelDisplayName(launch.sessionDefaults.model)];
  const { reasoningEffort } = launch.sessionDefaults;
  if (reasoningEffort) parts.push(`${reasoningEffort} reasoning`);
  return `Session defaults: ${parts.join(" · ")}`;
}

export type LaunchModelSource = "app-home" | "slack-default" | "system-default" | "request";

export function formatDisabledModelLaunchRefusal(model: string, source: LaunchModelSource): string {
  const name = escapeMrkdwnText(getModelDisplayName(model));
  if (source === "app-home") {
    return `Your App Home model "${name}" is no longer enabled. Choose another model in the Slack app's Home tab, or start your request with \`!model\` and an enabled model.`;
  }
  if (source === "request") {
    return `Your requested model "${name}" is no longer enabled. Start a new request with \`!model\` and an enabled model.`;
  }
  const label = source === "slack-default" ? "Slack default" : "system default";
  return `The ${label} model "${name}" is no longer enabled. Ask an admin to enable it in Settings > Models or update the ${label} model. You can choose another model in the Slack app's Home tab, or start your request with \`!model\` and an enabled model.`;
}

/**
 * Reply to a request whose explicitly chosen model needs a provider that is not
 * connected; no session was created. `connectionMessage` names the provider.
 */
export function formatUnconnectedModelLaunchRefusal(
  connectionMessage: string,
  source: "app-home" | "request"
): string {
  const message = escapeMrkdwnText(connectionMessage);
  if (source === "app-home") {
    return `${message} Choose another model in the Slack app's Home tab, or start your request with \`!model\` and a model from a connected provider.`;
  }
  return `${message} Start a new request with \`!model\` and a model from a connected provider.`;
}

/** Reply to a request whose model the user's harness cannot run; no session was created. */
export function formatHarnessLaunchRefusal(
  compatibilityMessage: string,
  harness: HarnessId
): string {
  const label = getHarnessLabel(harness);
  return `${escapeMrkdwnText(compatibilityMessage)} Start your request with \`!model\` and a model ${label} can run, or change your model or agent harness in the Slack app's Home tab.`;
}

/** Reply to a follow-up whose `!model` the thread's harness cannot run. */
export function formatHarnessModelRefusal(controlPlaneMessage: string): string {
  return `${escapeMrkdwnText(controlPlaneMessage)} A thread keeps the harness its session started on. Reply without \`!model\`, or start a new thread to use that model.`;
}

/** Tell a solo thread that it has more people now, so instructions need a mention again. */
export function formatSoloThreadEndedNotice(botUserId: string): string {
  return `This thread now has multiple people. From now on, mention <@${botUserId}> to send an instruction to this session.`;
}

export interface WorkingMessage {
  /** Also the notification preview and the screen-reader fallback. */
  text: string;
  blocks: Array<Record<string, unknown>>;
}

/**
 * The whole acknowledgement, so `text` and `blocks` cannot drift apart. Slack
 * falls back to `text` wherever Block Kit is not rendered, so anything the
 * blocks say has to be said there too.
 */
export function buildWorkingMessage(
  options: {
    sessionId?: string;
    webAppUrl?: string;
    sessionDefaultsNotice?: string;
    /** The thread is armed as a solo thread, so its owner may reply without a mention. */
    soloThreadHint?: boolean;
  } = {}
): WorkingMessage {
  const contextLines = [
    options.sessionDefaultsNotice,
    options.soloThreadHint ? SOLO_THREAD_HINT : undefined,
  ].filter((line) => line !== undefined);
  const blocks: Array<Record<string, unknown>> = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: WORKING_MESSAGE_TEXT,
      },
    },
  ];
  // Context lines on the acknowledgement that is already in the thread, so a
  // non-default session or a solo thread is visible without a message of its own.
  for (const line of contextLines) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: line }] });
  }
  if (options.sessionId && options.webAppUrl) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "View Session" },
          url: `${options.webAppUrl}/session/${options.sessionId}`,
          action_id: "view_session",
        },
      ],
    });
  }
  return { text: [WORKING_MESSAGE_TEXT, ...contextLines].join("\n"), blocks };
}
