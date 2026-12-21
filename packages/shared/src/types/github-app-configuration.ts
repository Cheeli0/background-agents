import { z } from "zod";
import { GITHUB_APP_FEATURE_IDS, GITHUB_PERMISSION_LEVELS } from "../github-app-requirements";

const featureSchema = z.enum(GITHUB_APP_FEATURE_IDS);
const severitySchema = z.enum(["required", "recommended"]);
const stateSchema = z.enum(["ok", "missing", "insufficient"]);
const permissionLevelSchema = z.enum(GITHUB_PERMISSION_LEVELS);

const itemBase = {
  label: z.string(),
  severity: severitySchema,
  state: stateSchema,
  pendingApproval: z.boolean(),
  uses: z.array(z.object({ feature: featureSchema, effect: z.string() })),
};

export const githubAppEventResultSchema = z.object({ event: z.string(), ...itemBase });

export const githubAppPermissionResultSchema = z.object({
  permission: z.string(),
  requiredLevel: permissionLevelSchema,
  actualLevel: permissionLevelSchema.nullable(),
  ...itemBase,
});

export const GITHUB_APP_PROBLEM_CODES = [
  "credentials_missing",
  "private_key_invalid",
  "app_authentication_failed",
  "rate_limited",
  "github_unreachable",
  "github_error",
  "github_read_incomplete",
  "installation_not_found",
  "installation_suspended",
  "webhook_not_configured",
  "webhook_deliveries_failing",
  "webhook_reliability",
  "repositories_not_accessible",
  "repository_selection_limited",
  "review_bot_login_format",
  "usage_unavailable",
] as const;

export const githubAppProblemSchema = z.object({
  code: z.enum(GITHUB_APP_PROBLEM_CODES),
  severity: z.enum(["error", "warning", "info"]),
  /** A short heading for the problem, shown above its message. */
  title: z.string().optional(),
  message: z.string(),
});

const githubUrlSchema = z.url({ protocol: /^https$/, hostname: /^github\.com$/ });

export const githubAppConfigurationReportSchema = z.object({
  checkedAt: z.iso.datetime(),
  /** `unavailable` means GitHub could not be asked; see `problems` for why. */
  status: z.enum(["ok", "warnings", "action_required", "unavailable"]),
  comparedAgainst: z.enum(["installation", "app"]).nullable(),
  app: z
    .object({
      id: z.string(),
      slug: z.string().nullable(),
      name: z.string().nullable(),
      owner: z.object({
        login: z.string().nullable(),
        type: z.enum(["User", "Organization", "Enterprise"]).nullable(),
      }),
      /** The App's public page, and its avatar. */
      htmlUrl: githubUrlSchema.nullable(),
      iconUrl: z
        .url({ protocol: /^https$/, hostname: /^avatars\.githubusercontent\.com$/ })
        .nullable(),
      settingsUrl: githubUrlSchema.nullable(),
      permissionsUrl: githubUrlSchema.nullable(),
    })
    .nullable(),
  installation: z
    .object({
      id: z.string(),
      accountLogin: z.string().nullable(),
      accountType: z.string().nullable(),
      repositorySelection: z.enum(["all", "selected"]).nullable(),
      suspended: z.boolean(),
      suspendedAt: z.string().nullable(),
      settingsUrl: githubUrlSchema.nullable(),
    })
    .nullable(),
  webhook: z
    .object({
      url: z.string().nullable(),
      recentDeliveries: z
        .object({
          checked: z.number().int().nonnegative(),
          failed: z.number().int().nonnegative(),
          failures: z.array(
            z.object({
              event: z.string(),
              action: z.string().nullable(),
              statusCode: z.number().int(),
              deliveredAt: z.string(),
            })
          ),
        })
        .nullable(),
    })
    .nullable(),
  events: z.array(githubAppEventResultSchema),
  permissions: z.array(githubAppPermissionResultSchema),
  problems: z.array(githubAppProblemSchema),
});

export type GitHubAppConfigurationReport = z.infer<typeof githubAppConfigurationReportSchema>;
export type GitHubAppProblem = z.infer<typeof githubAppProblemSchema>;
export type GitHubAppProblemCode = GitHubAppProblem["code"];
