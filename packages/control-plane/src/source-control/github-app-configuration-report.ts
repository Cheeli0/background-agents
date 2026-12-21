/**
 * Turns what GitHub reports about the deployment's App into the settings-page report: which
 * features the deployment uses decides what is required, the comparison finds what is missing, and
 * installation-level and webhook problems are added with the fix for each.
 */

import {
  GITHUB_AUTOFIX_DEFAULTS,
  type GitHubBotSettings,
  type GitHubGlobalConfig,
  type ResolvedGitHubAutofixSettings,
} from "@open-inspect/shared/types/integrations";
import {
  evaluateGitHubAppRequirements,
  type GitHubAppUsage,
} from "@open-inspect/shared/github-app-requirements";
import type {
  GitHubAppConfigurationReport,
  GitHubAppProblem,
} from "@open-inspect/shared/types/github-app-configuration";
import type {
  GitHubAppIntrospectionFailure,
  GitHubAppRegistration,
  GitHubAppSnapshot,
} from "../auth/github-app-introspection";

type GitHubAppCheckFailure = GitHubAppIntrospectionFailure | { kind: "credentials_missing" };

/** What the deployment has configured that decides which GitHub grants it needs. */
export interface GitHubAppUsageSources {
  global: GitHubGlobalConfig | null;
  repoOverrides: readonly { repo: string; settings: GitHubBotSettings }[];
  /** `event_type` of each enabled GitHub-event automation, such as `workflow_run.completed`. */
  automationEventTypes: readonly string[];
  commitStatusAutomations: boolean;
}

export interface GitHubAppReportInput {
  now: Date;
  installationId: string;
  outcome:
    { ok: true; snapshot: GitHubAppSnapshot } | { ok: false; failure: GitHubAppCheckFailure };
  /** Null when the settings and automations could not be read. */
  usageSources: GitHubAppUsageSources | null;
  /** Lowercase `owner/name` of the repositories cached for the installation; null when unknown. */
  accessibleRepositories: ReadonlySet<string> | null;
}

interface AutofixScope {
  repo: string | null;
  autofix: ResolvedGitHubAutofixSettings;
}

function resolveScope(
  base: ResolvedGitHubAutofixSettings,
  repo: string | null,
  overrides: GitHubBotSettings | undefined
): AutofixScope {
  return {
    repo,
    autofix: {
      ...base,
      ...overrides?.autofix,
      allowedReviewBots: overrides?.autofix?.allowedReviewBots ?? base.allowedReviewBots,
    },
  };
}

/**
 * The Autofix settings that apply to some repository. An unrestricted scope applies globally, with
 * each override on top. A finite allowlist replaces the global scope by the listed repositories,
 * each resolved with its own override, so a global default every listed repository overrides away
 * is not counted.
 */
function autofixScopes(sources: GitHubAppUsageSources): AutofixScope[] {
  const enabledRepos = sources.global?.enabledRepos;
  const base = { ...GITHUB_AUTOFIX_DEFAULTS, ...sources.global?.defaults?.autofix };
  const overrides = new Map(
    sources.repoOverrides.map(({ repo, settings }) => [repo.toLowerCase(), { repo, settings }])
  );
  const scopes: AutofixScope[] = enabledRepos
    ? enabledRepos.map((listed) => {
        const override = overrides.get(listed.toLowerCase());
        return resolveScope(base, override?.repo ?? listed, override?.settings);
      })
    : [
        resolveScope(base, null, undefined),
        ...[...overrides.values()].map(({ repo, settings }) => resolveScope(base, repo, settings)),
      ];
  return scopes.filter(({ autofix }) => autofix.enabled);
}

export function deriveGitHubAppUsage(
  sources: GitHubAppUsageSources | null,
  webhookConfigured: boolean | null
): GitHubAppUsage {
  const scopes = sources ? autofixScopes(sources) : [];
  return {
    webhookConfigured,
    autofixReviews: scopes.some(({ autofix }) => autofix.reviewsEnabled),
    autofixPrComments: scopes.some(({ autofix }) => autofix.prCommentsEnabled),
    automationEvents: [
      ...new Set((sources?.automationEventTypes ?? []).map((type) => type.split(".")[0])),
    ],
    commitStatusAutomations: sources?.commitStatusAutomations ?? false,
  };
}

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** The App's settings page, which differs by owner type; null when the owner cannot be told. */
export function appSettingsUrl(app: GitHubAppRegistration): string | null {
  const { slug, ownerLogin, ownerType } = app;
  if (!slug || !SLUG_PATTERN.test(slug)) return null;
  if (ownerType === "User") return `https://github.com/settings/apps/${slug}`;
  if (!ownerLogin || !SLUG_PATTERN.test(ownerLogin)) return null;
  if (ownerType === "Organization") {
    return `https://github.com/organizations/${ownerLogin}/settings/apps/${slug}`;
  }
  if (ownerType === "Enterprise") {
    return `https://github.com/enterprises/${ownerLogin}/settings/apps/${slug}`;
  }
  return null;
}

function githubUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "github.com" ? url.toString() : null;
  } catch {
    return null;
  }
}

function failureProblem(failure: GitHubAppCheckFailure): GitHubAppProblem {
  switch (failure.kind) {
    case "credentials_missing":
      return {
        code: "credentials_missing",
        severity: "error",
        message:
          "The control plane has no GitHub App credentials. Set GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY and GITHUB_APP_INSTALLATION_ID.",
      };
    case "private_key_invalid":
      return {
        code: "private_key_invalid",
        severity: "error",
        message:
          "The GitHub App private key could not be used to sign a token. Cloudflare Workers need PKCS#8 (-----BEGIN PRIVATE KEY-----); convert it with: openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt.",
      };
    case "authentication_failed":
      return {
        code: "app_authentication_failed",
        severity: "error",
        message:
          "GitHub rejected the App's credentials. Check that GITHUB_APP_ID belongs to the App the private key was generated for, and that the control plane's clock is accurate.",
      };
    case "rate_limited":
      return {
        code: "rate_limited",
        severity: "error",
        message: failure.resetAt
          ? `GitHub's rate limit was reached. Try again after ${failure.resetAt}.`
          : "GitHub's rate limit was reached. Try again in a few minutes.",
      };
    case "unreachable":
      return {
        code: "github_unreachable",
        severity: "error",
        message:
          "The control plane could not reach the GitHub API. Check its network access and try again.",
      };
    case "github_error":
      return {
        code: "github_error",
        severity: "error",
        message:
          failure.status === null
            ? "GitHub returned a response the check could not read."
            : `GitHub answered with an unexpected status (${failure.status}). Try again shortly.`,
      };
  }
}

/** Autofix entries that GitHub's REST logins can never equal, which are matched exactly. */
function reviewBotLoginProblem(sources: GitHubAppUsageSources): GitHubAppProblem | null {
  const suspect = new Set<string>();
  for (const { autofix } of autofixScopes(sources)) {
    if (!autofix.reviewsEnabled) continue;
    for (const login of autofix.allowedReviewBots) {
      if (!/\[bot\]$/i.test(login)) suspect.add(login);
    }
  }
  if (suspect.size === 0) return null;
  return {
    code: "review_bot_login_format",
    severity: "warning",
    message: `Autofix allowed review bots must match the login GitHub's REST API returns, which ends in "[bot]" for an App: use "copilot-pull-request-reviewer[bot]", not "copilot". These entries will never match: ${[...suspect].join(", ")}.`,
  };
}

function installationProblems(
  input: GitHubAppReportInput,
  snapshot: GitHubAppSnapshot,
  sources: GitHubAppUsageSources | null
): GitHubAppProblem[] {
  const problems: GitHubAppProblem[] = [];
  const { installation } = snapshot;

  if (!installation && snapshot.installationUnreadable) {
    // Not a missing installation: GitHub failed to answer, which incompleteReadProblem reports.
    return problems;
  }

  if (!installation) {
    const others = snapshot.otherInstallations;
    const alternatives = !others
      ? " The App's installations could not be listed."
      : others.length > 0
        ? ` The App is installed as: ${others
            .map(({ id, accountLogin }) => `${accountLogin ?? "unknown account"} (${id})`)
            .join(", ")}.`
        : " The App has no installations; install it on the account that owns your repositories.";
    problems.push({
      code: "installation_not_found",
      severity: "error",
      message: `Installation ${input.installationId} (GITHUB_APP_INSTALLATION_ID) does not exist for this App.${alternatives}`,
    });
    return problems;
  }

  if (installation.suspendedAt) {
    problems.push({
      code: "installation_suspended",
      severity: "error",
      message: `The installation was suspended on ${installation.suspendedAt}. GitHub blocks the App's API access and webhooks until the account owner unsuspends it.`,
    });
  }

  if (installation.repositorySelection === "selected") {
    problems.push({
      code: "repository_selection_limited",
      severity: "info",
      message:
        "The installation only has access to the repositories selected when it was installed. Add repositories in the installation settings to make more available.",
    });
    const referenced = new Set(
      [
        ...(sources?.global?.enabledRepos ?? []),
        ...(sources?.repoOverrides.map(({ repo }) => repo) ?? []),
      ].map((repo) => repo.toLowerCase())
    );
    const inaccessible = input.accessibleRepositories
      ? [...referenced].filter((repo) => !input.accessibleRepositories!.has(repo)).sort()
      : [];
    if (inaccessible.length > 0) {
      problems.push({
        code: "repositories_not_accessible",
        severity: "warning",
        message: `GitHub bot settings refer to repositories that are not in the cached repository list: ${inaccessible.join(", ")}. The list refreshes in the background and can lag recent installation changes, so if you have just added them, reload the repositories and run the check again.`,
      });
    }
  }
  return problems;
}

/** What the best-effort reads could not fetch, so a partial report is not mistaken for a clean one. */
function incompleteReadProblem(snapshot: GitHubAppSnapshot): GitHubAppProblem | null {
  const unread = [
    snapshot.installationUnreadable && "the installation",
    snapshot.webhook === null && "the webhook configuration",
    snapshot.deliveries === null && "recent webhook deliveries",
    snapshot.installation === null &&
      snapshot.otherInstallations === null &&
      "the App's other installations",
  ].filter((name): name is string => typeof name === "string");
  if (unread.length === 0) return null;
  return {
    code: "github_read_incomplete",
    severity: "warning",
    message: `GitHub did not return ${unread.join(", ")}, so those checks were skipped${
      snapshot.installationUnreadable
        ? " and the App's own events and permissions were compared instead of the installation's"
        : ""
    }. Run the check again.`,
  };
}

function webhookProblems(snapshot: GitHubAppSnapshot, usage: GitHubAppUsage): GitHubAppProblem[] {
  const problems: GitHubAppProblem[] = [];
  if (usage.webhookConfigured === false) {
    const needsWebhook =
      usage.autofixReviews ||
      usage.autofixPrComments ||
      usage.automationEvents.length > 0 ||
      usage.commitStatusAutomations;
    problems.push(
      needsWebhook
        ? {
            code: "webhook_not_configured",
            severity: "error",
            message:
              "The App has no webhook URL, so GitHub delivers no events: Autofix and GitHub automations cannot trigger. Set the webhook URL to the GitHub bot's /webhooks/github endpoint.",
          }
        : {
            code: "webhook_not_configured",
            severity: "info",
            message:
              "The App has no webhook URL, so the GitHub bot receives no events. This is expected when the GitHub bot is not deployed.",
          }
    );
  }
  const deliveries = snapshot.deliveries;
  if (deliveries && deliveries.failed > 0) {
    const recent = deliveries.failures[0];
    const latest = `most recent: ${recent.event}${recent.action ? `.${recent.action}` : ""} answered ${recent.statusCode || "no response"}`;
    problems.push(
      deliveries.failed === deliveries.checked
        ? {
            code: "webhook_deliveries_failing",
            severity: "error",
            title: "Webhook Secret",
            message: `Every one of the last ${deliveries.checked} webhook deliveries failed (${latest}). The webhook secret configured on the App most likely does not match the GitHub bot's GITHUB_WEBHOOK_SECRET; if it does, check that the GitHub bot is deployed.`,
          }
        : {
            code: "webhook_reliability",
            severity: "warning",
            title: "Webhook Reliability",
            message: `${deliveries.failed} of ${deliveries.checked} webhook deliveries failed (${latest}). Review the App's recent deliveries in its Advanced settings.`,
          }
    );
  }
  return problems;
}

export function buildGitHubAppConfigurationReport(
  input: GitHubAppReportInput
): GitHubAppConfigurationReport {
  const checkedAt = input.now.toISOString();
  if (!input.outcome.ok) {
    return {
      checkedAt,
      status: "unavailable",
      comparedAgainst: null,
      app: null,
      installation: null,
      webhook: null,
      events: [],
      permissions: [],
      problems: [failureProblem(input.outcome.failure)],
    };
  }

  const { snapshot } = input.outcome;
  const webhookConfigured = snapshot.webhook ? snapshot.webhook.url !== null : null;
  const usage = deriveGitHubAppUsage(input.usageSources, webhookConfigured);
  const { events, permissions } = evaluateGitHubAppRequirements(usage, {
    app: snapshot.app,
    installation: snapshot.installation ?? undefined,
  });

  const problems: GitHubAppProblem[] = [
    ...installationProblems(input, snapshot, input.usageSources),
    ...webhookProblems(snapshot, usage),
  ];
  const incomplete = incompleteReadProblem(snapshot);
  if (incomplete) problems.push(incomplete);
  if (input.usageSources) {
    const botLogins = reviewBotLoginProblem(input.usageSources);
    if (botLogins) problems.push(botLogins);
  } else {
    problems.push({
      code: "usage_unavailable",
      severity: "warning",
      message:
        "The GitHub bot settings and automations could not be read, so features in use may be listed as recommended instead of required.",
    });
  }

  const items = [...events, ...permissions];
  const unmet = (severity: "required" | "recommended") =>
    items.some((item) => item.severity === severity && item.state !== "ok");
  const status = (() => {
    if (problems.some(({ severity }) => severity === "error") || unmet("required")) {
      return "action_required" as const;
    }
    if (problems.some(({ severity }) => severity === "warning") || unmet("recommended")) {
      return "warnings" as const;
    }
    return "ok" as const;
  })();

  const { app, installation } = snapshot;
  const settingsUrl = appSettingsUrl(app);
  return {
    checkedAt,
    status,
    comparedAgainst: installation ? "installation" : "app",
    app: {
      id: app.id,
      slug: app.slug,
      name: app.name,
      owner: { login: app.ownerLogin, type: app.ownerType },
      htmlUrl:
        app.slug && SLUG_PATTERN.test(app.slug) ? `https://github.com/apps/${app.slug}` : null,
      iconUrl: `https://avatars.githubusercontent.com/in/${encodeURIComponent(app.id)}?s=80`,
      settingsUrl,
      permissionsUrl: settingsUrl && `${settingsUrl}/permissions`,
    },
    installation: installation && {
      id: installation.id,
      accountLogin: installation.accountLogin,
      accountType: installation.accountType,
      repositorySelection: installation.repositorySelection,
      suspended: installation.suspendedAt !== null,
      suspendedAt: installation.suspendedAt,
      settingsUrl: githubUrl(installation.htmlUrl),
    },
    webhook: snapshot.webhook && {
      url: snapshot.webhook.url,
      recentDeliveries: snapshot.deliveries,
    },
    events,
    permissions,
    problems,
  };
}
