/**
 * What the deployment's GitHub App must be granted, and the comparison against what it has.
 *
 * Single source of truth for the "Check GitHub App configuration" report. The setup guide
 * (docs/GETTING_STARTED.md) lists the same events and permissions for humans; a test keeps the two
 * aligned. Each requirement names the feature that needs it and what stops working without it.
 */

export const GITHUB_PERMISSION_LEVELS = ["read", "write", "admin"] as const;
export type GitHubPermissionLevel = (typeof GITHUB_PERMISSION_LEVELS)[number];

export const GITHUB_APP_FEATURE_IDS = [
  "repository_access",
  "github_bot",
  "autofix_reviews",
  "autofix_pr_comments",
  "check_suite_automations",
  "workflow_run_automations",
  "issue_automations",
  "commit_status_automations",
] as const;
export type GitHubAppFeatureId = (typeof GITHUB_APP_FEATURE_IDS)[number];

export const GITHUB_APP_FEATURE_LABELS: Record<GitHubAppFeatureId, string> = {
  repository_access: "Repository access",
  github_bot: "GitHub bot",
  autofix_reviews: "Autofix for reviews",
  autofix_pr_comments: "Autofix for pull request comments",
  check_suite_automations: "Check-suite automations",
  workflow_run_automations: "Workflow-run automations",
  issue_automations: "Issue automations",
  commit_status_automations: "Automation commit statuses",
};

export type GitHubAppRequirementSeverity = "required" | "recommended";

interface RequirementUse {
  feature: GitHubAppFeatureId;
  /** What stops working when the requirement is not met, in plain language. */
  effect: string;
  /** Caps the use at "recommended" however much the feature is in use. */
  optional?: true;
}

export interface GitHubAppEventRequirement {
  /** Webhook event name as GitHub's API reports it. */
  event: string;
  /** The checkbox label under "Subscribe to events" in the App settings. */
  label: string;
  uses: readonly RequirementUse[];
}

export interface GitHubAppPermissionRequirement {
  /** Permission key as GitHub's API reports it. */
  permission: string;
  /** The permission's name in the App settings. */
  label: string;
  uses: readonly (RequirementUse & { level: GitHubPermissionLevel })[];
}

export const GITHUB_APP_EVENT_REQUIREMENTS: readonly GitHubAppEventRequirement[] = [
  {
    event: "pull_request",
    label: "Pull requests",
    uses: [
      {
        feature: "github_bot",
        effect:
          "The bot never sees opened pull requests or review requests, so automatic reviews and pull request automations do not run.",
      },
    ],
  },
  {
    event: "issue_comment",
    label: "Issue comments",
    uses: [
      {
        feature: "github_bot",
        effect: "@mentions of the bot in pull request comments are ignored.",
      },
      {
        feature: "autofix_pr_comments",
        effect: "Autofix never sees new pull request comments.",
      },
    ],
  },
  {
    event: "pull_request_review",
    label: "Pull request reviews",
    uses: [
      {
        feature: "autofix_reviews",
        effect:
          "Autofix never receives submitted reviews, including reviews from bots such as Copilot, so review feedback is silently ignored.",
      },
    ],
  },
  {
    event: "pull_request_review_comment",
    label: "Pull request review comments",
    uses: [
      {
        feature: "github_bot",
        effect: "@mentions of the bot in review threads are ignored.",
      },
    ],
  },
  {
    event: "check_suite",
    label: "Check suites",
    uses: [
      {
        feature: "check_suite_automations",
        effect: "Check-suite automations never trigger.",
      },
    ],
  },
  {
    event: "workflow_run",
    label: "Workflow runs",
    uses: [
      {
        feature: "workflow_run_automations",
        effect: "Workflow-run automations never trigger.",
      },
    ],
  },
  {
    event: "issues",
    label: "Issues",
    uses: [
      {
        feature: "issue_automations",
        effect: "Issue-opened and issue-labeled automations never trigger.",
      },
    ],
  },
];

export const GITHUB_APP_PERMISSION_REQUIREMENTS: readonly GitHubAppPermissionRequirement[] = [
  {
    permission: "contents",
    label: "Contents",
    uses: [
      {
        feature: "repository_access",
        level: "write",
        effect: "Sessions cannot clone private repositories or push branches.",
      },
    ],
  },
  {
    permission: "pull_requests",
    label: "Pull requests",
    uses: [
      {
        feature: "repository_access",
        level: "write",
        effect:
          "Sessions cannot open or label pull requests, and the bot cannot post reviews or comments.",
      },
    ],
  },
  {
    permission: "metadata",
    label: "Metadata",
    uses: [
      {
        feature: "repository_access",
        level: "read",
        effect: "Repositories cannot be listed or resolved.",
      },
    ],
  },
  {
    permission: "issues",
    label: "Issues",
    uses: [
      {
        feature: "github_bot",
        level: "read",
        effect: "GitHub does not deliver issue comment events to the App, so @mentions are missed.",
      },
      {
        feature: "autofix_pr_comments",
        level: "read",
        effect: "GitHub does not deliver issue comment events to the App.",
      },
      {
        feature: "github_bot",
        level: "write",
        optional: true,
        effect:
          "The setup guide grants it for the bot's acknowledgement comments and reactions; some of them can fail without it.",
      },
      {
        feature: "issue_automations",
        level: "read",
        effect: "GitHub does not deliver issue events to the App.",
      },
    ],
  },
  {
    permission: "statuses",
    label: "Commit statuses",
    uses: [
      {
        feature: "github_bot",
        level: "write",
        optional: true,
        effect: "The bot cannot report its review status on reviewed pull requests.",
      },
      {
        feature: "commit_status_automations",
        level: "write",
        effect: "Automations cannot report a commit status on the pull request head.",
      },
    ],
  },
  {
    permission: "actions",
    label: "Actions",
    uses: [
      {
        feature: "workflow_run_automations",
        level: "read",
        effect: "GitHub does not deliver workflow run events to the App.",
      },
    ],
  },
  {
    permission: "checks",
    label: "Checks",
    uses: [
      {
        feature: "check_suite_automations",
        level: "read",
        effect: "GitHub does not deliver check suite events to the App.",
      },
    ],
  },
];

/** What the deployment actually uses, which decides what is required rather than recommended. */
export interface GitHubAppUsage {
  /** Whether the App's webhook has a URL; null when it could not be read. */
  webhookConfigured: boolean | null;
  /** Autofix of submitted reviews is on in some scope. */
  autofixReviews: boolean;
  /** Autofix of pull request comments is on in some scope. */
  autofixPrComments: boolean;
  /** Webhook event names of enabled GitHub automations. */
  automationEvents: readonly string[];
  /** An enabled automation reports a commit status. */
  commitStatusAutomations: boolean;
}

/** How much a feature needs the App, or null when it does not apply to this deployment. */
export function githubAppFeatureSeverity(
  feature: GitHubAppFeatureId,
  usage: GitHubAppUsage
): GitHubAppRequirementSeverity | null {
  const webhooksOff = usage.webhookConfigured === false;
  // Every event-driven feature is moot without a webhook URL: GitHub delivers nothing to react to.
  // The missing URL itself is reported separately, from the usage flags.
  const optInFeature = (inUse: boolean): GitHubAppRequirementSeverity | null => {
    if (webhooksOff) return null;
    return inUse ? "required" : "recommended";
  };

  switch (feature) {
    case "repository_access":
      return "required";
    case "github_bot":
      return webhooksOff ? null : "required";
    case "autofix_reviews":
      return optInFeature(usage.autofixReviews);
    case "autofix_pr_comments":
      return webhooksOff || !usage.autofixPrComments ? null : "required";
    case "check_suite_automations":
      return optInFeature(usage.automationEvents.includes("check_suite"));
    case "workflow_run_automations":
      return optInFeature(usage.automationEvents.includes("workflow_run"));
    case "issue_automations":
      return optInFeature(usage.automationEvents.includes("issues"));
    case "commit_status_automations":
      return usage.commitStatusAutomations ? "required" : null;
  }
}

/** What the App, or one of its installations, has: subscribed events and granted permissions. */
export interface GitHubAppGrant {
  events: readonly string[];
  permissions: Readonly<Record<string, string | undefined>>;
}

export type GitHubAppItemState = "ok" | "missing" | "insufficient";

export interface GitHubAppActiveUse {
  feature: GitHubAppFeatureId;
  effect: string;
}

interface GitHubAppItemResultBase {
  label: string;
  severity: GitHubAppRequirementSeverity;
  state: GitHubAppItemState;
  /** The App declares it but the installation has not accepted it yet. */
  pendingApproval: boolean;
  uses: GitHubAppActiveUse[];
}

export interface GitHubAppEventResult extends GitHubAppItemResultBase {
  event: string;
}

export interface GitHubAppPermissionResult extends GitHubAppItemResultBase {
  permission: string;
  requiredLevel: GitHubPermissionLevel;
  actualLevel: GitHubPermissionLevel | null;
}

function permissionRank(level: string | undefined): number {
  return GITHUB_PERMISSION_LEVELS.indexOf(level as GitHubPermissionLevel);
}

/** Whether a granted level meets a required one: read < write < admin. */
export function githubPermissionSatisfies(
  actual: string | undefined,
  required: GitHubPermissionLevel
): boolean {
  return permissionRank(actual) >= permissionRank(required) && permissionRank(actual) >= 0;
}

function actualLevel(value: string | undefined): GitHubPermissionLevel | null {
  return permissionRank(value) >= 0 ? (value as GitHubPermissionLevel) : null;
}

interface ActiveUse<TUse extends RequirementUse> {
  use: TUse;
  severity: GitHubAppRequirementSeverity;
}

/** The uses that apply to this deployment, each with the severity it carries here. */
function activeUses<TUse extends RequirementUse>(
  uses: readonly TUse[],
  usage: GitHubAppUsage
): ActiveUse<TUse>[] {
  const active: ActiveUse<TUse>[] = [];
  for (const use of uses) {
    const featureSeverity = githubAppFeatureSeverity(use.feature, usage);
    if (featureSeverity === null) continue;
    active.push({ use, severity: use.optional ? "recommended" : featureSeverity });
  }
  return active;
}

/** An item is as severe as its most severe use; only the uses of that severity set its level. */
function itemSeverity(active: readonly { severity: GitHubAppRequirementSeverity }[]) {
  return active.some(({ severity }) => severity === "required") ? "required" : "recommended";
}

type PermissionUse = RequirementUse & { level: GitHubPermissionLevel };

function describeUses(active: readonly ActiveUse<RequirementUse>[]): GitHubAppActiveUse[] {
  return active.map(({ use }) => ({ feature: use.feature, effect: use.effect }));
}

/**
 * Compares the active requirements to what GitHub grants. The installation is what GitHub delivers
 * and honors, and can lag the App while an update awaits the owner's approval, so it is the
 * comparison target when known; the App alone is used when no installation could be read.
 */
export function evaluateGitHubAppRequirements(
  usage: GitHubAppUsage,
  grants: { app: GitHubAppGrant; installation?: GitHubAppGrant }
): { events: GitHubAppEventResult[]; permissions: GitHubAppPermissionResult[] } {
  const target = grants.installation ?? grants.app;
  // Only an installation that lags the App can leave an App-declared item awaiting approval.
  const comparesInstallation = grants.installation !== undefined;

  const events: GitHubAppEventResult[] = [];
  for (const requirement of GITHUB_APP_EVENT_REQUIREMENTS) {
    const active = activeUses(requirement.uses, usage);
    if (active.length === 0) continue;
    const ok = target.events.includes(requirement.event);
    events.push({
      event: requirement.event,
      label: requirement.label,
      severity: itemSeverity(active),
      state: ok ? "ok" : "missing",
      pendingApproval: !ok && comparesInstallation && grants.app.events.includes(requirement.event),
      uses: describeUses(active),
    });
  }

  const permissions: GitHubAppPermissionResult[] = [];
  for (const requirement of GITHUB_APP_PERMISSION_REQUIREMENTS) {
    const active = activeUses(requirement.uses, usage);
    if (active.length === 0) continue;
    const granted = target.permissions[requirement.permission];

    const pushRow = (
      severity: GitHubAppRequirementSeverity,
      requiredLevel: GitHubPermissionLevel,
      rowUses: readonly ActiveUse<RequirementUse>[]
    ) => {
      const state: GitHubAppItemState = githubPermissionSatisfies(granted, requiredLevel)
        ? "ok"
        : actualLevel(granted) === null
          ? "missing"
          : "insufficient";
      permissions.push({
        permission: requirement.permission,
        label: requirement.label,
        severity,
        state,
        requiredLevel,
        actualLevel: actualLevel(granted),
        pendingApproval:
          state !== "ok" &&
          comparesInstallation &&
          githubPermissionSatisfies(grants.app.permissions[requirement.permission], requiredLevel),
        uses: describeUses(rowUses),
      });
    };
    const highestLevel = (candidates: readonly ActiveUse<PermissionUse>[]) =>
      candidates.reduce<GitHubPermissionLevel>(
        (highest, { use }) =>
          permissionRank(use.level) > permissionRank(highest) ? use.level : highest,
        "read"
      );

    // The required uses set one row. Recommended uses that need a higher level than that get their
    // own row, so meeting the requirement does not hide what the extra level would add.
    const required = active.filter(({ severity }) => severity === "required");
    let requiredLevel: GitHubPermissionLevel | null = null;
    if (required.length > 0) {
      requiredLevel = highestLevel(required);
      const covered = active.filter(
        ({ use }) => permissionRank(use.level) <= permissionRank(requiredLevel!)
      );
      pushRow("required", requiredLevel, covered);
    }
    const extra = active.filter(
      ({ severity, use }) =>
        severity === "recommended" &&
        (requiredLevel === null || permissionRank(use.level) > permissionRank(requiredLevel))
    );
    if (extra.length > 0) pushRow("recommended", highestLevel(extra), extra);
  }

  return { events, permissions };
}
