"use client";

import { useEffect, useState, type ReactNode } from "react";
import {
  GITHUB_APP_FEATURE_LABELS,
  type GitHubPermissionLevel,
} from "@open-inspect/shared/github-app-requirements";
import {
  githubAppConfigurationReportSchema,
  type GitHubAppConfigurationReport,
} from "@open-inspect/shared/types/github-app-configuration";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { Button } from "@/components/ui/button";
import { IntegrationSettingsMessage } from "./integration-settings-section";

const CHECK_URL = "/api/integrations/github/app-configuration/check";

const LEVEL_LABELS: Record<GitHubPermissionLevel, string> = {
  read: "Read-only",
  write: "Read & write",
  admin: "Admin",
};

const REPOSITORY_SELECTION_LABELS = {
  all: "All repositories",
  selected: "Selected repositories",
} as const;

function summarize(status: GitHubAppConfigurationReport["status"], issueCount: number): string {
  switch (status) {
    case "ok":
      return "The GitHub App is configured correctly.";
    case "unavailable":
      return "The GitHub App could not be checked.";
    default:
      return `${issueCount} ${issueCount === 1 ? "issue" : "issues"} found`;
  }
}

type Problem = GitHubAppConfigurationReport["problems"][number];

type Item =
  | (GitHubAppConfigurationReport["events"][number] & { kind: "event" })
  | (GitHubAppConfigurationReport["permissions"][number] & { kind: "permission" });

function describeItem(item: Item): { name: string; state: string } {
  if (item.kind === "event") {
    return {
      name: `${item.label} event`,
      state: item.state === "ok" ? "Subscribed" : "Not subscribed",
    };
  }
  const state =
    item.state === "ok"
      ? `${LEVEL_LABELS[item.actualLevel ?? item.requiredLevel]}`
      : item.state === "missing"
        ? `Not granted (needs ${LEVEL_LABELS[item.requiredLevel]})`
        : `Needs ${LEVEL_LABELS[item.requiredLevel]}, currently ${LEVEL_LABELS[item.actualLevel!]}`;
  return { name: `${item.label} permission`, state };
}

function ExternalLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent hover:underline"
    >
      {children}
    </a>
  );
}

const TONES = {
  error: { icon: "❌", label: "Required", card: "border-destructive/20 bg-destructive-muted" },
  warning: { icon: "⚠️", label: "Recommended", card: "border-warning/20 bg-warning-muted" },
} as const;

function itemKey(item: Item) {
  return `${item.kind}:${item.kind === "event" ? item.event : item.permission}:${item.severity}`;
}

/** An icon that carries its meaning in text for assistive technology. */
function StatusIcon({ icon, label }: { icon: string; label: string }) {
  return (
    <span role="img" aria-label={label} className="mr-2">
      {icon}
    </span>
  );
}

function ProblemCard({ problem, tone }: { problem: Problem; tone: keyof typeof TONES }) {
  const { icon, label, card } = TONES[tone];
  return (
    <li
      className={`rounded-sm border px-4 py-3 text-sm ${card} ${
        tone === "error" ? "text-destructive" : "text-warning"
      }`}
    >
      <StatusIcon icon={icon} label={tone === "error" ? "Error" : "Warning"} />
      {problem.title && <span className="font-medium">{problem.title}: </span>}
      {problem.message}
      <span className="sr-only"> ({label})</span>
    </li>
  );
}

function ItemCard({ item, tone }: { item: Item; tone: keyof typeof TONES }) {
  const { name, state } = describeItem(item);
  const { icon, card } = TONES[tone];
  return (
    <li className={`rounded-sm border px-4 py-3 text-sm ${card}`}>
      <p className="font-medium text-foreground">
        <StatusIcon icon={icon} label={tone === "error" ? "Required" : "Recommended"} />
        {name}: <span className="font-normal">{state}</span>
      </p>
      <ul className="mt-1 list-disc pl-5 text-muted-foreground">
        {item.uses.map((use) => (
          <li key={use.feature}>
            <span className="text-foreground">{GITHUB_APP_FEATURE_LABELS[use.feature]}:</span>{" "}
            {use.effect}
          </li>
        ))}
      </ul>
      {item.pendingApproval && (
        <p className="mt-2 text-warning">
          The App already requests this, but the installation owner has not approved the update yet.
        </p>
      )}
    </li>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mb-4">
      <h4 className="mb-2 text-sm font-medium text-foreground">{title}</h4>
      <ul className="space-y-3">{children}</ul>
    </div>
  );
}

function ReportView({ report }: { report: GitHubAppConfigurationReport }) {
  const items: Item[] = [
    ...report.events.map((event) => ({ ...event, kind: "event" as const })),
    ...report.permissions.map((permission) => ({ ...permission, kind: "permission" as const })),
  ];
  const unmet = items.filter((item) => item.state !== "ok");
  const required = unmet.filter((item) => item.severity === "required");
  const recommended = unmet.filter((item) => item.severity === "recommended");
  const passing = items.filter((item) => item.state === "ok");
  const errors = report.problems.filter(({ severity }) => severity === "error");
  const warnings = report.problems.filter(({ severity }) => severity === "warning");
  const notes = report.problems.filter(({ severity }) => severity === "info");
  const issueCount = unmet.length + errors.length + warnings.length;
  const pendingApproval = unmet.some((item) => item.pendingApproval);
  const fixUrl = report.app?.permissionsUrl ?? report.app?.settingsUrl ?? null;
  const summary = summarize(report.status, issueCount);

  return (
    <div aria-live="polite">
      {report.status === "ok" ? (
        <IntegrationSettingsMessage tone="success" text={`✅ ${summary}`} />
      ) : report.status === "warnings" ? (
        <p className="mb-4 rounded-sm border border-warning/20 bg-warning-muted px-4 py-3 text-sm text-warning">
          <StatusIcon icon="⚠️" label="Warning" />
          {summary}
        </p>
      ) : (
        <IntegrationSettingsMessage tone="error" text={`❌ ${summary}`} />
      )}

      {errors.length > 0 && (
        <ul className="mb-4 space-y-3">
          {errors.map((problem) => (
            <ProblemCard key={problem.code} problem={problem} tone="error" />
          ))}
        </ul>
      )}

      {required.length > 0 && (
        <Group title="Required">
          {required.map((item) => (
            <ItemCard key={itemKey(item)} item={item} tone="error" />
          ))}
        </Group>
      )}

      {(warnings.length > 0 || recommended.length > 0) && (
        <Group title="Recommended">
          {warnings.map((problem) => (
            <ProblemCard key={problem.code} problem={problem} tone="warning" />
          ))}
          {recommended.map((item) => (
            <ItemCard key={itemKey(item)} item={item} tone="warning" />
          ))}
        </Group>
      )}

      {notes.length > 0 && (
        <ul className="mb-4 space-y-2 text-sm text-muted-foreground">
          {notes.map((problem) => (
            <li key={problem.code}>
              <StatusIcon icon="ℹ️" label="Note" />
              {problem.message}
            </li>
          ))}
        </ul>
      )}

      {unmet.length > 0 && (
        <p className="mb-4 text-sm text-muted-foreground">
          {fixUrl ? (
            <>
              <ExternalLink href={fixUrl}>
                Open the GitHub App&apos;s Permissions &amp; events page
              </ExternalLink>{" "}
              to subscribe to events and grant permissions.
            </>
          ) : (
            "To fix this, open your App in GitHub (Settings, Developer settings, GitHub Apps) and use its Permissions & events page."
          )}
          {pendingApproval && (
            <>
              {" "}
              Permission changes also need approval from the installation owner
              {report.installation?.settingsUrl && (
                <>
                  {" "}
                  (
                  <ExternalLink href={report.installation.settingsUrl}>
                    review the installation
                  </ExternalLink>
                  )
                </>
              )}
              .
            </>
          )}
        </p>
      )}

      {passing.length > 0 && (
        <div className="mb-4">
          <h4 className="mb-2 text-sm font-medium text-foreground">
            {passing.length} {passing.length === 1 ? "check" : "checks"} passed
          </h4>
          <ul className="space-y-1 text-sm text-muted-foreground">
            {passing.map((item) => {
              const { name, state } = describeItem(item);
              return (
                <li key={itemKey(item)}>
                  <StatusIcon icon="✅" label="Passed" />
                  {name}: {state}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        {report.comparedAgainst === "app" && report.status !== "unavailable" && (
          <>Compared against the App&apos;s own settings. </>
        )}
        Checked {new Date(report.checkedAt).toLocaleString()}.
      </p>
    </div>
  );
}

function AppDetails({
  app,
  installation,
}: Pick<GitHubAppConfigurationReport, "app" | "installation">) {
  if (!app) return null;
  const ownerLabel = app.owner.login
    ? `${app.owner.type ? `${app.owner.type} ` : ""}${app.owner.login}`
    : null;
  return (
    <div className="mb-4 flex items-start gap-3 rounded-sm border border-border px-4 py-3">
      {app.iconUrl && (
        // The avatar is GitHub-hosted and public; failing to load it only leaves the name.
        <img src={app.iconUrl} alt="" width={40} height={40} className="h-10 w-10 rounded-sm" />
      )}
      <div className="min-w-0 text-sm">
        <p className="font-medium text-foreground">
          {app.htmlUrl ? (
            <ExternalLink href={app.htmlUrl}>
              {app.name ?? app.slug ?? `App ${app.id}`}
            </ExternalLink>
          ) : (
            (app.name ?? app.slug ?? `App ${app.id}`)
          )}
        </p>
        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-muted-foreground">
          <dt>App ID</dt>
          <dd className="text-foreground">{app.id}</dd>
          {ownerLabel && (
            <>
              <dt>Owner</dt>
              <dd className="text-foreground">{ownerLabel}</dd>
            </>
          )}
          {installation && (
            <>
              <dt>Installation</dt>
              <dd className="text-foreground">
                {installation.settingsUrl ? (
                  <ExternalLink href={installation.settingsUrl}>{installation.id}</ExternalLink>
                ) : (
                  installation.id
                )}
                {installation.accountLogin ? ` on ${installation.accountLogin}` : ""}
                {installation.accountType ? ` (${installation.accountType})` : ""}
                {installation.suspended && <span className="text-destructive"> · Suspended</span>}
              </dd>
              {installation.repositorySelection && (
                <>
                  <dt>Access</dt>
                  <dd className="text-foreground">
                    {REPOSITORY_SELECTION_LABELS[installation.repositorySelection]}
                  </dd>
                </>
              )}
            </>
          )}
        </dl>
      </div>
    </div>
  );
}

/**
 * The deployment's connected GitHub App, read back from GitHub, and a check of the events and
 * permissions it is missing, with what stops working without each. Rendered inside the Connection
 * section; `repositoryStatus` sits between the App's details and the check button.
 */
export function GitHubAppConfigurationCheck({
  repositoryStatus,
}: {
  repositoryStatus?: ReactNode;
}) {
  const { hasPermission } = useCurrentUserAuthorization();
  const canManage = hasPermission("integrations.manage");
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState<GitHubAppConfigurationReport | null>(null);
  /** The report is read on load to show the App; its findings appear once a person asks. */
  const [showFindings, setShowFindings] = useState(false);
  const [error, setError] = useState("");

  const runCheck = async (explicit: boolean) => {
    setChecking(true);
    setError("");
    try {
      const response = await browserApiFetch(CHECK_URL, { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message = (body as { error?: unknown } | null)?.error;
        setError(
          typeof message === "string" ? message : "The GitHub App configuration check failed."
        );
        return;
      }
      const parsed = githubAppConfigurationReportSchema.safeParse(body);
      if (!parsed.success) {
        setError("The control plane returned a report this page could not read.");
        return;
      }
      setReport(parsed.data);
      if (explicit) setShowFindings(true);
    } catch {
      setError("The GitHub App configuration check failed.");
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    if (canManage) void runCheck(false);
  }, [canManage]);

  const unavailable = report?.status === "unavailable" && !showFindings ? report : null;

  return (
    <>
      {report && <AppDetails app={report.app} installation={report.installation} />}
      {unavailable && (
        <IntegrationSettingsMessage
          tone="error"
          text={unavailable.problems[0]?.message ?? "The GitHub App could not be read."}
        />
      )}
      {repositoryStatus}
      <div className="mb-4 flex items-center gap-3">
        <Button onClick={() => void runCheck(true)} disabled={!canManage || checking}>
          {checking ? "Checking…" : "Check App configuration"}
        </Button>
        {!canManage && (
          <span className="text-xs text-muted-foreground">
            Managing integrations is required to run this check.
          </span>
        )}
      </div>
      {error && <IntegrationSettingsMessage tone="error" text={error} />}
      {report && showFindings && <ReportView report={report} />}
    </>
  );
}
