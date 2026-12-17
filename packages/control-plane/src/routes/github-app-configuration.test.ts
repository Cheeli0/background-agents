import { beforeEach, describe, expect, it, vi } from "vitest";
import { githubAppConfigurationReportSchema } from "@open-inspect/shared/types/github-app-configuration";
import type * as AuthenticateModule from "../auth/authenticate";
import type { GitHubAppSnapshot } from "../auth/github-app-introspection";
import {
  authorizationDatabase,
  createTestEnv,
  createTestRequestHandler,
  ownerAuthorizationDatabase,
  TEST_BACKGROUND_TASK_CONTEXT,
  TEST_SERVICE_SECRETS,
} from "../router.test-support";
import type { Env } from "../types";
import { githubAppConfigurationRoutes } from "./github-app-configuration";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  introspect: vi.fn(),
  getGlobal: vi.fn(),
  listRepoSettings: vi.fn(),
  getGitHubEventUsage: vi.fn(),
  readCachedRepositories: vi.fn(),
}));

vi.mock("../auth/authenticate", async (importOriginal) => ({
  ...(await importOriginal<typeof AuthenticateModule>()),
  authenticate: mocks.authenticate,
}));
vi.mock("../auth/github-app-introspection", () => ({ introspectGitHubApp: mocks.introspect }));
vi.mock("../db/integration-settings", () => ({
  IntegrationSettingsStore: vi.fn().mockImplementation(function () {
    return { getGlobal: mocks.getGlobal, listRepoSettings: mocks.listRepoSettings };
  }),
}));
vi.mock("../db/automation-store", () => ({
  AutomationStore: vi.fn().mockImplementation(function () {
    return { getGitHubEventUsage: mocks.getGitHubEventUsage };
  }),
}));
vi.mock("../repos/cache", () => ({
  readCachedInstallationRepositories: mocks.readCachedRepositories,
}));

const handleRequest = createTestRequestHandler([githubAppConfigurationRoutes]);
const PATH = "/integration-settings/github/app-configuration/check";
const PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\nTOP-SECRET-KEY-BYTES\n-----END PRIVATE KEY-----";

function createEnv(overrides: Partial<Env> = {}): Env {
  return createTestEnv({
    ...TEST_SERVICE_SECRETS,
    SCM_PROVIDER: "github",
    DB: ownerAuthorizationDatabase(),
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: PRIVATE_KEY,
    GITHUB_APP_INSTALLATION_ID: "777",
    ...overrides,
  });
}

function call(env: Env, method = "POST"): Promise<Response> {
  return handleRequest(
    new Request(`https://test.local${PATH}`, { method }),
    env,
    TEST_BACKGROUND_TASK_CONTEXT
  );
}

const GRANTED = {
  events: [
    "pull_request",
    "issue_comment",
    "pull_request_review",
    "pull_request_review_comment",
    "check_suite",
    "workflow_run",
    "issues",
  ],
  permissions: {
    contents: "write",
    pull_requests: "write",
    metadata: "read",
    issues: "write",
    statuses: "write",
    actions: "read",
    checks: "read",
  },
};

function snapshot(overrides: Partial<GitHubAppSnapshot> = {}): GitHubAppSnapshot {
  return {
    app: {
      id: "12345",
      slug: "open-inspect",
      name: "Open-Inspect",
      ownerLogin: "acme",
      ownerType: "Organization",
      ...GRANTED,
    },
    installation: {
      id: "777",
      accountLogin: "acme",
      accountType: "Organization",
      repositorySelection: "all",
      htmlUrl: "https://github.com/organizations/acme/settings/installations/777",
      suspendedAt: null,
      ...GRANTED,
    },
    installationUnreadable: false,
    otherInstallations: [],
    webhook: { url: "https://bot.example/webhooks/github" },
    deliveries: { checked: 3, failed: 0, failures: [] },
    ...overrides,
  };
}

describe("POST /integration-settings/github/app-configuration/check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticate.mockImplementation(async (request: Request) => ({
      principal: { kind: "user", userId: "user-1" },
      request,
    }));
    mocks.getGlobal.mockResolvedValue(null);
    mocks.listRepoSettings.mockResolvedValue([]);
    mocks.getGitHubEventUsage.mockResolvedValue({
      eventTypes: [],
      commitStatusAutomations: false,
    });
    mocks.readCachedRepositories.mockResolvedValue([]);
    mocks.introspect.mockResolvedValue({ ok: true, snapshot: snapshot() });
  });

  it("returns a report that satisfies the shared schema", async () => {
    const response = await call(createEnv());

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const report = githubAppConfigurationReportSchema.parse(await response.json());
    expect(report.status).toBe("ok");
    expect(report.app?.settingsUrl).toBe(
      "https://github.com/organizations/acme/settings/apps/open-inspect"
    );
  });

  it("reports the pull_request_review subscription Autofix reviews need", async () => {
    mocks.getGlobal.mockResolvedValue({
      defaults: { autofix: { enabled: true, reviewsEnabled: true } },
    });
    const withoutReviews = snapshot();
    withoutReviews.installation!.events = GRANTED.events.filter(
      (event) => event !== "pull_request_review"
    );
    mocks.introspect.mockResolvedValue({ ok: true, snapshot: withoutReviews });

    const report = githubAppConfigurationReportSchema.parse(await (await call(createEnv())).json());

    expect(report.status).toBe("action_required");
    expect(report.events.find(({ event }) => event === "pull_request_review")).toMatchObject({
      severity: "required",
      state: "missing",
      pendingApproval: true,
    });
  });

  it("introspects with the stored credentials and never echoes them", async () => {
    const response = await call(createEnv());

    expect(mocks.introspect).toHaveBeenCalledWith(
      { appId: "12345", privateKey: PRIVATE_KEY, installationId: "777" },
      expect.any(String)
    );
    const text = await response.text();
    expect(text).not.toContain("TOP-SECRET-KEY-BYTES");
  });

  it("explains missing credentials without calling GitHub", async () => {
    const report = githubAppConfigurationReportSchema.parse(
      await (await call(createEnv({ GITHUB_APP_PRIVATE_KEY: undefined }))).json()
    );

    expect(mocks.introspect).not.toHaveBeenCalled();
    expect(report.status).toBe("unavailable");
    expect(report.problems).toEqual([expect.objectContaining({ code: "credentials_missing" })]);
  });

  it("still answers when the settings cannot be read", async () => {
    mocks.getGlobal.mockRejectedValue(new Error("D1 unavailable"));

    const report = githubAppConfigurationReportSchema.parse(await (await call(createEnv())).json());

    expect(report.problems.map(({ code }) => code)).toContain("usage_unavailable");
  });

  it("answers a GitHub failure as an unavailable report, not an error status", async () => {
    mocks.introspect.mockResolvedValue({ ok: false, failure: { kind: "unreachable" } });

    const response = await call(createEnv());

    expect(response.status).toBe(200);
    expect(githubAppConfigurationReportSchema.parse(await response.json())).toMatchObject({
      status: "unavailable",
      problems: [{ code: "github_unreachable" }],
    });
  });

  it("denies a user without integrations.manage before reading GitHub", async () => {
    const env = createEnv({
      DB: authorizationDatabase({ permissions: ["integrations.read"] }),
    });

    const response = await call(env);

    expect(response.status).toBe(403);
    expect(mocks.introspect).not.toHaveBeenCalled();
    expect(mocks.getGlobal).not.toHaveBeenCalled();
  });

  it("denies an unauthenticated request", async () => {
    mocks.authenticate.mockResolvedValue({
      reason: "Unauthorized",
      status: 401,
      failedScheme: "none",
    });

    const response = await call(createEnv());

    expect(response.status).toBe(401);
    expect(mocks.introspect).not.toHaveBeenCalled();
  });

  it("is not reachable with GET", async () => {
    const response = await call(createEnv(), "GET");

    expect(response.status).toBe(404);
    expect(mocks.introspect).not.toHaveBeenCalled();
  });

  it("is refused on a deployment whose source control is not GitHub", async () => {
    const response = await call(createEnv({ SCM_PROVIDER: "gitlab" }));

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(mocks.introspect).not.toHaveBeenCalled();
  });
});
