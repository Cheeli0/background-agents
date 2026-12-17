import { describe, expect, it } from "vitest";
import { githubAppConfigurationReportSchema } from "@open-inspect/shared/types/github-app-configuration";
import type { GitHubAppRegistration, GitHubAppSnapshot } from "../auth/github-app-introspection";
import {
  appSettingsUrl,
  buildGitHubAppConfigurationReport,
  deriveGitHubAppUsage,
  type GitHubAppReportInput,
  type GitHubAppUsageSources,
} from "./github-app-configuration-report";

const ALL_EVENTS = [
  "pull_request",
  "issue_comment",
  "pull_request_review",
  "pull_request_review_comment",
  "check_suite",
  "workflow_run",
  "issues",
];
const ALL_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  metadata: "read",
  issues: "write",
  statuses: "write",
  actions: "read",
  checks: "read",
};

function snapshot(overrides: Partial<GitHubAppSnapshot> = {}): GitHubAppSnapshot {
  return {
    app: {
      id: "1",
      slug: "open-inspect",
      name: "Open-Inspect",
      ownerLogin: "acme",
      ownerType: "Organization",
      events: ALL_EVENTS,
      permissions: ALL_PERMISSIONS,
    },
    installation: {
      id: "777",
      accountLogin: "acme",
      accountType: "Organization",
      repositorySelection: "all",
      htmlUrl: "https://github.com/organizations/acme/settings/installations/777",
      suspendedAt: null,
      events: ALL_EVENTS,
      permissions: ALL_PERMISSIONS,
    },
    installationUnreadable: false,
    otherInstallations: [],
    webhook: { url: "https://bot.example/webhooks/github" },
    deliveries: { checked: 5, failed: 0, failures: [] },
    ...overrides,
  };
}

function sources(overrides: Partial<GitHubAppUsageSources> = {}): GitHubAppUsageSources {
  return {
    global: null,
    repoOverrides: [],
    automationEventTypes: [],
    commitStatusAutomations: false,
    ...overrides,
  };
}

function report(overrides: Partial<GitHubAppReportInput> = {}) {
  return githubAppConfigurationReportSchema.parse(
    buildGitHubAppConfigurationReport({
      now: new Date("2026-12-17T10:00:00.000Z"),
      installationId: "777",
      outcome: { ok: true, snapshot: snapshot() },
      usageSources: sources(),
      accessibleRepositories: null,
      ...overrides,
    })
  );
}

function withInstallationEvents(events: string[], base = snapshot()): GitHubAppSnapshot {
  return { ...base, installation: { ...base.installation!, events } };
}

const autofixOn = { defaults: { autofix: { enabled: true } } };

describe("deriveGitHubAppUsage", () => {
  it("uses nothing by default", () => {
    expect(deriveGitHubAppUsage(sources(), true)).toEqual({
      webhookConfigured: true,
      autofixReviews: false,
      autofixPrComments: false,
      automationEvents: [],
      commitStatusAutomations: false,
    });
  });

  it("enables Autofix reviews and comments from the global defaults, which default on", () => {
    expect(deriveGitHubAppUsage(sources({ global: autofixOn }), true)).toMatchObject({
      autofixReviews: true,
      autofixPrComments: true,
    });
  });

  it("follows the per-feature switches", () => {
    const global = { defaults: { autofix: { enabled: true, reviewsEnabled: false } } };

    expect(deriveGitHubAppUsage(sources({ global }), true)).toMatchObject({
      autofixReviews: false,
      autofixPrComments: true,
    });
  });

  it("counts a repository override that turns Autofix on", () => {
    const usage = deriveGitHubAppUsage(
      sources({
        repoOverrides: [{ repo: "acme/web", settings: { autofix: { enabled: true } } }],
      }),
      true
    );

    expect(usage.autofixReviews).toBe(true);
  });

  it("ignores Autofix that no repository can reach", () => {
    expect(
      deriveGitHubAppUsage(sources({ global: { ...autofixOn, enabledRepos: [] } }), true)
    ).toMatchObject({ autofixReviews: false });
    expect(
      deriveGitHubAppUsage(
        sources({
          global: { enabledRepos: ["acme/api"], defaults: { autofix: { enabled: false } } },
          repoOverrides: [{ repo: "acme/web", settings: { autofix: { enabled: true } } }],
        }),
        true
      )
    ).toMatchObject({ autofixReviews: false });
  });

  it("resolves a finite allowlist per listed repository, not from the global default alone", () => {
    const global = { enabledRepos: ["acme/web"], defaults: { autofix: { enabled: true } } };
    const disabledHere = {
      repo: "Acme/Web",
      settings: { autofix: { enabled: false } },
    };

    expect(
      deriveGitHubAppUsage(sources({ global, repoOverrides: [disabledHere] }), true)
    ).toMatchObject({ autofixReviews: false, autofixPrComments: false });
    // A listed repository without an override inherits the global default.
    expect(deriveGitHubAppUsage(sources({ global }), true).autofixReviews).toBe(true);
    // Only the listed repository's own override counts, and only the part it sets.
    expect(
      deriveGitHubAppUsage(
        sources({
          global,
          repoOverrides: [
            { repo: "acme/web", settings: { autofix: { reviewsEnabled: false } } },
            { repo: "acme/unlisted", settings: { autofix: { reviewsEnabled: true } } },
          ],
        }),
        true
      )
    ).toMatchObject({ autofixReviews: false, autofixPrComments: true });
  });

  it("derives webhook event names from the automations' event types", () => {
    expect(
      deriveGitHubAppUsage(
        sources({
          automationEventTypes: ["workflow_run.completed", "issues.opened", "issues.labeled"],
          commitStatusAutomations: true,
        }),
        null
      )
    ).toMatchObject({
      webhookConfigured: null,
      automationEvents: ["workflow_run", "issues"],
      commitStatusAutomations: true,
    });
  });
});

describe("appSettingsUrl", () => {
  const app = (overrides: Partial<GitHubAppRegistration>): GitHubAppRegistration => ({
    ...snapshot().app,
    ...overrides,
  });

  it.each([
    [{ ownerType: "User", ownerLogin: "octocat" }, "https://github.com/settings/apps/open-inspect"],
    [
      { ownerType: "Organization", ownerLogin: "acme" },
      "https://github.com/organizations/acme/settings/apps/open-inspect",
    ],
    [
      { ownerType: "Enterprise", ownerLogin: "big-co" },
      "https://github.com/enterprises/big-co/settings/apps/open-inspect",
    ],
  ] as const)("derives the settings page for %o", (owner, url) => {
    expect(appSettingsUrl(app(owner))).toBe(url);
  });

  it("gives no link when the owner or slug is unknown or not a safe path segment", () => {
    expect(appSettingsUrl(app({ ownerType: null }))).toBeNull();
    expect(appSettingsUrl(app({ slug: null }))).toBeNull();
    expect(appSettingsUrl(app({ slug: "../evil" }))).toBeNull();
    expect(appSettingsUrl(app({ ownerLogin: "a/b", ownerType: "Organization" }))).toBeNull();
    expect(appSettingsUrl(app({ ownerLogin: null, ownerType: "Enterprise" }))).toBeNull();
  });
});

describe("buildGitHubAppConfigurationReport", () => {
  it("is ok when nothing is missing, and links the App's settings", () => {
    const result = report();

    expect(result).toMatchObject({
      status: "ok",
      checkedAt: "2026-12-17T10:00:00.000Z",
      comparedAgainst: "installation",
      app: {
        id: "1",
        settingsUrl: "https://github.com/organizations/acme/settings/apps/open-inspect",
        permissionsUrl:
          "https://github.com/organizations/acme/settings/apps/open-inspect/permissions",
      },
      installation: {
        id: "777",
        suspended: false,
        settingsUrl: "https://github.com/organizations/acme/settings/installations/777",
      },
      webhook: { url: "https://bot.example/webhooks/github" },
      problems: [],
    });
    expect([...result.events, ...result.permissions].every(({ state }) => state === "ok")).toBe(
      true
    );
  });

  it("requires pull_request_review once Autofix reviews are on, and explains the effect", () => {
    const result = report({
      outcome: {
        ok: true,
        snapshot: withInstallationEvents(ALL_EVENTS.filter((e) => e !== "pull_request_review")),
      },
      usageSources: sources({ global: autofixOn }),
    });

    expect(result.status).toBe("action_required");
    expect(result.events.find(({ event }) => event === "pull_request_review")).toMatchObject({
      severity: "required",
      state: "missing",
      pendingApproval: true,
      uses: [{ feature: "autofix_reviews", effect: expect.stringContaining("Copilot") }],
    });
  });

  it("only warns about pull_request_review while Autofix is off", () => {
    const result = report({
      outcome: {
        ok: true,
        snapshot: withInstallationEvents(ALL_EVENTS.filter((e) => e !== "pull_request_review")),
      },
    });

    expect(result.status).toBe("warnings");
    expect(result.events.find(({ event }) => event === "pull_request_review")).toMatchObject({
      severity: "recommended",
      state: "missing",
    });
  });

  it("reports an insufficient permission level", () => {
    const base = snapshot();
    const result = report({
      outcome: {
        ok: true,
        snapshot: {
          ...base,
          installation: {
            ...base.installation!,
            permissions: { ...ALL_PERMISSIONS, pull_requests: "read" },
          },
        },
      },
    });

    expect(result.status).toBe("action_required");
    expect(
      result.permissions.find(({ permission }) => permission === "pull_requests")
    ).toMatchObject({
      state: "insufficient",
      requiredLevel: "write",
      actualLevel: "read",
      pendingApproval: true,
    });
  });

  it("compares the App when its installation does not exist and says so", () => {
    const result = report({
      outcome: {
        ok: true,
        snapshot: snapshot({
          installation: null,
          otherInstallations: [{ id: "9", accountLogin: "other-org" }],
        }),
      },
    });

    expect(result).toMatchObject({ status: "action_required", comparedAgainst: "app" });
    const problem = result.problems.find(({ code }) => code === "installation_not_found");
    expect(problem?.severity).toBe("error");
    expect(problem?.message).toContain("777");
    expect(problem?.message).toContain("other-org (9)");
  });

  it("does not claim the App has no installations when the listing failed", () => {
    const result = report({
      outcome: {
        ok: true,
        snapshot: snapshot({ installation: null, otherInstallations: null }),
      },
    });

    const notFound = result.problems.find(({ code }) => code === "installation_not_found");
    expect(notFound?.message).toContain("could not be listed");
    expect(notFound?.message).not.toContain("no installations");
    expect(result.problems.map(({ code }) => code)).toContain("github_read_incomplete");
  });

  it("reports a suspended installation", () => {
    const base = snapshot();
    const result = report({
      outcome: {
        ok: true,
        snapshot: {
          ...base,
          installation: { ...base.installation!, suspendedAt: "2026-12-01T00:00:00Z" },
        },
      },
    });

    expect(result.status).toBe("action_required");
    expect(result.installation).toMatchObject({ suspended: true });
    expect(result.problems).toEqual([
      expect.objectContaining({ code: "installation_suspended", severity: "error" }),
    ]);
  });

  describe("repository selection", () => {
    const selected = () => {
      const base = snapshot();
      return {
        ...base,
        installation: { ...base.installation!, repositorySelection: "selected" as const },
      };
    };

    it("notes a limited selection without failing the check", () => {
      const result = report({ outcome: { ok: true, snapshot: selected() } });

      expect(result.status).toBe("ok");
      expect(result.problems).toEqual([
        expect.objectContaining({ code: "repository_selection_limited", severity: "info" }),
      ]);
    });

    it("warns about configured repositories the installation cannot reach", () => {
      const result = report({
        outcome: { ok: true, snapshot: selected() },
        usageSources: sources({
          global: { enabledRepos: ["acme/web", "acme/private"] },
          repoOverrides: [{ repo: "Acme/Other", settings: {} }],
        }),
        accessibleRepositories: new Set(["acme/web"]),
      });

      expect(result.status).toBe("warnings");
      expect(result.problems.find(({ code }) => code === "repositories_not_accessible")).toEqual({
        code: "repositories_not_accessible",
        severity: "warning",
        message: expect.stringContaining("acme/other, acme/private"),
      });
      expect(
        result.problems.find(({ code }) => code === "repositories_not_accessible")?.message
      ).toContain("not in the cached repository list");
    });

    it("does not guess when the repository list is unknown", () => {
      const result = report({
        outcome: { ok: true, snapshot: selected() },
        usageSources: sources({ global: { enabledRepos: ["acme/web"] } }),
      });

      expect(result.problems.map(({ code }) => code)).toEqual(["repository_selection_limited"]);
    });
  });

  describe("webhook", () => {
    const noWebhook = () => snapshot({ webhook: { url: null } });

    it("drops webhook-only items and notes it when the bot is not in use", () => {
      const result = report({ outcome: { ok: true, snapshot: noWebhook() } });

      expect(result.events).toEqual([]);
      expect(result.status).toBe("ok");
      expect(result.problems).toEqual([
        expect.objectContaining({ code: "webhook_not_configured", severity: "info" }),
      ]);
    });

    it("fails the check when a feature that needs webhooks is in use", () => {
      const result = report({
        outcome: { ok: true, snapshot: noWebhook() },
        usageSources: sources({ global: autofixOn }),
      });

      expect(result.status).toBe("action_required");
      expect(result.problems).toEqual([
        expect.objectContaining({ code: "webhook_not_configured", severity: "error" }),
      ]);
      // Nothing is delivered without a webhook, so event rows would only restate the error.
      expect(result.events).toEqual([]);
    });

    it("warns about failing deliveries", () => {
      const result = report({
        outcome: {
          ok: true,
          snapshot: snapshot({
            deliveries: {
              checked: 10,
              failed: 2,
              failures: [
                {
                  event: "pull_request_review",
                  action: "submitted",
                  statusCode: 401,
                  deliveredAt: "2026-12-17T09:00:00Z",
                },
              ],
            },
          }),
        },
      });

      expect(result.status).toBe("warnings");
      expect(result.problems).toEqual([
        {
          code: "webhook_reliability",
          severity: "warning",
          title: "Webhook Reliability",
          message: expect.stringContaining("2 of 10 webhook deliveries failed"),
        },
      ]);
      expect(result.problems[0].message).toContain("pull_request_review.submitted answered 401");
    });

    it("reports a secret problem when every delivery failed", () => {
      const result = report({
        outcome: {
          ok: true,
          snapshot: snapshot({
            deliveries: {
              checked: 3,
              failed: 3,
              failures: [
                {
                  event: "pull_request",
                  action: "opened",
                  statusCode: 401,
                  deliveredAt: "2026-12-17T09:00:00Z",
                },
              ],
            },
          }),
        },
      });

      expect(result.status).toBe("action_required");
      expect(result.problems).toEqual([
        expect.objectContaining({
          code: "webhook_deliveries_failing",
          severity: "error",
          title: "Webhook Secret",
          message: expect.stringContaining("GITHUB_WEBHOOK_SECRET"),
        }),
      ]);
    });

    it("compares the App when only the installation could not be read", () => {
      const result = report({
        outcome: {
          ok: true,
          snapshot: snapshot({ installation: null, installationUnreadable: true }),
        },
      });

      expect(result.comparedAgainst).toBe("app");
      expect(result.problems.map(({ code }) => code)).toEqual(["github_read_incomplete"]);
      expect(result.problems[0].message).toContain("the installation");
    });

    it("says what could not be read instead of reporting a clean check", () => {
      const result = report({
        outcome: { ok: true, snapshot: snapshot({ webhook: null, deliveries: null }) },
      });

      expect(result.status).toBe("warnings");
      expect(result.problems).toEqual([
        {
          code: "github_read_incomplete",
          severity: "warning",
          message: expect.stringContaining("the webhook configuration, recent webhook deliveries"),
        },
      ]);
    });

    it("treats an unreadable webhook as configured", () => {
      const result = report({ outcome: { ok: true, snapshot: snapshot({ webhook: null }) } });

      expect(result.webhook).toBeNull();
      expect(result.events.length).toBeGreaterThan(0);
    });
  });

  describe("allowed review bots", () => {
    const withBots = (allowedReviewBots: string[], reviewsEnabled = true) =>
      sources({
        global: { defaults: { autofix: { enabled: true, reviewsEnabled, allowedReviewBots } } },
      });

    it("warns about an entry the REST API login can never equal", () => {
      const result = report({
        usageSources: withBots(["copilot", "coderabbitai[bot]", "Copilot-Pull-Request-Reviewer"]),
      });

      expect(result.status).toBe("warnings");
      const problem = result.problems.find(({ code }) => code === "review_bot_login_format");
      expect(problem?.message).toContain("copilot-pull-request-reviewer[bot]");
      expect(problem?.message).toContain("copilot, Copilot-Pull-Request-Reviewer.");
      expect(problem?.message).not.toContain("coderabbitai");
    });

    it("accepts well-formed logins regardless of case", () => {
      expect(
        report({ usageSources: withBots(["copilot-pull-request-reviewer[bot]", "Bot[BOT]"]) })
          .problems
      ).toEqual([]);
    });

    it("stays quiet when reviews are off", () => {
      expect(report({ usageSources: withBots(["copilot"], false) }).problems).toEqual([]);
    });

    it("ignores a global list that every allowlisted repository overrides away", () => {
      const result = report({
        usageSources: sources({
          global: {
            enabledRepos: ["acme/web"],
            defaults: { autofix: { enabled: true, allowedReviewBots: ["copilot"] } },
          },
          repoOverrides: [{ repo: "acme/web", settings: { autofix: { enabled: false } } }],
        }),
      });

      expect(result.problems).toEqual([]);
      expect(result.events.find(({ event }) => event === "pull_request_review")?.severity).toBe(
        "recommended"
      );
    });

    it("also covers repository overrides", () => {
      const result = report({
        usageSources: sources({
          repoOverrides: [
            {
              repo: "acme/web",
              settings: { autofix: { enabled: true, allowedReviewBots: ["copilot"] } },
            },
          ],
        }),
      });

      expect(result.problems.map(({ code }) => code)).toEqual(["review_bot_login_format"]);
    });
  });

  it("flags unreadable settings instead of guessing", () => {
    const result = report({ usageSources: null });

    expect(result.problems).toEqual([expect.objectContaining({ code: "usage_unavailable" })]);
    expect(result.status).toBe("warnings");
  });

  describe("failures", () => {
    it.each([
      [{ kind: "credentials_missing" }, "credentials_missing", "GITHUB_APP_PRIVATE_KEY"],
      [{ kind: "private_key_invalid" }, "private_key_invalid", "PKCS#8"],
      [{ kind: "authentication_failed" }, "app_authentication_failed", "GITHUB_APP_ID"],
      [
        { kind: "rate_limited", resetAt: "2026-12-17T10:30:00.000Z" },
        "rate_limited",
        "2026-12-17T10:30:00.000Z",
      ],
      [{ kind: "rate_limited", resetAt: null }, "rate_limited", "few minutes"],
      [{ kind: "unreachable" }, "github_unreachable", "could not reach"],
      [{ kind: "github_error", status: 503 }, "github_error", "503"],
      [{ kind: "github_error", status: null }, "github_error", "could not read"],
    ] as const)("explains %o", (failure, code, text) => {
      const result = report({ outcome: { ok: false, failure } });

      expect(result).toMatchObject({
        status: "unavailable",
        comparedAgainst: null,
        app: null,
        installation: null,
        webhook: null,
        events: [],
        permissions: [],
      });
      expect(result.problems).toEqual([
        { code, severity: "error", message: expect.stringContaining(text) },
      ]);
    });
  });

  it("links only to github.com installation pages", () => {
    const base = snapshot();
    const result = report({
      outcome: {
        ok: true,
        snapshot: {
          ...base,
          installation: { ...base.installation!, htmlUrl: "https://evil.example/installations/1" },
        },
      },
    });

    expect(result.installation?.settingsUrl).toBeNull();
  });
});
