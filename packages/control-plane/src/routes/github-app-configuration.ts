/**
 * `POST /integration-settings/github/app-configuration/check`: reads the deployment's GitHub App
 * back from GitHub and reports what it lacks for the features this deployment uses.
 *
 * It answers 200 with a report for every outcome GitHub produces, including missing or unusable
 * credentials and rate limits, so the settings page can explain them. Credentials, the App JWT,
 * installation tokens and the webhook secret never reach the response or the logs.
 */

import { resolveAppName } from "@open-inspect/shared";
import { Hono } from "hono";
import { getGitHubAppConfig } from "../auth/github-app";
import { introspectGitHubApp } from "../auth/github-app-introspection";
import { AutomationStore } from "../db/automation-store";
import { IntegrationSettingsStore } from "../db/integration-settings";
import { createLogger } from "../logger";
import { readCachedInstallationRepositories } from "../repos/cache";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import {
  buildGitHubAppConfigurationReport,
  type GitHubAppReportInput,
  type GitHubAppUsageSources,
} from "../source-control/github-app-configuration-report";
import type { Env } from "../types";
import {
  GITHUB_USER_OR_SERVICE_ROUTE,
  json,
  requirePermission,
  type RequestContext,
} from "./shared";

const logger = createLogger("router:github-app-configuration");

async function loadUsageSources(ctx: RequestContext): Promise<GitHubAppUsageSources | null> {
  try {
    const settings = new IntegrationSettingsStore(ctx.db);
    const [global, repoOverrides, automations] = await Promise.all([
      settings.getGlobal("github"),
      settings.listRepoSettings("github"),
      new AutomationStore(ctx.db).getGitHubEventUsage(),
    ]);
    return {
      global,
      repoOverrides,
      automationEventTypes: automations.eventTypes,
      commitStatusAutomations: automations.commitStatusAutomations,
    };
  } catch (e) {
    logger.warn("github_app_configuration.usage_unavailable", {
      error: e instanceof Error ? e.message : String(e),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return null;
  }
}

async function loadAccessibleRepositories(env: Env): Promise<ReadonlySet<string> | null> {
  try {
    const repositories = await readCachedInstallationRepositories(env);
    return repositories.length > 0
      ? new Set(repositories.map(({ fullName }) => fullName.toLowerCase()))
      : null;
  } catch {
    return null;
  }
}

async function handleCheckGitHubAppConfiguration(
  _request: Request,
  env: Env,
  _params: object,
  ctx: RequestContext
): Promise<Response> {
  const config = getGitHubAppConfig(env);
  const introspection: Promise<GitHubAppReportInput["outcome"]> = config
    ? introspectGitHubApp(config, resolveAppName(env))
    : Promise.resolve({ ok: false, failure: { kind: "credentials_missing" } });
  const [usageSources, accessibleRepositories, outcome] = await Promise.all([
    loadUsageSources(ctx),
    loadAccessibleRepositories(env),
    introspection,
  ]);

  const report = buildGitHubAppConfigurationReport({
    now: new Date(),
    installationId: config?.installationId ?? "",
    outcome,
    usageSources,
    accessibleRepositories,
  });

  logger.info("github_app_configuration.checked", {
    event: "github_app_configuration.checked",
    status: report.status,
    problem_codes: report.problems.map(({ code }) => code),
    request_id: ctx.request_id,
    trace_id: ctx.trace_id,
  });
  return json(report);
}

export const githubAppConfigurationRoutes = new Hono<ControlPlaneHonoEnv>();

// A check spends GitHub rate limit on every call, so it is a POST that no cache may answer.
githubAppConfigurationRoutes.post(
  "/integration-settings/github/app-configuration/check",
  admit({
    ...GITHUB_USER_OR_SERVICE_ROUTE,
    authorization: requirePermission("integrations.manage"),
    cacheControl: "private, no-store",
  }),
  (c) => dispatch(c, handleCheckGitHubAppConfiguration)
);
