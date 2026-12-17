// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import type { GitHubAppConfigurationReport } from "@open-inspect/shared/types/github-app-configuration";
import { GitHubAppConfigurationCheck } from "./github-app-configuration-check";

const authorization = vi.hoisted(() => ({ canManage: true }));
vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    hasPermission: (permission: string) =>
      permission === "integrations.manage" ? authorization.canManage : false,
  }),
}));

expect.extend(matchers);

const fetchMock = vi.fn();
const APP_PERMISSIONS_URL = "https://github.com/organizations/acme/settings/apps/oi/permissions";

function report(
  overrides: Partial<GitHubAppConfigurationReport> = {}
): GitHubAppConfigurationReport {
  return {
    checkedAt: "2026-12-17T10:00:00.000Z",
    status: "ok",
    comparedAgainst: "installation",
    app: {
      id: "1",
      slug: "oi",
      name: "Open-Inspect",
      owner: { login: "acme", type: "Organization" },
      htmlUrl: "https://github.com/apps/oi",
      iconUrl: "https://avatars.githubusercontent.com/in/1?s=80",
      settingsUrl: "https://github.com/organizations/acme/settings/apps/oi",
      permissionsUrl: APP_PERMISSIONS_URL,
    },
    installation: {
      id: "777",
      accountLogin: "acme",
      accountType: "Organization",
      repositorySelection: "all",
      suspended: false,
      suspendedAt: null,
      settingsUrl: "https://github.com/organizations/acme/settings/installations/777",
    },
    webhook: { url: "https://bot.example/webhooks/github", recentDeliveries: null },
    events: [],
    permissions: [],
    problems: [],
    ...overrides,
  };
}

const missingReviewEvent = {
  event: "pull_request_review",
  label: "Pull request reviews",
  severity: "required" as const,
  state: "missing" as const,
  pendingApproval: false,
  uses: [
    {
      feature: "autofix_reviews" as const,
      effect:
        "Autofix never receives submitted reviews, including reviews from bots such as Copilot.",
    },
  ],
};

function respondWith(body: unknown, status = 200) {
  fetchMock.mockResolvedValue({ ok: status < 400, status, json: async () => body } as Response);
}

/** The App is read on load; this waits for that, then asks for the findings. */
async function runCheck() {
  const button = await screen.findByRole("button", { name: "Check App configuration" });
  fetchMock.mockClear();
  await userEvent.click(button);
}

beforeEach(() => {
  vi.resetAllMocks();
  authorization.canManage = true;
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("GitHubAppConfigurationCheck", () => {
  it("lists the connected App on load, and shows findings only once a check is run", async () => {
    respondWith(report());
    render(<GitHubAppConfigurationCheck />);

    expect(await screen.findByRole("link", { name: "Open-Inspect" })).toHaveAttribute(
      "href",
      "https://github.com/apps/oi"
    );
    expect(screen.getByText("App ID").nextElementSibling).toHaveTextContent("1");
    expect(screen.getByText("Organization acme")).toBeInTheDocument();
    expect(screen.getByText(/on acme \(Organization\)/)).toBeInTheDocument();
    expect(screen.getByText("All repositories")).toBeInTheDocument();
    expect(document.querySelector("img")).toHaveAttribute(
      "src",
      "https://avatars.githubusercontent.com/in/1?s=80"
    );
    expect(screen.queryByText(/configured correctly/)).not.toBeInTheDocument();
  });

  it("posts to the BFF without a body when a check is run", async () => {
    respondWith(report());
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integrations/github/app-configuration/check",
      expect.objectContaining({ method: "POST" })
    );
    expect(fetchMock.mock.calls[0][1].body).toBeUndefined();
    expect(
      await screen.findByText("✅ The GitHub App is configured correctly.")
    ).toBeInTheDocument();
  });

  it("does not read the App for a viewer who cannot manage integrations", () => {
    authorization.canManage = false;
    render(<GitHubAppConfigurationCheck />);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explains on load when the App cannot be read", async () => {
    respondWith(
      report({
        status: "unavailable",
        app: null,
        installation: null,
        webhook: null,
        comparedAgainst: null,
        problems: [{ code: "credentials_missing", severity: "error", message: "No credentials." }],
      })
    );
    render(<GitHubAppConfigurationCheck />);

    expect(await screen.findByText("No credentials.")).toBeInTheDocument();
  });

  it("lists a missing required event with what breaks and a link to fix it", async () => {
    respondWith(report({ status: "action_required", events: [missingReviewEvent] }));
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    expect(await screen.findByText("❌ 1 issue found")).toBeInTheDocument();
    const required = screen.getByRole("heading", { name: "Required" }).parentElement!;
    expect(within(required).getByText(/Pull request reviews event/)).toBeInTheDocument();
    expect(within(required).getByText(/Not subscribed/)).toBeInTheDocument();
    expect(within(required).getByText(/Autofix for reviews:/)).toBeInTheDocument();
    expect(
      within(required).getByText(/including reviews from bots such as Copilot/)
    ).toBeInTheDocument();
    const link = screen.getByRole("link", { name: /Permissions & events page/ });
    expect(link).toHaveAttribute("href", APP_PERMISSIONS_URL);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("describes permission levels and separates recommended from required", async () => {
    respondWith(
      report({
        status: "action_required",
        permissions: [
          {
            permission: "pull_requests",
            label: "Pull requests",
            severity: "required",
            state: "insufficient",
            requiredLevel: "write",
            actualLevel: "read",
            pendingApproval: false,
            uses: [{ feature: "repository_access", effect: "Sessions cannot open pull requests." }],
          },
          {
            permission: "statuses",
            label: "Commit statuses",
            severity: "recommended",
            state: "missing",
            requiredLevel: "write",
            actualLevel: null,
            pendingApproval: false,
            uses: [{ feature: "github_bot", effect: "No review status is reported." }],
          },
        ],
      })
    );
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    const required = (await screen.findByRole("heading", { name: "Required" })).parentElement!;
    expect(
      within(required).getByText(/Needs Read & write, currently Read-only/)
    ).toBeInTheDocument();
    const recommended = screen.getByRole("heading", { name: "Recommended" }).parentElement!;
    expect(within(recommended).getByText(/Not granted \(needs Read & write\)/)).toBeInTheDocument();
    expect(within(required).queryByText(/Commit statuses/)).not.toBeInTheDocument();
  });

  it("points an update awaiting approval at the installation", async () => {
    respondWith(
      report({
        status: "action_required",
        events: [{ ...missingReviewEvent, pendingApproval: true }],
      })
    );
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    expect(await screen.findByText(/has not approved the update yet/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "review the installation" })).toHaveAttribute(
      "href",
      "https://github.com/organizations/acme/settings/installations/777"
    );
  });

  it("falls back to plain instructions when the App's settings URL is unknown", async () => {
    respondWith(
      report({
        status: "action_required",
        app: null,
        events: [missingReviewEvent],
      })
    );
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    expect(await screen.findByText(/open your App in GitHub/)).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("shows installation and credential problems", async () => {
    respondWith(
      report({
        status: "unavailable",
        app: null,
        installation: null,
        webhook: null,
        comparedAgainst: null,
        problems: [
          {
            code: "private_key_invalid",
            severity: "error",
            message: "The GitHub App private key could not be used. It must be PKCS#8.",
          },
        ],
      })
    );
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    expect(await screen.findByText(/could not be checked/)).toBeInTheDocument();
    expect(screen.getAllByText(/must be PKCS#8/).length).toBeGreaterThan(0);
  });

  it("warns about review bot logins and counts passing checks", async () => {
    respondWith(
      report({
        status: "warnings",
        events: [{ ...missingReviewEvent, state: "ok" }],
        problems: [
          {
            code: "review_bot_login_format",
            severity: "warning",
            message: 'Use "copilot-pull-request-reviewer[bot]", not "copilot".',
          },
        ],
      })
    );
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    expect(await screen.findByText(/not "copilot"/)).toBeInTheDocument();
    expect(screen.getByText(/1 issue found/)).toBeInTheDocument();
    expect(screen.getByText("1 check passed")).toBeInTheDocument();
    const passed = screen.getByRole("img", { name: "Passed" });
    expect(passed).toHaveTextContent("✅");
  });

  it("frames partly failing webhook deliveries as a warning recommendation", async () => {
    respondWith(
      report({
        status: "warnings",
        problems: [
          {
            code: "webhook_reliability",
            severity: "warning",
            title: "Webhook Reliability",
            message: "1 of 50 webhook deliveries failed (most recent: push answered 500).",
          },
        ],
      })
    );
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    const recommended = (await screen.findByRole("heading", { name: "Recommended" }))
      .parentElement!;
    const card = within(recommended)
      .getByText(/Webhook Reliability:/)
      .closest("li")!;
    expect(card).toHaveTextContent("1 of 50 webhook deliveries failed");
    expect(card).toHaveClass("text-warning");
    expect(within(card).getByRole("img", { name: "Warning" })).toHaveTextContent("⚠️");
    expect(screen.getByText(/1 issue found/)).toBeInTheDocument();
  });

  it.each([
    [{ error: "Forbidden" }, 403, "Forbidden"],
    [{ unexpected: true }, 200, "The control plane returned a report this page could not read."],
    [null, 500, "The GitHub App configuration check failed."],
  ])("explains a failed request (%o, %i)", async (body, status, message) => {
    respondWith(body, status);
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it("explains a network failure and re-enables the button", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    render(<GitHubAppConfigurationCheck />);

    await runCheck();

    expect(
      await screen.findByText("The GitHub App configuration check failed.")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check App configuration" })).toBeEnabled();
  });

  it("disables the check without integrations.manage", () => {
    authorization.canManage = false;
    render(<GitHubAppConfigurationCheck />);

    expect(screen.getByRole("button", { name: "Check App configuration" })).toBeDisabled();
    expect(screen.getByText(/Managing integrations is required/)).toBeInTheDocument();
  });
});
