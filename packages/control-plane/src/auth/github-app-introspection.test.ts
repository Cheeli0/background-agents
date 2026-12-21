import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { introspectGitHubApp } from "./github-app-introspection";

const WEBHOOK_SECRET = "hook-secret-value";
let privateKey = "";

beforeAll(async () => {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer;
  const base64 = btoa(String.fromCharCode(...new Uint8Array(exported)));
  privateKey = `-----BEGIN PRIVATE KEY-----\n${base64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`;
});

afterEach(() => vi.unstubAllGlobals());

const APP = {
  id: 12345,
  slug: "open-inspect",
  name: "Open-Inspect",
  owner: { login: "acme", type: "Organization" },
  events: ["pull_request"],
  permissions: { contents: "write", metadata: "read" },
};
const INSTALLATION = {
  id: 777,
  account: { login: "acme" },
  target_type: "Organization",
  repository_selection: "selected",
  html_url: "https://github.com/organizations/acme/settings/installations/777",
  events: ["pull_request", "issue_comment"],
  permissions: { contents: "write", metadata: "read", issues: "write" },
  suspended_at: null,
};

type Route = Response | Error | (() => Response);

/** Answers by the longest matching GitHub API path prefix; an unlisted path fails the test. */
function stubGitHub(routes: Record<string, Route>) {
  const calls: { path: string; headers: Headers }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = `${url.pathname}${url.search}`;
      calls.push({ path, headers: new Headers(init?.headers) });
      const key = Object.keys(routes)
        .sort((a, b) => b.length - a.length)
        .find((candidate) => path.startsWith(candidate));
      if (!key) throw new Error(`Unexpected GitHub request: ${path}`);
      const route = routes[key];
      if (route instanceof Error) throw route;
      return typeof route === "function" ? route() : route.clone();
    })
  );
  return calls;
}

const config = () => ({ appId: "12345", privateKey, installationId: "777" });
const run = () => introspectGitHubApp(config(), "open-inspect-test");

function healthyRoutes(): Record<string, Route> {
  return {
    "/app/installations/777": Response.json(INSTALLATION),
    "/app/hook/config": Response.json({
      url: "https://bot.example/webhooks/github",
      content_type: "json",
      secret: WEBHOOK_SECRET,
      insecure_ssl: "0",
    }),
    "/app/hook/deliveries": Response.json([
      { event: "pull_request", action: "opened", status_code: 200, delivered_at: "t1" },
      { event: "pull_request_review", action: "submitted", status_code: 502, delivered_at: "t2" },
    ]),
    "/app": Response.json(APP),
  };
}

describe("introspectGitHubApp", () => {
  it("reads the App, the configured installation, and the webhook as the App", async () => {
    const calls = stubGitHub(healthyRoutes());

    const result = await run();

    expect(result).toEqual({
      ok: true,
      snapshot: {
        app: {
          id: "12345",
          slug: "open-inspect",
          name: "Open-Inspect",
          ownerLogin: "acme",
          ownerType: "Organization",
          events: ["pull_request"],
          permissions: { contents: "write", metadata: "read" },
        },
        installation: {
          id: "777",
          accountLogin: "acme",
          accountType: "Organization",
          repositorySelection: "selected",
          htmlUrl: "https://github.com/organizations/acme/settings/installations/777",
          suspendedAt: null,
          events: ["pull_request", "issue_comment"],
          permissions: { contents: "write", metadata: "read", issues: "write" },
        },
        installationUnreadable: false,
        otherInstallations: [],
        webhook: { url: "https://bot.example/webhooks/github" },
        deliveries: {
          checked: 2,
          failed: 1,
          failures: [
            {
              event: "pull_request_review",
              action: "submitted",
              statusCode: 502,
              deliveredAt: "t2",
            },
          ],
        },
      },
    });
    expect(calls.map(({ path }) => path).sort()).toEqual([
      "/app",
      "/app/hook/config",
      "/app/hook/deliveries?per_page=50",
      "/app/installations/777",
    ]);
    for (const { headers } of calls) {
      const [header, payload] = headers.get("Authorization")!.replace("Bearer ", "").split(".");
      expect(JSON.parse(atob(header))).toEqual({ alg: "RS256", typ: "JWT" });
      expect(JSON.parse(atob(payload)).iss).toBe("12345");
      expect(headers.get("User-Agent")).toBe("open-inspect-test");
    }
  });

  it("never returns the webhook secret, the private key, or a token", async () => {
    const calls = stubGitHub(healthyRoutes());

    const serialized = JSON.stringify(await run());

    expect(serialized).not.toContain(WEBHOOK_SECRET);
    expect(serialized).not.toContain("PRIVATE KEY");
    expect(serialized).not.toContain(privateKey.split("\n")[1]);
    expect(serialized).not.toContain(calls[0].headers.get("Authorization")!.slice(7));
  });

  it("recognizes an enterprise owner by its slug", async () => {
    stubGitHub({
      ...healthyRoutes(),
      "/app": Response.json({ ...APP, owner: { slug: "big-co", name: "Big Co" } }),
    });

    const result = await run();

    expect(result.ok && result.snapshot.app).toMatchObject({
      ownerLogin: "big-co",
      ownerType: "Enterprise",
    });
  });

  it("reports a missing installation and lists the App's installations", async () => {
    stubGitHub({
      ...healthyRoutes(),
      "/app/installations/777": new Response("{}", { status: 404 }),
      "/app/installations?per_page": Response.json([
        { id: 9, account: { login: "other-org" } },
        { id: 10, account: null },
      ]),
    });

    const result = await run();

    expect(result.ok && result.snapshot).toMatchObject({
      installation: null,
      otherInstallations: [
        { id: "9", accountLogin: "other-org" },
        { id: "10", accountLogin: null },
      ],
    });
  });

  it("marks a failed installation listing as unknown rather than empty", async () => {
    stubGitHub({
      ...healthyRoutes(),
      "/app/installations/777": new Response("{}", { status: 404 }),
      "/app/installations?per_page": new Response("", { status: 429 }),
    });

    const result = await run();

    expect(result.ok && result.snapshot).toMatchObject({
      installation: null,
      otherInstallations: null,
    });
  });

  it("keeps the deadline armed while the response body is read", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        if (pathname === "/app/installations/777") return Response.json(INSTALLATION);
        if (pathname === "/app/hook/config") return Response.json({ url: "" });
        if (pathname !== "/app") return Response.json([]);
        // Headers arrive at once; the body never finishes unless the request is aborted.
        const body = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () =>
              controller.error(new DOMException("aborted", "AbortError"))
            );
          },
        });
        return new Response(body, { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const pending = run();
      // The key is imported asynchronously first, so wait for the request before the clock moves.
      await vi.waitFor(() =>
        expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/app"))).toBe(true)
      );
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await pending).toEqual({ ok: false, failure: { kind: "unreachable" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a result when only the webhook reads fail", async () => {
    stubGitHub({
      ...healthyRoutes(),
      "/app/hook/config": new Response("", { status: 403 }),
      "/app/hook/deliveries": new Error("socket closed"),
    });

    const result = await run();

    expect(result.ok && result.snapshot).toMatchObject({ webhook: null, deliveries: null });
  });

  it("reports an unset webhook URL as null rather than unreadable", async () => {
    stubGitHub({ ...healthyRoutes(), "/app/hook/config": Response.json({ url: "" }) });

    const result = await run();

    expect(result.ok && result.snapshot.webhook).toEqual({ url: null });
  });

  it.each([
    ["an unusable private key", { ...config(), privateKey: "not a key" }, "private_key_invalid"],
    [
      "a PKCS#1 key header",
      {
        ...config(),
        privateKey: "-----BEGIN RSA PRIVATE KEY-----\nQUJD\n-----END RSA PRIVATE KEY-----",
      },
      "private_key_invalid",
    ],
  ])("classifies %s without calling GitHub", async (_name, appConfig, kind) => {
    const calls = stubGitHub(healthyRoutes());

    const result = await introspectGitHubApp(appConfig, "ua");

    expect(result).toEqual({ ok: false, failure: { kind } });
    expect(calls).toEqual([]);
  });

  it("classifies rejected credentials", async () => {
    stubGitHub({ ...healthyRoutes(), "/app": Response.json({ message: "Bad" }, { status: 401 }) });

    expect(await run()).toEqual({ ok: false, failure: { kind: "authentication_failed" } });
  });

  it.each([
    [
      "a secondary 429",
      new Response("", { status: 429, headers: { "retry-after": "600" } }),
      "2026-12-17T12:10:00.000Z",
    ],
    ["a 429 with no delay", new Response("", { status: 429 }), null],
    [
      "a secondary limit that outlasts the primary reset",
      new Response("", {
        status: 429,
        headers: {
          "retry-after": "600",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Date.parse("2026-12-17T12:01:00Z") / 1000),
        },
      }),
      "2026-12-17T12:10:00.000Z",
    ],
    [
      "an exhausted primary limit",
      new Response("", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
      }),
      "2030-01-01T00:00:00.000Z",
    ],
    [
      "a 403 with retry-after",
      new Response("", { status: 403, headers: { "retry-after": "30" } }),
      "2026-12-17T12:00:30.000Z",
    ],
  ])("classifies %s as a rate limit", async (_name, response, resetAt) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
    try {
      stubGitHub({ ...healthyRoutes(), "/app": response });

      expect(await run()).toEqual({ ok: false, failure: { kind: "rate_limited", resetAt } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the App's grants when only the installation read fails", async () => {
    stubGitHub({
      ...healthyRoutes(),
      "/app/installations/777": new Response("", { status: 503 }),
    });

    const result = await run();

    expect(result).toMatchObject({
      ok: true,
      snapshot: {
        app: { id: "12345" },
        installation: null,
        installationUnreadable: true,
      },
    });
  });

  it("does not mistake a 404 installation for an unreadable one", async () => {
    stubGitHub({
      ...healthyRoutes(),
      "/app/installations/777": new Response("", { status: 404 }),
    });

    expect(await run()).toMatchObject({
      ok: true,
      snapshot: { installation: null, installationUnreadable: false },
    });
  });

  it("does not mistake an ordinary 403 for a rate limit", async () => {
    stubGitHub({ ...healthyRoutes(), "/app": new Response("", { status: 403 }) });

    expect(await run()).toEqual({ ok: false, failure: { kind: "github_error", status: 403 } });
  });

  it("classifies an unreachable GitHub API", async () => {
    stubGitHub({ ...healthyRoutes(), "/app": new TypeError("fetch failed") });

    expect(await run()).toEqual({ ok: false, failure: { kind: "unreachable" } });
  });

  it("classifies a server error and an unreadable body", async () => {
    stubGitHub({ ...healthyRoutes(), "/app": new Response("", { status: 503 }) });
    expect(await run()).toEqual({ ok: false, failure: { kind: "github_error", status: 503 } });

    stubGitHub({ ...healthyRoutes(), "/app": Response.json({ unexpected: true }) });
    expect(await run()).toEqual({ ok: false, failure: { kind: "github_error", status: null } });

    stubGitHub({ ...healthyRoutes(), "/app": new Response("<html>", { status: 200 }) });
    expect(await run()).toEqual({ ok: false, failure: { kind: "github_error", status: null } });
  });
});
