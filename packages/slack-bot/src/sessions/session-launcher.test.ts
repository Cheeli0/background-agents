import { TEST_MODELS } from "@open-inspect/shared/models";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessId } from "@open-inspect/shared/harnesses";
import { postMessage } from "@open-inspect/shared/slack";
import type * as SlackModule from "@open-inspect/shared/slack";
import type { Env } from "../types";
import type { SlackSessionTarget } from "../targets";
import type { SlackActorIdentity } from "../user-identity";
import { getUserRepoBranchPreference } from "../branch-preferences";
import type * as BranchPreferencesModule from "../branch-preferences";
import { checkPublicationAccess, createSession } from "./control-plane-client";
import { deliverPrompt } from "./prompt-delivery";
import { buildThreadSession, storeThreadSession } from "./thread-session-store";
import type * as ThreadSessionStoreModule from "./thread-session-store";
import {
  announceLaunchedSession,
  LAUNCH_PLAN_BUDGET_MS,
  startSessionAndSendPrompt,
  type SlackLaunchSettings,
} from "./session-launcher";
import type { StartingStatus } from "../messages/blocks";
import {
  abandonLaunchPlan,
  claimLaunchPlan,
  finishLaunchPlan,
  postLaunchPlan,
} from "../progress/progress-message";
import { armSoloThread } from "../solo-threads";

vi.mock("@open-inspect/shared/slack", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackModule>()),
  postMessage: vi.fn(),
}));

vi.mock("../attachments", () => ({
  preparePromptImageAttachments: vi.fn(async () => ({ files: [], dropped: [] })),
  notifyDroppedAttachments: vi.fn(),
}));

vi.mock("../branch-preferences", async (importOriginal) => ({
  ...(await importOriginal<typeof BranchPreferencesModule>()),
  getUserRepoBranchPreference: vi.fn(),
}));
vi.mock("./control-plane-client", () => ({
  createSession: vi.fn(),
  checkPublicationAccess: vi.fn(),
}));
vi.mock("../progress/progress-message", () => ({
  postLaunchPlan: vi.fn(),
  claimLaunchPlan: vi.fn(),
  finishLaunchPlan: vi.fn(),
  abandonLaunchPlan: vi.fn(),
}));
vi.mock("../solo-threads", () => ({ armSoloThread: vi.fn() }));
vi.mock("./prompt-delivery", () => ({ deliverPrompt: vi.fn() }));
vi.mock("./thread-session-store", async (importOriginal) => {
  const actual = await importOriginal<typeof ThreadSessionStoreModule>();
  return {
    ...actual,
    buildThreadSession: vi.fn(actual.buildThreadSession),
    storeThreadSession: vi.fn(),
  };
});

function makeEnv(): Env {
  return { SLACK_BOT_TOKEN: "xoxb-test", LOG_LEVEL: "error" } as Env;
}

const repositoryTarget: SlackSessionTarget = {
  kind: "repository",
  repo: {
    id: "acme/app",
    owner: "acme",
    name: "app",
    fullName: "acme/app",
    displayName: "acme/app",
    description: "Application repository",
    defaultBranch: "main",
    private: true,
  },
};
const noRepositoryTarget: SlackSessionTarget = { kind: "none" };
const actor: SlackActorIdentity = {
  userId: "U123",
  senderLabel: "Display Name (U123)",
  displayName: "Display Name",
  email: "user@example.com",
};
const launchSettings: SlackLaunchSettings = {
  modelSource: "app-home",
  enabledModels: [TEST_MODELS.reasoning],
  slackConfig: { harness: "opencode" },
  userPreferences: {
    model: TEST_MODELS.reasoning,
    modelOrigin: "app-home",
    reasoningEffort: "high",
    branch: "user-default-branch",
    harness: "opencode",
  },
};
const startingStatus: StartingStatus = {
  show: vi.fn(),
  clear: vi.fn(),
  written: vi.fn(async () => undefined),
};
const options = {
  target: repositoryTarget,
  channel: "C123",
  threadTs: "111.222",
  messageText: "Fix it",
  actor,
  launchSettings,
  startingStatus,
};

beforeEach(() => {
  vi.mocked(postLaunchPlan).mockResolvedValue({ kind: "posted", ts: "111.444" });
  vi.mocked(checkPublicationAccess).mockResolvedValue("allowed");
  vi.mocked(armSoloThread).mockResolvedValue(false);
});

describe("startSessionAndSendPrompt team boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUserRepoBranchPreference).mockResolvedValue("repo-override-branch");
    vi.mocked(createSession).mockResolvedValue({ sessionId: "session-1", status: "created" });
    vi.mocked(deliverPrompt).mockResolvedValue({ ok: true, data: { messageId: "message-1" } });
    vi.mocked(postMessage).mockResolvedValue({ ok: true, channel: "C123", ts: "111.333" });
  });

  it.each([
    ["D0123ABC", true],
    ["C123", false],
    ["G123", false],
  ])("creates a session from conversation %s as a direct message: %s", async (channel, direct) => {
    await startSessionAndSendPrompt(makeEnv(), { ...options, channel });
    expect(createSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ directMessage: direct })
    );
  });

  it.each([
    [
      { status: 403, code: "session_action_denied", reasonCode: "not_member" },
      "you are not a member of this channel's team",
    ],
    [{ status: 403, code: "not_member" }, "you are not a member of this channel's team"],
    [
      { status: 403, code: "github_provider_required" },
      "A linked GitHub account is required to start sessions from Slack. Sign in with GitHub on the web to link your account, then try again.",
    ],
    [
      { status: 409, code: "target_team_missing_grant", repository: "acme/private" },
      "This channel's team does not have access to repository acme/private.",
    ],
  ] as const)("does not prompt or store on create refusal: %s", async (error, message) => {
    vi.mocked(createSession).mockResolvedValue({ error });
    const env = makeEnv();

    expect(await startSessionAndSendPrompt(env, { ...options, teamId: "team-a" })).toBeNull();
    expect(postMessage).toHaveBeenCalledWith("xoxb-test", "C123", message, {
      thread_ts: "111.222",
    });
    expect(deliverPrompt).not.toHaveBeenCalled();
    expect(buildThreadSession).not.toHaveBeenCalled();
    expect(storeThreadSession).not.toHaveBeenCalled();
  });

  it("includes WEB_APP_URL in the github_provider_required refusal when configured", async () => {
    vi.mocked(createSession).mockResolvedValue({
      error: { status: 403, code: "github_provider_required" },
    });
    const env = { ...makeEnv(), WEB_APP_URL: "https://app.example.com" } as Env;

    expect(await startSessionAndSendPrompt(env, options)).toBeNull();
    expect(postMessage).toHaveBeenCalledWith(
      "xoxb-test",
      "C123",
      "A linked GitHub account is required to start sessions from Slack. Sign in with GitHub at https://app.example.com to link your account, then try again.",
      { thread_ts: "111.222" }
    );
    expect(deliverPrompt).not.toHaveBeenCalled();
    expect(buildThreadSession).not.toHaveBeenCalled();
    expect(storeThreadSession).not.toHaveBeenCalled();
  });

  it.each([
    {
      target: repositoryTarget,
      teamId: "team-a",
      branch: "repo-override-branch",
      repoId: "acme/app",
      repoFullName: "acme/app",
    },
    {
      target: noRepositoryTarget,
      teamId: null,
      branch: undefined,
      repoId: "__no_repository__",
      repoFullName: "No repository",
    },
  ])(
    "preserves $target.kind scope $teamId through creation and thread storage",
    async ({ target, teamId, branch, repoId, repoFullName }) => {
      const env = makeEnv();

      expect(await startSessionAndSendPrompt(env, { ...options, target, teamId })).toEqual(
        expect.objectContaining({ sessionId: "session-1" })
      );
      expect(createSession).toHaveBeenCalledWith(
        env,
        expect.objectContaining({ target, teamId, branch })
      );
      if (target.kind === "none") expect(getUserRepoBranchPreference).not.toHaveBeenCalled();
      expect(deliverPrompt).toHaveBeenCalledWith(
        env,
        expect.objectContaining({
          sessionId: "session-1",
          authorId: "slack:U123",
          channel: "C123",
          threadTs: "111.222",
          callbackContext: expect.objectContaining({ repoFullName }),
        })
      );
      expect(buildThreadSession).toHaveBeenCalledWith(
        "session-1",
        target,
        TEST_MODELS.reasoning,
        "high",
        undefined,
        teamId
      );
      expect(storeThreadSession).toHaveBeenCalledWith(
        env,
        "C123",
        "111.222",
        expect.objectContaining({ sessionId: "session-1", teamId, repoId, repoFullName })
      );
    }
  );
});

describe("startSessionAndSendPrompt harness", () => {
  const anthropicModel = "anthropic/claude-haiku-4-5";
  const openAIModel = "openai/gpt-6.2-sol";

  function settings(harness: HarnessId, preferredModel: string): SlackLaunchSettings {
    return {
      modelSource: "app-home",
      enabledModels: [anthropicModel, openAIModel],
      slackConfig: { harness: "opencode" },
      userPreferences: {
        model: preferredModel,
        modelOrigin: "app-home",
        reasoningEffort: undefined,
        branch: undefined,
        harness,
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUserRepoBranchPreference).mockResolvedValue(undefined);
    vi.mocked(createSession).mockResolvedValue({ sessionId: "session-1", status: "created" });
    vi.mocked(deliverPrompt).mockResolvedValue({ ok: true, data: { messageId: "message-1" } });
  });

  it.each([
    ["OpenCode with an Anthropic model", "opencode", anthropicModel],
    ["OpenCode with an OpenAI model", "opencode", openAIModel],
    ["Claude Agent with an Anthropic model", "claude", anthropicModel],
  ] as const)("creates %s on the user's harness", async (_case, harness, model) => {
    const env = makeEnv();

    expect(
      await startSessionAndSendPrompt(env, { ...options, launchSettings: settings(harness, model) })
    ).toEqual(expect.objectContaining({ sessionId: "session-1" }));
    expect(createSession).toHaveBeenCalledWith(env, expect.objectContaining({ harness, model }));
  });

  it("refuses a model the user's harness cannot run without creating a session", async () => {
    const env = makeEnv();

    expect(
      await startSessionAndSendPrompt(env, {
        ...options,
        launchSettings: settings("claude", openAIModel),
      })
    ).toBeNull();
    expect(createSession).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith(
      env.SLACK_BOT_TOKEN,
      "C123",
      'Model "openai/gpt-6.2-sol" cannot run on the Claude Agent harness. Start your request with `!model` and a model Claude Agent can run, or change your model or agent harness in the Slack app\'s Home tab.',
      { thread_ts: "111.222" }
    );
  });

  it("refuses a disabled planned model before checking harness compatibility", async () => {
    const env = makeEnv();

    expect(
      await startSessionAndSendPrompt(env, {
        ...options,
        launchSettings: {
          ...settings("claude", "anthropic/claude-sonnet-5-5"),
          enabledModels: [openAIModel, anthropicModel],
        },
        launchPlan: { sessionDefaults: { model: "anthropic/claude-sonnet-5-5" } },
      })
    ).toBeNull();
    expect(createSession).not.toHaveBeenCalled();
    expect(deliverPrompt).not.toHaveBeenCalled();
    expect(storeThreadSession).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith(
      env.SLACK_BOT_TOKEN,
      "C123",
      'Your requested model "Claude Sonnet 5.5" is no longer enabled. Start a new request with `!model` and an enabled model.',
      { thread_ts: "111.222" }
    );
  });

  it.each(["high", "xhigh"] as const)(
    "does not replace a disabled planned model with %s reasoning",
    async (reasoningEffort) => {
      const env = makeEnv();

      expect(
        await startSessionAndSendPrompt(env, {
          ...options,
          launchSettings: {
            ...settings("opencode", anthropicModel),
            enabledModels: [anthropicModel],
          },
          launchPlan: { sessionDefaults: { model: "openai/gpt-6.2-sol", reasoningEffort } },
        })
      ).toBeNull();

      expect(createSession).not.toHaveBeenCalled();
      expect(deliverPrompt).not.toHaveBeenCalled();
      expect(storeThreadSession).not.toHaveBeenCalled();
    }
  );

  it("allows an enabled planned model to override disabled user defaults", async () => {
    const env = makeEnv();

    await startSessionAndSendPrompt(env, {
      ...options,
      launchSettings: { ...settings("opencode", openAIModel), enabledModels: [anthropicModel] },
      launchPlan: { sessionDefaults: { model: anthropicModel, reasoningEffort: "high" } },
    });

    expect(createSession).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        model: anthropicModel,
        reasoningEffort: "high",
      })
    );
  });
});

describe("startSessionAndSendPrompt provider connection", () => {
  const anthropicModel = "anthropic/claude-haiku-4-5";

  function settings(
    modelSource: SlackLaunchSettings["modelSource"],
    model: string,
    overrides: Partial<SlackLaunchSettings> = {}
  ): SlackLaunchSettings {
    return {
      modelSource,
      enabledModels: [anthropicModel, TEST_MODELS.reasoning, TEST_MODELS.default],
      providerConnections: [{ id: "noop", apiKey: true, subscription: false }],
      slackConfig: { harness: "opencode" },
      userPreferences: {
        model,
        modelOrigin: modelSource === "app-home" ? "app-home" : "default",
        reasoningEffort: undefined,
        branch: undefined,
        harness: "opencode",
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUserRepoBranchPreference).mockResolvedValue(undefined);
    vi.mocked(createSession).mockResolvedValue({ sessionId: "session-1", status: "created" });
    vi.mocked(deliverPrompt).mockResolvedValue({ ok: true, data: { messageId: "message-1" } });
    vi.mocked(postMessage).mockResolvedValue({ ok: true, channel: "C123", ts: "111.333" });
  });

  it.each([
    ["OpenCode", "opencode", TEST_MODELS.reasoning],
    ["Claude Agent", "claude", "anthropic/claude-haiku-4-5"],
  ] as const)(
    "with only a Claude subscription, %s launches the Anthropic default as %s",
    async (_label, harness, expected) => {
      const env = { ...makeEnv(), DEFAULT_MODEL: anthropicModel } as Env;
      const base = settings("slack-default", anthropicModel, {
        providerConnections: [
          { id: "noop", apiKey: true, subscription: false },
          { id: "anthropic", apiKey: false, subscription: true },
        ],
      });

      await startSessionAndSendPrompt(env, {
        ...options,
        launchSettings: { ...base, userPreferences: { ...base.userPreferences, harness } },
      });

      expect(vi.mocked(createSession).mock.calls[0][1]).toMatchObject({
        harness,
        model: expected,
      });
    }
  );

  it.each(["slack-default", "system-default"] as const)(
    "falls back from a %s model whose provider is not connected",
    async (modelSource) => {
      const env = { ...makeEnv(), DEFAULT_MODEL: anthropicModel } as Env;

      await startSessionAndSendPrompt(env, {
        ...options,
        launchSettings: settings(modelSource, anthropicModel),
      });

      expect(createSession).toHaveBeenCalledWith(
        env,
        expect.objectContaining({ model: TEST_MODELS.reasoning })
      );
      // The plan's card names the model the session runs instead.
      expect(vi.mocked(postLaunchPlan).mock.calls[0][2].notices).toEqual([
        expect.stringMatching(/^Session defaults: /),
      ]);
    }
  );

  it("prefers the deployment default when falling back", async () => {
    const env = { ...makeEnv(), DEFAULT_MODEL: TEST_MODELS.default } as Env;

    await startSessionAndSendPrompt(env, {
      ...options,
      launchSettings: settings("slack-default", anthropicModel),
    });

    expect(createSession).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ model: TEST_MODELS.default })
    );
  });

  it.each([
    [
      "app-home",
      undefined,
      "Choose another model in the Slack app's Home tab, or start your request with `!model` and a model from a connected provider.",
    ],
    [
      "slack-default",
      { sessionDefaults: { model: anthropicModel }, modelRequested: true },
      "Start a new request with `!model` and a model from a connected provider.",
    ],
  ] as const)(
    "refuses a %s choice whose provider is not connected instead of swapping it",
    async (modelSource, launchPlan, guidance) => {
      const env = makeEnv();

      expect(
        await startSessionAndSendPrompt(env, {
          ...options,
          launchSettings: settings(modelSource, anthropicModel),
          launchPlan,
        })
      ).toBeNull();

      expect(createSession).not.toHaveBeenCalled();
      expect(postMessage).toHaveBeenCalledWith(
        env.SLACK_BOT_TOKEN,
        "C123",
        expect.stringContaining("needs Anthropic, which is not connected"),
        { thread_ts: "111.222" }
      );
      expect(vi.mocked(postMessage).mock.calls[0][2]).toContain(guidance);
    }
  );

  it.each([
    [TEST_MODELS.reasoning, "high", "high"],
    [TEST_MODELS.default, "high", undefined],
  ] as const)(
    "falls back for a `!reasoning` request on an unconnected default (%s)",
    async (fallback, requested, expected) => {
      const env = { ...makeEnv(), DEFAULT_MODEL: fallback } as Env;

      expect(
        await startSessionAndSendPrompt(env, {
          ...options,
          launchSettings: settings("slack-default", anthropicModel),
          launchPlan: {
            sessionDefaults: { model: anthropicModel, reasoningEffort: requested },
            modelRequested: false,
          },
        })
      ).toEqual(expect.objectContaining({ sessionId: "session-1" }));

      // The effort is checked again against the fallback model.
      const created = vi.mocked(createSession).mock.calls[0][1];
      expect(created.model).toBe(fallback);
      expect(created.reasoningEffort).toBe(expected);
    }
  );

  it.each([
    ["differs from", TEST_MODELS.default],
    ["equals", anthropicModel],
  ] as const)(
    "refuses a legacy plan whose model %s the user's defaults",
    async (_relation, userModel) => {
      const env = makeEnv();

      // A plan without `modelRequested` may have come from `!model`, so its
      // model is never swapped for a fallback, whatever the current defaults.
      expect(
        await startSessionAndSendPrompt(env, {
          ...options,
          launchSettings: settings("slack-default", userModel),
          launchPlan: { sessionDefaults: { model: anthropicModel } },
        })
      ).toBeNull();
      expect(createSession).not.toHaveBeenCalled();
      expect(vi.mocked(postMessage).mock.calls[0][2]).toContain(
        "needs Anthropic, which is not connected"
      );
    }
  );

  it("tells the user an admin must connect a provider when nothing is selectable", async () => {
    const env = makeEnv();

    expect(
      await startSessionAndSendPrompt(env, {
        ...options,
        launchSettings: settings("system-default", anthropicModel, { providerConnections: [] }),
      })
    ).toBeNull();

    expect(createSession).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith(
      env.SLACK_BOT_TOKEN,
      "C123",
      expect.stringContaining(
        "Ask an admin to connect a provider under Settings › Model Providers"
      ),
      { thread_ts: "111.222" }
    );
  });

  it("names the harness when connected models exist but none can run on it", async () => {
    const env = makeEnv();
    const launch = settings("system-default", anthropicModel, {
      enabledModels: [anthropicModel, TEST_MODELS.default],
    });

    expect(
      await startSessionAndSendPrompt(env, {
        ...options,
        launchSettings: {
          ...launch,
          userPreferences: { ...launch.userPreferences, harness: "codex" },
        },
      })
    ).toBeNull();

    expect(createSession).not.toHaveBeenCalled();
    expect(vi.mocked(postMessage).mock.calls[0][2]).toContain(
      "No enabled model from a connected provider can run on"
    );
  });

  it("keeps the model when connection status is unknown", async () => {
    const env = makeEnv();

    await startSessionAndSendPrompt(env, {
      ...options,
      launchSettings: settings("slack-default", anthropicModel, { providerConnections: undefined }),
    });

    expect(createSession).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ model: anthropicModel })
    );
  });

  it.each(["provider_not_connected", "provider_selection_unavailable"])(
    "relays the control plane's %s message",
    async (code) => {
      const message = "The pinned <connection> was removed. Choose another connection.";
      vi.mocked(createSession).mockResolvedValue({ error: { status: 400, code, message } });
      const env = makeEnv();

      expect(await startSessionAndSendPrompt(env, options)).toBeNull();

      expect(postMessage).toHaveBeenCalledWith(
        env.SLACK_BOT_TOKEN,
        "C123",
        "The pinned &lt;connection&gt; was removed. Choose another connection.",
        { thread_ts: "111.222" }
      );
      expect(deliverPrompt).not.toHaveBeenCalled();
    }
  );
});

describe("startSessionAndSendPrompt plan and status", () => {
  const env = { ...makeEnv(), WEB_APP_URL: "https://app.example" } as Env;
  const card = { sessionUrl: "https://app.example/session/session-1", notices: [] };
  const turn = {
    sessionId: "session-1",
    messageId: "message-1",
    channel: "C123",
    threadTs: "111.222",
    traceId: undefined,
  };
  const plan = { kind: "posted", ts: "111.444" } as const;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(postLaunchPlan).mockResolvedValue(plan);
    vi.mocked(claimLaunchPlan).mockResolvedValue("claimed");
    vi.mocked(checkPublicationAccess).mockResolvedValue("allowed");
    vi.mocked(armSoloThread).mockResolvedValue(false);
    vi.mocked(createSession).mockResolvedValue({ sessionId: "session-1", status: "created" });
    vi.mocked(deliverPrompt).mockResolvedValue({ ok: true, data: { messageId: "message-1" } });
    vi.mocked(postMessage).mockResolvedValue({ ok: true, channel: "C123", ts: "111.333" });
  });

  it("posts the plan, shows the status, sends the prompt, then claims the turn", async () => {
    const order: string[] = [];
    vi.mocked(postLaunchPlan).mockImplementation(async () => {
      order.push("plan");
      return plan;
    });
    vi.mocked(startingStatus.show).mockImplementation(() => order.push("status"));
    vi.mocked(startingStatus.written).mockImplementation(async () => {
      order.push("written");
    });
    vi.mocked(deliverPrompt).mockImplementation(async () => {
      order.push("prompt");
      return { ok: true, data: { messageId: "message-1" } };
    });
    vi.mocked(claimLaunchPlan).mockImplementation(async () => {
      order.push("claim");
      return "claimed";
    });
    vi.mocked(storeThreadSession).mockImplementation(async () => {
      order.push("store");
    });

    const result = await startSessionAndSendPrompt(env, { ...options, statusTitle: "Fix it" });

    expect(order).toEqual(["plan", "status", "written", "prompt", "claim", "store"]);
    expect(postLaunchPlan).toHaveBeenCalledWith(
      env,
      { channel: "C123", threadTs: "111.222", traceId: undefined },
      card,
      expect.any(AbortSignal)
    );
    expect(startingStatus.show).toHaveBeenCalledWith("111.222", "Fix it");
    expect(claimLaunchPlan).toHaveBeenCalledWith(env, turn, plan, card);
    expect(result).toEqual({
      sessionId: "session-1",
      messageId: "message-1",
      plan: { ts: "111.444", claim: "claimed" },
      card,
    });
    // Arming waits for the caller to announce the session.
    expect(armSoloThread).not.toHaveBeenCalled();
    expect(finishLaunchPlan).not.toHaveBeenCalled();
    expect(abandonLaunchPlan).not.toHaveBeenCalled();
  });

  it.each(["denied", "unavailable"] as const)(
    "posts no plan when the channel's access is %s",
    async (access) => {
      vi.mocked(checkPublicationAccess).mockResolvedValue(access);
      vi.mocked(claimLaunchPlan).mockResolvedValue("none");

      const result = await startSessionAndSendPrompt(env, options);

      expect(postLaunchPlan).not.toHaveBeenCalled();
      expect(startingStatus.show).toHaveBeenCalled();
      expect(claimLaunchPlan).toHaveBeenCalledWith(env, turn, { kind: "refused" }, card);
      expect(result).not.toHaveProperty("plan");
    }
  );

  it("sends the prompt without a plan when the access check outlasts the budget", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    try {
      vi.mocked(checkPublicationAccess).mockReturnValue(new Promise(() => {}));
      const launched = startSessionAndSendPrompt(env, options);
      await vi.waitFor(() => expect(checkPublicationAccess).toHaveBeenCalled());
      controller.abort(new DOMException("budget", "TimeoutError"));

      expect(await launched).not.toBeNull();
      expect(timeout).toHaveBeenCalledWith(LAUNCH_PLAN_BUDGET_MS);
      expect(postLaunchPlan).not.toHaveBeenCalled();
      expect(deliverPrompt).toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  it("posts the plan within the budget it shares with the access check", async () => {
    await startSessionAndSendPrompt(env, options);
    expect(postLaunchPlan).toHaveBeenCalledWith(
      env,
      expect.anything(),
      card,
      expect.any(AbortSignal)
    );
  });

  it("deletes the plan when the prompt is not accepted", async () => {
    vi.mocked(deliverPrompt).mockResolvedValue({ ok: false, reason: "transient" });

    expect(await startSessionAndSendPrompt(env, options)).toBeNull();

    expect(abandonLaunchPlan).toHaveBeenCalledWith(
      env,
      { channel: "C123", threadTs: "111.222", traceId: undefined },
      plan
    );
    expect(claimLaunchPlan).not.toHaveBeenCalled();
    expect(storeThreadSession).not.toHaveBeenCalled();
  });

  it("posts no plan and shows no status when the launch is refused before creation", async () => {
    vi.mocked(createSession).mockResolvedValue({ error: { status: 403, code: "not_member" } });

    expect(await startSessionAndSendPrompt(env, options)).toBeNull();

    expect(postLaunchPlan).not.toHaveBeenCalled();
    expect(startingStatus.show).not.toHaveBeenCalled();
  });

  it.each([
    [true, "claimed", true],
    [false, "claimed", false],
    [true, "lost", true],
  ] as const)(
    "finishes the plan with the solo hint only when armed (armed %s, claim %s)",
    async (armed, claim, hinted) => {
      vi.mocked(armSoloThread).mockResolvedValue(armed);
      const session = {
        sessionId: "session-1",
        messageId: "message-1",
        plan: { ts: "111.444", claim },
        card,
      };

      await announceLaunchedSession(
        env,
        { channel: "C123", threadTs: "111.222", ownerUserId: "U123", session },
        "trace-1"
      );

      expect(armSoloThread).toHaveBeenCalledWith(
        env,
        { channel: "C123", threadTs: "111.222", ownerUserId: "U123" },
        "trace-1"
      );
      expect(finishLaunchPlan).toHaveBeenCalledWith(
        env,
        { ...turn, traceId: "trace-1" },
        "111.444",
        claim,
        hinted
          ? {
              ...card,
              notices: [
                "You can reply without mentioning me while you are the only person in this thread.",
              ],
            }
          : card,
        hinted
      );
    }
  );

  it("arms the thread but leaves Slack alone when the launch has no plan", async () => {
    vi.mocked(armSoloThread).mockResolvedValue(true);
    const session = { sessionId: "session-1", messageId: "message-1", card };

    await announceLaunchedSession(
      env,
      { channel: "C123", threadTs: "111.222", ownerUserId: "U123", session },
      "trace-1"
    );

    expect(armSoloThread).toHaveBeenCalled();
    expect(finishLaunchPlan).not.toHaveBeenCalled();
  });
});
