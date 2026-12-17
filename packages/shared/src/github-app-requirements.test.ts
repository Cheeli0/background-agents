import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  GITHUB_APP_EVENT_REQUIREMENTS,
  GITHUB_APP_FEATURE_IDS,
  GITHUB_APP_PERMISSION_REQUIREMENTS,
  GITHUB_PERMISSION_LEVELS,
  evaluateGitHubAppRequirements,
  githubAppFeatureSeverity,
  githubPermissionSatisfies,
  type GitHubAppGrant,
  type GitHubAppUsage,
  type GitHubPermissionLevel,
} from "./github-app-requirements";

const IDLE: GitHubAppUsage = {
  webhookConfigured: true,
  autofixReviews: false,
  autofixPrComments: false,
  automationEvents: [],
  commitStatusAutomations: false,
};

const FULL_GRANT: GitHubAppGrant = {
  events: GITHUB_APP_EVENT_REQUIREMENTS.map(({ event }) => event),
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

function without(grant: GitHubAppGrant, event: string): GitHubAppGrant {
  return { ...grant, events: grant.events.filter((candidate) => candidate !== event) };
}

function event(results: ReturnType<typeof evaluateGitHubAppRequirements>, name: string) {
  return results.events.find((result) => result.event === name);
}

function permission(results: ReturnType<typeof evaluateGitHubAppRequirements>, name: string) {
  return results.permissions.find((result) => result.permission === name);
}

describe("githubPermissionSatisfies", () => {
  it.each([
    ["read", "read", true],
    ["write", "read", true],
    ["admin", "write", true],
    ["read", "write", false],
    ["write", "admin", false],
    [undefined, "read", false],
    ["none", "read", false],
  ] as const)("grants %s against required %s: %s", (actual, required, expected) => {
    expect(githubPermissionSatisfies(actual, required)).toBe(expected);
  });
});

describe("requirement catalogue", () => {
  it("names a feature and an effect for every use", () => {
    for (const requirement of [
      ...GITHUB_APP_EVENT_REQUIREMENTS,
      ...GITHUB_APP_PERMISSION_REQUIREMENTS,
    ]) {
      expect(requirement.uses.length).toBeGreaterThan(0);
      for (const use of requirement.uses) {
        expect(GITHUB_APP_FEATURE_IDS).toContain(use.feature);
        expect(use.effect.length).toBeGreaterThan(0);
      }
    }
  });

  it("needs pull_request_review only for Autofix reviews", () => {
    const review = GITHUB_APP_EVENT_REQUIREMENTS.find(
      ({ event }) => event === "pull_request_review"
    );
    expect(review?.uses.map(({ feature }) => feature)).toEqual(["autofix_reviews"]);
    const reviewComment = GITHUB_APP_EVENT_REQUIREMENTS.find(
      ({ event }) => event === "pull_request_review_comment"
    );
    expect(reviewComment?.uses.map(({ feature }) => feature)).toEqual(["github_bot"]);
  });
});

describe("githubAppFeatureSeverity", () => {
  it("always requires repository access", () => {
    expect(
      githubAppFeatureSeverity("repository_access", { ...IDLE, webhookConfigured: false })
    ).toBe("required");
  });

  it("requires an opt-in feature once it is in use and recommends it before", () => {
    expect(githubAppFeatureSeverity("autofix_reviews", IDLE)).toBe("recommended");
    expect(githubAppFeatureSeverity("autofix_reviews", { ...IDLE, autofixReviews: true })).toBe(
      "required"
    );
    expect(githubAppFeatureSeverity("workflow_run_automations", IDLE)).toBe("recommended");
    expect(
      githubAppFeatureSeverity("workflow_run_automations", {
        ...IDLE,
        automationEvents: ["workflow_run"],
      })
    ).toBe("required");
  });

  it("drops webhook-only features when the webhook is not configured", () => {
    const off = { ...IDLE, webhookConfigured: false };
    expect(githubAppFeatureSeverity("github_bot", off)).toBeNull();
    expect(githubAppFeatureSeverity("autofix_reviews", off)).toBeNull();
    // Autofix in use still has nothing to react to; the missing URL is reported on its own.
    expect(
      githubAppFeatureSeverity("autofix_reviews", { ...off, autofixReviews: true })
    ).toBeNull();
    expect(
      githubAppFeatureSeverity("autofix_pr_comments", { ...off, autofixPrComments: true })
    ).toBeNull();
    expect(
      githubAppFeatureSeverity("workflow_run_automations", {
        ...off,
        automationEvents: ["workflow_run"],
      })
    ).toBeNull();
  });

  it("treats an unreadable webhook as configured", () => {
    expect(githubAppFeatureSeverity("github_bot", { ...IDLE, webhookConfigured: null })).toBe(
      "required"
    );
  });

  it("applies pull request comment Autofix and commit statuses only when in use", () => {
    expect(githubAppFeatureSeverity("autofix_pr_comments", IDLE)).toBeNull();
    expect(githubAppFeatureSeverity("commit_status_automations", IDLE)).toBeNull();
    expect(
      githubAppFeatureSeverity("commit_status_automations", {
        ...IDLE,
        commitStatusAutomations: true,
      })
    ).toBe("required");
  });
});

describe("evaluateGitHubAppRequirements", () => {
  it("reports everything satisfied for a fully granted installation", () => {
    const results = evaluateGitHubAppRequirements(
      { ...IDLE, autofixReviews: true },
      { app: FULL_GRANT, installation: FULL_GRANT }
    );

    expect([...results.events, ...results.permissions].map(({ state }) => state)).not.toContain(
      "missing"
    );
    expect(results.events.every(({ state }) => state === "ok")).toBe(true);
    expect(results.permissions.every(({ state }) => state === "ok")).toBe(true);
  });

  it("requires pull_request_review when Autofix reviews are on and names the effect", () => {
    const installation = without(FULL_GRANT, "pull_request_review");
    const results = evaluateGitHubAppRequirements(
      { ...IDLE, autofixReviews: true },
      { app: installation, installation }
    );

    expect(event(results, "pull_request_review")).toMatchObject({
      label: "Pull request reviews",
      severity: "required",
      state: "missing",
      pendingApproval: false,
      uses: [{ feature: "autofix_reviews", effect: expect.stringContaining("Copilot") }],
    });
  });

  it("only recommends pull_request_review while Autofix reviews are off", () => {
    const installation = without(FULL_GRANT, "pull_request_review");
    const results = evaluateGitHubAppRequirements(IDLE, { app: installation, installation });

    expect(event(results, "pull_request_review")).toMatchObject({
      severity: "recommended",
      state: "missing",
    });
  });

  it("omits events whose feature does not apply", () => {
    const results = evaluateGitHubAppRequirements(
      { ...IDLE, webhookConfigured: false },
      { app: FULL_GRANT }
    );

    expect(results.events).toEqual([]);
    expect(results.permissions.map(({ permission: key }) => key).sort()).toEqual([
      "contents",
      "metadata",
      "pull_requests",
    ]);
  });

  it("compares permission levels and distinguishes insufficient from missing", () => {
    const installation: GitHubAppGrant = {
      ...FULL_GRANT,
      permissions: { contents: "read", metadata: "read" },
    };
    const results = evaluateGitHubAppRequirements(IDLE, { app: installation, installation });

    expect(permission(results, "contents")).toMatchObject({
      state: "insufficient",
      requiredLevel: "write",
      actualLevel: "read",
    });
    expect(permission(results, "pull_requests")).toMatchObject({
      state: "missing",
      requiredLevel: "write",
      actualLevel: null,
    });
    expect(permission(results, "metadata")).toMatchObject({ state: "ok", actualLevel: "read" });
  });

  it("accepts a higher level than required", () => {
    const installation: GitHubAppGrant = {
      ...FULL_GRANT,
      permissions: { ...FULL_GRANT.permissions, contents: "admin" },
    };

    expect(
      permission(
        evaluateGitHubAppRequirements(IDLE, { app: installation, installation }),
        "contents"
      )?.state
    ).toBe("ok");
  });

  it("marks an item pending when the App declares it but the installation has not accepted it", () => {
    const installation: GitHubAppGrant = {
      events: FULL_GRANT.events.filter((name) => name !== "workflow_run"),
      permissions: { ...FULL_GRANT.permissions, actions: undefined },
    };
    const results = evaluateGitHubAppRequirements(
      { ...IDLE, automationEvents: ["workflow_run"] },
      { app: FULL_GRANT, installation }
    );

    expect(event(results, "workflow_run")).toMatchObject({
      state: "missing",
      pendingApproval: true,
    });
    expect(permission(results, "actions")).toMatchObject({
      state: "missing",
      pendingApproval: true,
    });
  });

  it("is not pending when the App itself lacks the item", () => {
    const grant = without(FULL_GRANT, "check_suite");
    const results = evaluateGitHubAppRequirements(IDLE, { app: grant, installation: grant });

    expect(event(results, "check_suite")).toMatchObject({
      state: "missing",
      pendingApproval: false,
    });
  });

  it("falls back to the App's grant when no installation is known", () => {
    const app = without(FULL_GRANT, "issues");
    const results = evaluateGitHubAppRequirements(IDLE, { app });

    expect(event(results, "issues")).toMatchObject({ state: "missing", pendingApproval: false });
    expect(event(results, "pull_request")?.state).toBe("ok");
  });

  it("requires Issues read for issue_comment and reports Issues write as its own recommendation", () => {
    const evaluate = (level: string | undefined) => {
      const installation: GitHubAppGrant = {
        ...FULL_GRANT,
        permissions: { ...FULL_GRANT.permissions, issues: level },
      };
      return evaluateGitHubAppRequirements(IDLE, {
        app: installation,
        installation,
      }).permissions.filter(({ permission: name }) => name === "issues");
    };

    expect(evaluate(undefined)).toMatchObject([
      { severity: "required", requiredLevel: "read", state: "missing" },
      { severity: "recommended", requiredLevel: "write", state: "missing" },
    ]);
    // Granting read clears the requirement but not the recommendation.
    expect(evaluate("read")).toMatchObject([
      { severity: "required", requiredLevel: "read", state: "ok" },
      {
        severity: "recommended",
        requiredLevel: "write",
        state: "insufficient",
        actualLevel: "read",
      },
    ]);
    expect(evaluate("write")).toMatchObject([
      { severity: "required", state: "ok" },
      { severity: "recommended", state: "ok" },
    ]);
    // The write row lists only what write adds.
    expect(evaluate("read")[1].uses.map(({ effect }) => effect)).toEqual([
      expect.stringContaining("acknowledgement comments"),
    ]);
  });

  it("omits the Autofix pull request comment rows when the App has no webhook", () => {
    const installation: GitHubAppGrant = {
      ...FULL_GRANT,
      events: [],
      permissions: { ...FULL_GRANT.permissions, issues: undefined },
    };
    const results = evaluateGitHubAppRequirements(
      { ...IDLE, webhookConfigured: false, autofixPrComments: true },
      { app: installation, installation }
    );

    expect(results.events).toEqual([]);
    expect(permission(results, "issues")).toBeUndefined();
  });

  it("requires the commit status permission once an automation reports statuses", () => {
    const installation: GitHubAppGrant = {
      ...FULL_GRANT,
      permissions: { ...FULL_GRANT.permissions, statuses: undefined },
    };
    const idle = evaluateGitHubAppRequirements(IDLE, { app: installation, installation });
    const inUse = evaluateGitHubAppRequirements(
      { ...IDLE, commitStatusAutomations: true },
      { app: installation, installation }
    );

    expect(permission(idle, "statuses")?.severity).toBe("recommended");
    expect(permission(inUse, "statuses")).toMatchObject({ severity: "required", state: "missing" });
  });
});

describe("setup guide", () => {
  const guide = readFileSync(new URL("../../../docs/GETTING_STARTED.md", import.meta.url), "utf8");
  const section = (start: string, end: string) =>
    guide.slice(guide.indexOf(start), guide.indexOf(end, guide.indexOf(start)));
  // The guide wraps lines, so a permission name can span one.
  const flatten = (text: string) => text.replace(/\s+/g, " ");

  it("lists every required event under Subscribe to events", () => {
    const events = section("4. Under **Subscribe to events**", "5. Click **Save changes**");
    const listed = [...events.matchAll(/^\s+- \*\*([^*]+)\*\*/gm)].map((match) => match[1]);

    expect(listed.sort()).toEqual(GITHUB_APP_EVENT_REQUIREMENTS.map(({ label }) => label).sort());
  });

  it("lists every required permission with its level in Create GitHub App", () => {
    const permissions = flatten(section("5. Set **Repository permissions**", "6. If using"));
    const levels = { read: "Read-only", write: "Read & Write", admin: "Admin" } as const;

    for (const requirement of GITHUB_APP_PERMISSION_REQUIREMENTS) {
      const level = requirement.uses.reduce<GitHubPermissionLevel>(
        (highest, use) =>
          GITHUB_PERMISSION_LEVELS.indexOf(use.level) > GITHUB_PERMISSION_LEVELS.indexOf(highest)
            ? use.level
            : highest,
        "read"
      );
      expect(permissions, requirement.label).toContain(
        `${requirement.label}: **${levels[level]}**`
      );
    }
  });
});
