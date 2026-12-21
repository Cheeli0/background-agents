import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { config, middleware } from "./middleware";

const SESSION_COOKIE = "__Secure-openinspect.session_token=session.signature";

function apiRequest(
  path: string,
  {
    method = "POST",
    headers = {},
    body,
  }: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}
): NextRequest {
  return new NextRequest(`https://app.example${path}`, {
    method,
    headers: { Cookie: SESSION_COOKIE, ...headers },
    body,
  });
}

describe("API middleware request guards", () => {
  it("matches all /api routes", () => {
    expect(config.matcher).toEqual(["/api/:path*"]);
  });

  it.each(["GET", "HEAD", "OPTIONS"])(
    "allows safe method %s without Fetch Metadata or Content-Type",
    (method) => {
      const response = middleware(apiRequest("/api/sessions", { method }));

      expect(response.status).toBe(200);
      expect(response.headers.get("x-trace-id")).toBeTruthy();
      expect(response.headers.get("x-request-id")).toBeTruthy();
    }
  );

  it.each([undefined, "same-site", "cross-site", "none", "null", "Same-Origin"])(
    "rejects state-changing requests with %s Fetch Metadata even with spoofed Host and Origin",
    async (site) => {
      for (const [method, path] of [
        ["POST", "/api/sessions"],
        ["POST", "/api/auth/sign-out"],
        ["PUT", "/api/settings/admission-policy"],
        ["PATCH", "/api/sessions/session-1/title"],
        ["DELETE", "/api/personal-access-tokens/tok-1"],
      ] as const) {
        const response = middleware(
          apiRequest(path, {
            method,
            headers: {
              "Content-Type": "application/json",
              Host: "app.example",
              "X-Forwarded-Host": "app.example",
              Origin: "https://app.example",
              "x-trace-id": "trace-guard-test",
              ...(site === undefined ? {} : { "Sec-Fetch-Site": site }),
            },
          })
        );

        expect(response.status).toBe(403);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(response.headers.get("x-trace-id")).toBe("trace-guard-test");
        expect(response.headers.get("x-request-id")).toBeTruthy();
        await expect(response.json()).resolves.toEqual({
          error: "Same-origin Fetch Metadata is required",
        });
      }
    }
  );

  it.each([
    "text/plain",
    "text/plain;charset=UTF-8",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=test",
    "",
  ])("rejects same-origin JSON mutations with Content-Type %j as 415", async (contentType) => {
    const response = middleware(
      apiRequest("/api/sessions/session-1/prompt", {
        method: "POST",
        headers: {
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": contentType,
        },
        body: JSON.stringify({ content: "Hello" }),
      })
    );

    expect(response.status).toBe(415);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Content-Type must be application/json",
    });
  });

  it.each<Record<string, string>>([
    { "Content-Length": "18" },
    { "Content-Length": "invalid" },
    { "Transfer-Encoding": "chunked" },
  ])(
    "rejects same-origin mutations with a declared body and no Content-Type (%o)",
    async (extra) => {
      const response = middleware(
        apiRequest("/api/sessions/session-1/prompt", {
          method: "POST",
          headers: {
            "Sec-Fetch-Site": "same-origin",
            ...extra,
          },
        })
      );

      expect(response.status).toBe(415);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    }
  );

  it.each(["application/json", "application/json; charset=utf-8", "APPLICATION/JSON"])(
    "allows same-origin mutations with Content-Type %s",
    (contentType) => {
      const response = middleware(
        apiRequest("/api/sessions/session-1/prompt", {
          method: "POST",
          headers: {
            "Sec-Fetch-Site": "same-origin",
            "Content-Type": contentType,
          },
          body: JSON.stringify({ content: "Hello" }),
        })
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("x-request-id")).toBeTruthy();
    }
  );

  it.each([
    ["POST", "/api/sessions/session-1/archive", {}],
    ["POST", "/api/sessions/session-1/archive", { "Content-Length": "0" }],
    ["DELETE", "/api/personal-access-tokens/tok-1", {}],
    ["PUT", "/api/sessions/session-1/collaborators/user-1", {}],
  ] as const)(
    "allows same-origin bodyless %s %s without Content-Type",
    (method, path, extraHeaders) => {
      const response = middleware(
        apiRequest(path, {
          method,
          headers: {
            "Sec-Fetch-Site": "same-origin",
            ...extraHeaders,
          },
        })
      );

      expect(response.status).toBe(200);
    }
  );

  it("allows same-origin multipart uploads on session attachments and rejects non-multipart or cross-origin", async () => {
    const allowed = middleware(
      apiRequest("/api/sessions/session-1/attachments", {
        method: "POST",
        headers: {
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "multipart/form-data; boundary=----boundary",
        },
      })
    );
    expect(allowed.status).toBe(200);

    const sameSite = middleware(
      apiRequest("/api/sessions/session-1/attachments", {
        method: "POST",
        headers: {
          "Sec-Fetch-Site": "same-site",
          "Content-Type": "multipart/form-data; boundary=----boundary",
        },
      })
    );
    expect(sameSite.status).toBe(403);

    const wrongType = middleware(
      apiRequest("/api/sessions/session-1/attachments", {
        method: "POST",
        headers: {
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "text/plain",
        },
      })
    );
    expect(wrongType.status).toBe(415);
    await expect(wrongType.json()).resolves.toEqual({
      error: "Content-Type must be multipart/form-data",
    });
  });
});
