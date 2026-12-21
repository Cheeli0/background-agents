/**
 * Reads the deployment's GitHub App registration and installation back from GitHub, so the
 * settings page can compare what the App is granted with what Open-Inspect needs.
 *
 * Every call authenticates as the App with a short-lived JWT. Neither the JWT, the private key, nor
 * the webhook secret leaves this module: responses are parsed down to the fields below, and a
 * failure is classified without forwarding GitHub's message or body.
 */

import { z } from "zod";
import { generateAppJwt, type GitHubAppConfig } from "./github-app";
import { GITHUB_API_BASE } from "../source-control/providers/constants";

/** A diagnostic must answer while a person waits, unlike background GitHub calls. */
const GITHUB_APP_INTROSPECTION_TIMEOUT_MS = 10_000;
const RECENT_DELIVERIES_LIMIT = 50;
const INSTALLATION_LIST_LIMIT = 100;

const permissionsSchema = z.record(z.string(), z.string());
const ownerSchema = z.object({
  login: z.string().optional(),
  type: z.string().optional(),
  slug: z.string().optional(),
});
const appSchema = z.object({
  id: z.number(),
  slug: z.string().nullish(),
  name: z.string().nullish(),
  owner: ownerSchema.nullish(),
  events: z.array(z.string()),
  permissions: permissionsSchema,
});
const installationSchema = z.object({
  id: z.number(),
  account: z.object({ login: z.string().optional(), slug: z.string().optional() }).nullish(),
  target_type: z.string().nullish(),
  repository_selection: z.enum(["all", "selected"]).nullish(),
  html_url: z.string().nullish(),
  events: z.array(z.string()),
  permissions: permissionsSchema,
  suspended_at: z.string().nullish(),
});
const hookConfigSchema = z.object({ url: z.string().nullish() });
const deliveriesSchema = z.array(
  z.object({
    event: z.string(),
    action: z.string().nullable(),
    status_code: z.number(),
    delivered_at: z.string(),
  })
);

type GitHubAppOwnerType = "User" | "Organization" | "Enterprise";

export interface GitHubAppRegistration {
  id: string;
  slug: string | null;
  name: string | null;
  ownerLogin: string | null;
  ownerType: GitHubAppOwnerType | null;
  events: string[];
  permissions: Record<string, string>;
}

interface GitHubAppInstallationSnapshot {
  id: string;
  accountLogin: string | null;
  accountType: string | null;
  repositorySelection: "all" | "selected" | null;
  htmlUrl: string | null;
  suspendedAt: string | null;
  events: string[];
  permissions: Record<string, string>;
}

interface GitHubAppDeliverySummary {
  checked: number;
  failed: number;
  failures: { event: string; action: string | null; statusCode: number; deliveredAt: string }[];
}

export interface GitHubAppSnapshot {
  app: GitHubAppRegistration;
  /** Null when the configured installation does not exist for this App, or could not be read. */
  installation: GitHubAppInstallationSnapshot | null;
  /** The installation lookup failed for a reason other than the installation not existing. */
  installationUnreadable: boolean;
  /**
   * The App's other installations, listed only to explain a missing configured one; null when that
   * listing failed, as opposed to an App that has none.
   */
  otherInstallations: { id: string; accountLogin: string | null }[] | null;
  /** Null when the webhook configuration could not be read; its URL is null when unset. */
  webhook: { url: string | null } | null;
  /** Null when the recent deliveries could not be read. */
  deliveries: GitHubAppDeliverySummary | null;
}

export type GitHubAppIntrospectionFailure =
  | { kind: "private_key_invalid" }
  | { kind: "authentication_failed" }
  | { kind: "rate_limited"; resetAt: string | null }
  | { kind: "unreachable" }
  | { kind: "github_error"; status: number | null };

export type GitHubAppIntrospectionResult =
  { ok: true; snapshot: GitHubAppSnapshot } | { ok: false; failure: GitHubAppIntrospectionFailure };

class IntrospectionFailure extends Error {
  constructor(readonly failure: GitHubAppIntrospectionFailure) {
    super(failure.kind);
  }
}

/** Retry-After is a delay in seconds or an HTTP date; returns the moment it names, in ms. */
function retryAfterMs(header: string | null, nowMs: number): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return nowMs + seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : date;
}

function rateLimitFailure(response: Response): GitHubAppIntrospectionFailure | null {
  const primaryExhausted = response.headers.get("x-ratelimit-remaining") === "0";
  const retryAfter = response.headers.has("retry-after");
  const limited =
    response.status === 429 || (response.status === 403 && (primaryExhausted || retryAfter));
  if (!limited) return null;

  // A secondary limit is lifted by Retry-After; an exhausted primary limit by its reset time. When
  // GitHub names both, retrying is only safe after the later one.
  const candidates: number[] = [];
  const retryAt = retryAfterMs(response.headers.get("retry-after"), Date.now());
  if (retryAt !== null) candidates.push(retryAt);
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (primaryExhausted && Number.isFinite(reset) && reset > 0) candidates.push(reset * 1000);
  return {
    kind: "rate_limited",
    resetAt: candidates.length > 0 ? new Date(Math.max(...candidates)).toISOString() : null,
  };
}

/** Releases a response whose body is not read, so a stalled body cannot hold the connection. */
function discardBody(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

function ownerType(
  owner: z.infer<typeof ownerSchema> | null | undefined
): GitHubAppOwnerType | null {
  if (!owner) return null;
  if (owner.type === "User" || owner.type === "Organization") return owner.type;
  // An enterprise owner has a slug and no login.
  return owner.login === undefined && owner.slug !== undefined ? "Enterprise" : null;
}

/**
 * GET as the App. Throws a classified failure unless the response is OK, or is `allowStatus`, which
 * returns null.
 */
async function appRequest<T extends z.ZodType>(
  path: string,
  jwt: string,
  userAgent: string,
  schema: T,
  allowStatus?: number
): Promise<z.infer<T> | null> {
  // One deadline covers the headers and the body: a stalled body must not outlast the budget.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), GITHUB_APP_INTROSPECTION_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetch(`${GITHUB_API_BASE}${path}`, {
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": userAgent,
        },
        signal: deadline.signal,
      });
    } catch {
      throw new IntrospectionFailure({ kind: "unreachable" });
    }

    if (allowStatus !== undefined && response.status === allowStatus) {
      discardBody(response);
      return null;
    }
    if (!response.ok) {
      discardBody(response);
      const rateLimited = rateLimitFailure(response);
      if (rateLimited) throw new IntrospectionFailure(rateLimited);
      if (response.status === 401) {
        throw new IntrospectionFailure({ kind: "authentication_failed" });
      }
      throw new IntrospectionFailure({ kind: "github_error", status: response.status });
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new IntrospectionFailure(
        deadline.signal.aborted ? { kind: "unreachable" } : { kind: "github_error", status: null }
      );
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new IntrospectionFailure({ kind: "github_error", status: null });
    return parsed.data;
  } finally {
    clearTimeout(timer);
  }
}

/** Best effort: a failed read is null, and the report says what could not be read. */
async function optionalRequest<T extends z.ZodType>(
  path: string,
  jwt: string,
  userAgent: string,
  schema: T
): Promise<z.infer<T> | null> {
  try {
    return await appRequest(path, jwt, userAgent, schema);
  } catch {
    return null;
  }
}

function summarizeDeliveries(
  deliveries: z.infer<typeof deliveriesSchema>
): GitHubAppDeliverySummary {
  const failures = deliveries
    .filter(({ status_code }) => status_code < 200 || status_code >= 300)
    .map(({ event, action, status_code, delivered_at }) => ({
      event,
      action,
      statusCode: status_code,
      deliveredAt: delivered_at,
    }));
  return { checked: deliveries.length, failed: failures.length, failures: failures.slice(0, 5) };
}

export async function introspectGitHubApp(
  config: GitHubAppConfig,
  userAgent: string
): Promise<GitHubAppIntrospectionResult> {
  let jwt: string;
  try {
    jwt = await generateAppJwt(config.appId, config.privateKey);
  } catch {
    return { ok: false, failure: { kind: "private_key_invalid" } };
  }

  try {
    const installationPath = `/app/installations/${encodeURIComponent(config.installationId)}`;
    const [app, installationRead, hookConfig, deliveries] = await Promise.all([
      appRequest("/app", jwt, userAgent, appSchema),
      // Credentials that read /app are good, so a failure here says nothing about the App itself:
      // it must not discard the App's own grants.
      appRequest(installationPath, jwt, userAgent, installationSchema, 404).then(
        (value) => ({ value, unreadable: false }),
        (error: unknown) => {
          if (
            error instanceof IntrospectionFailure &&
            error.failure.kind === "authentication_failed"
          ) {
            throw error;
          }
          return { value: null, unreadable: true };
        }
      ),
      optionalRequest("/app/hook/config", jwt, userAgent, hookConfigSchema),
      optionalRequest(
        `/app/hook/deliveries?per_page=${RECENT_DELIVERIES_LIMIT}`,
        jwt,
        userAgent,
        deliveriesSchema
      ),
    ]);
    if (!app) throw new IntrospectionFailure({ kind: "github_error", status: null });
    const installation = installationRead.value;
    const installationUnreadable = installationRead.unreadable;

    let otherInstallations: GitHubAppSnapshot["otherInstallations"] = [];
    if (!installation && !installationUnreadable) {
      const listed = await optionalRequest(
        `/app/installations?per_page=${INSTALLATION_LIST_LIMIT}`,
        jwt,
        userAgent,
        z.array(z.object({ id: z.number(), account: installationSchema.shape.account }))
      );
      otherInstallations =
        listed?.map((candidate) => ({
          id: String(candidate.id),
          accountLogin: candidate.account?.login ?? candidate.account?.slug ?? null,
        })) ?? null;
    }

    return {
      ok: true,
      snapshot: {
        app: {
          id: String(app.id),
          slug: app.slug ?? null,
          name: app.name ?? null,
          ownerLogin: app.owner?.login ?? app.owner?.slug ?? null,
          ownerType: ownerType(app.owner),
          events: app.events,
          permissions: app.permissions,
        },
        installation: installation && {
          id: String(installation.id),
          accountLogin: installation.account?.login ?? installation.account?.slug ?? null,
          accountType: installation.target_type ?? null,
          repositorySelection: installation.repository_selection ?? null,
          htmlUrl: installation.html_url ?? null,
          suspendedAt: installation.suspended_at ?? null,
          events: installation.events,
          permissions: installation.permissions,
        },
        installationUnreadable,
        otherInstallations,
        webhook: hookConfig ? { url: hookConfig.url || null } : null,
        deliveries: deliveries ? summarizeDeliveries(deliveries) : null,
      },
    };
  } catch (error) {
    if (error instanceof IntrospectionFailure) return { ok: false, failure: error.failure };
    return { ok: false, failure: { kind: "github_error", status: null } };
  }
}
