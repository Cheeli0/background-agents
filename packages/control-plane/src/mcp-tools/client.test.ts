import { describe, expect, it, vi, beforeEach } from "vitest";
import { PERSONAL_ACCESS_TOKEN_PREFIX } from "@open-inspect/shared/types/personal-access-tokens";
import { ControlPlaneClient, ControlPlaneError, type ControlPlaneClientConfig } from "./client";

const TOKEN = `${PERSONAL_ACCESS_TOKEN_PREFIX}${"a".repeat(64)}`;
const BASE_URL = "https://control-plane.example.com";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ControlPlaneClient", () => {
  let routed: ReturnType<typeof vi.fn<(request: Request) => Promise<Response>>>;
  const clientWith = (config: Partial<ControlPlaneClientConfig> = {}) =>
    new ControlPlaneClient({ baseUrl: BASE_URL, token: TOKEN, fetch: routed, ...config });
  /** The request the client sent, by position. */
  const sent = (index = 0): Request => routed.mock.calls[index]![0];

  beforeEach(() => {
    routed = vi.fn<(request: Request) => Promise<Response>>();
  });

  it("presents the personal access token as a bearer credential", async () => {
    routed.mockResolvedValue(jsonResponse({ sessions: [] }));
    await clientWith().get("/sessions");

    expect(sent().headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("sends no service signature, so it cannot be mistaken for a deployed service", async () => {
    routed.mockResolvedValue(jsonResponse({ sessions: [] }));
    await clientWith().get("/sessions");

    expect(sent().headers.get("X-OpenInspect-Service")).toBeNull();
    expect(sent().headers.get("X-OpenInspect-Service-Signature")).toBeNull();
  });

  it("reads with GET", async () => {
    routed.mockResolvedValue(jsonResponse({}));
    await clientWith().get("/sessions/s1/events");

    expect(sent().method).toBe("GET");
  });

  it("asks for JSON on GET and POST, and parses it", async () => {
    const body = { current: { revisionId: "rev_1" } };
    routed.mockImplementation(async () => Response.json(body));
    const client = clientWith();

    await expect(client.get("/sessions/s1/diff")).resolves.toEqual(body);
    await expect(client.post("/automations", {})).resolves.toEqual(body);
    expect(sent(0).headers.get("Accept")).toBe("application/json");
    expect(sent(1).headers.get("Accept")).toBe("application/json");
  });

  it("appends defined query params and drops undefined ones", async () => {
    routed.mockResolvedValue(jsonResponse({}));
    await clientWith().get("/sessions", { limit: 20, status: undefined });

    const url = new URL(sent().url);
    expect(url.searchParams.get("limit")).toBe("20");
    expect(url.searchParams.has("status")).toBe(false);
  });

  it("reports the status and body when the control plane rejects the token", async () => {
    // A fresh Response per call: a body can only be read once.
    routed.mockImplementation(async () => new Response("Unauthorized", { status: 401 }));
    const client = clientWith();

    await expect(client.get("/sessions")).rejects.toThrow(ControlPlaneError);
    await expect(client.get("/sessions")).rejects.toThrow(/401/);
  });

  it("reports a failed request rather than throwing a bare error", async () => {
    routed.mockRejectedValue(new Error("router exploded"));

    await expect(clientWith().get("/sessions")).rejects.toThrow(
      /GET \/sessions failed: router exploded/
    );
  });

  it.each(["GET", "POST"])("does not dispatch an already-cancelled %s", async (method) => {
    const controller = new AbortController();
    const reason = new Error("MCP request cancelled");
    controller.abort(reason);
    const client = clientWith().withSignal(controller.signal);

    await expect(
      method === "GET" ? client.get("/skills") : client.post("/skills/import", {})
    ).rejects.toBe(reason);
    expect(routed).not.toHaveBeenCalled();
  });

  it.each(["headers", "body"])("propagates cancellation while waiting for %s", async (stage) => {
    const controller = new AbortController();
    const reason = new Error("MCP request cancelled");
    let bodyReadStarted!: () => void;
    const bodyRead = new Promise<void>((resolve) => {
      bodyReadStarted = resolve;
    });
    routed.mockImplementation(async () => {
      if (stage === "headers") return new Promise<Response>(() => {});
      return new Response(
        new ReadableStream(
          {
            pull() {
              bodyReadStarted();
            },
          },
          // Disable prefetch so pull signals an actual pending reader.read().
          { highWaterMark: 0 }
        )
      );
    });
    const client = clientWith().withSignal(controller.signal);

    const rejected = expect(client.get("/skills")).rejects.toBe(reason);
    if (stage === "body") await bodyRead;
    controller.abort(reason);
    await rejected;
    expect(sent().signal.aborted).toBe(true);
  });

  it("preserves the timeout on a request-bound client", async () => {
    const controller = new AbortController();
    routed.mockImplementation(() => new Promise<Response>(() => {}));
    const client = clientWith({ timeoutMs: 10 }).withSignal(controller.signal);

    await expect(client.get("/skills")).rejects.toThrow(/timed out after 10ms/);
    expect(controller.signal.aborted).toBe(false);
  });

  it("times out a request the router never answers, which ignores the signal", async () => {
    routed.mockImplementation(() => new Promise<Response>(() => {}));

    await expect(clientWith({ timeoutMs: 20 }).get("/sessions")).rejects.toThrow(
      /timed out after 20ms/
    );
  });

  it("stops waiting as soon as the call is cancelled", async () => {
    const controller = new AbortController();
    routed.mockImplementation(() => new Promise<Response>(() => {}));
    const client = clientWith().withSignal(controller.signal);

    const pending = client.get("/sessions");
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
  });

  it.each([
    ["JSON", (client: ControlPlaneClient) => client.get("/sessions")],
    ["text", (client: ControlPlaneClient) => client.getText("/sessions/s1/diff/r1/files/f1")],
  ])(
    "times out a %s response whose body stalls after its headers, and closes its stream",
    async (_kind, read) => {
      // The router can answer with headers and then stall the body; that must still hit the
      // timeout rather than hang the tool call.
      const cancelled = vi.fn();
      routed.mockImplementation(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"partial":'));
              },
              cancel: cancelled,
            })
          )
      );

      // The partial body is never returned as a result.
      await expect(read(clientWith({ timeoutMs: 20 }))).rejects.toThrow(/timed out after 20ms/);
      await vi.waitFor(() => expect(cancelled).toHaveBeenCalled());
    }
  );

  it.each([
    ["JSON", (client: ControlPlaneClient) => client.get("/sessions/s1/diff")],
    ["text", (client: ControlPlaneClient) => client.getText("/sessions/s1/diff/r1/files/f1")],
  ])(
    "refuses an oversized %s body instead of buffering it, says so, and closes its stream",
    async (_kind, read) => {
      const cancelled = vi.fn();
      routed.mockImplementation(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
              },
              cancel: cancelled,
            })
          )
      );

      // Not reported as a failed request or as invalid JSON: either would send someone
      // debugging the wrong thing.
      await expect(read(clientWith())).rejects.toMatchObject({
        name: "ControlPlaneError",
        status: 200,
        message: expect.stringContaining("exceeded 8388608 bytes"),
      });
      expect(cancelled).toHaveBeenCalledOnce();
    }
  );

  it("reads a text body unchanged, asking for text", async () => {
    const patch = '@@ -1 +1 @@\n-old\n+"café" \\ path  \n';
    routed.mockResolvedValue(
      new Response(patch, { headers: { "Content-Type": "text/x-diff; charset=utf-8" } })
    );

    await expect(clientWith().getText("/sessions/s1/diff/r1/files/f1")).resolves.toBe(patch);
    expect(sent().headers.get("Accept")).toBe("text/*");
  });

  it("posts a JSON body with the headers the route needs", async () => {
    routed.mockResolvedValue(jsonResponse({ skill: {} }));
    await clientWith().post(
      "/skills/s1/reimport",
      { ref: "main" },
      { headers: { "If-Match": '"skillrev_1"' } }
    );

    const request = sent();
    expect(request.url).toBe(`${BASE_URL}/skills/s1/reimport`);
    expect(request.method).toBe("POST");
    await expect(request.text()).resolves.toBe('{"ref":"main"}');
    expect(request.headers.get("Content-Type")).toBe("application/json");
    expect(request.headers.get("If-Match")).toBe('"skillrev_1"');
    expect(request.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("patches a JSON body, naming the method if the route refuses it", async () => {
    routed.mockResolvedValueOnce(jsonResponse({ title: "Renamed" }));
    const client = clientWith();

    await expect(client.patch("/sessions/s1/title", { title: "Renamed" })).resolves.toEqual({
      title: "Renamed",
    });
    const request = sent();
    expect(request.url).toBe(`${BASE_URL}/sessions/s1/title`);
    expect(request.method).toBe("PATCH");
    await expect(request.text()).resolves.toBe('{"title":"Renamed"}');
    expect(request.headers.get("Content-Type")).toBe("application/json");

    routed.mockResolvedValueOnce(new Response("Forbidden", { status: 403 }));
    await expect(client.patch("/sessions/s1/title", { title: "x" })).rejects.toThrow(
      /PATCH \/sessions\/s1\/title returned 403/
    );
  });

  it("sends no body and no content type on a GET", async () => {
    routed.mockResolvedValue(jsonResponse({}));
    await clientWith().get("/skills");

    expect(sent().body).toBeNull();
    expect(sent().headers.get("Content-Type")).toBeNull();
  });

  it("names the method in a POST failure, so a 403 is not read as a failed read", async () => {
    routed.mockImplementation(async () => new Response("Forbidden", { status: 403 }));

    await expect(clientWith().post("/skills/import", {})).rejects.toThrow(
      /POST \/skills\/import returned 403/
    );
  });

  it("addresses requests to the base URL's origin, which need not be https", async () => {
    routed.mockResolvedValue(jsonResponse({}));
    // The router serves requests in-process, so the origin only names where they are addressed.
    await clientWith({ baseUrl: "http://control-plane.internal/" }).get("/sessions");

    expect(sent().url).toBe("http://control-plane.internal/sessions");
  });

  it("refuses a base URL that is not a URL at all", () => {
    expect(() => clientWith({ baseUrl: "control-plane.example.com" })).toThrow(/not a valid URL/);
  });

  it("refuses a value that is not a personal access token, without echoing it", () => {
    const pasted = "ghp_notourtokenbutstillasecret";
    let message = "";
    try {
      clientWith({ token: pasted });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/not a personal access token/);
    expect(message).not.toContain(pasted);
  });

  it("says what to do when the token is rejected", async () => {
    routed.mockImplementation(async () => new Response("Unauthorized", { status: 401 }));

    await expect(clientWith().get("/sessions")).rejects.toThrow(/mistyped, revoked, or expired/);
  });

  it("points at the tool's grant when a resource route refuses for a missing permission", async () => {
    routed.mockImplementation(async () =>
      jsonResponse(
        { error: "Forbidden", code: "automation_action_denied", reason_code: "missing_permission" },
        403
      )
    );
    const client = clientWith();

    await expect(client.post("/automations/a1/trigger", {})).rejects.toThrow(
      /lacks a permission this action needs/
    );
    // The refusal's reason code travels with the error, so a tool can name its own grant.
    await expect(client.post("/automations/a1/trigger", {})).rejects.toMatchObject({
      status: 403,
      reasonCode: "missing_permission",
    });
  });

  it.each([
    ["JSON", (client: ControlPlaneClient) => client.post("/skills/import", {})],
    ["text", (client: ControlPlaneClient) => client.getText("/sessions/s1/diff/r1/files/f1")],
  ])("names the permission a token was not granted, on a %s request", async (_kind, send) => {
    routed.mockImplementation(async () =>
      jsonResponse(
        { error: "Forbidden", code: "permission_required", permission: "skills.manage" },
        403
      )
    );

    await expect(send(clientWith())).rejects.toMatchObject({
      name: "ControlPlaneError",
      status: 403,
      message: expect.stringContaining("This token was not granted skills.manage"),
    });
  });
});

describe("ControlPlaneClient web app URL", () => {
  const never = () => new Promise<Response>(() => {});
  const clientWith = (webAppUrl?: string) =>
    new ControlPlaneClient({ baseUrl: BASE_URL, token: TOKEN, fetch: never, webAppUrl });

  it.each([
    ["https://app.example.com", "https://app.example.com"],
    ["https://app.example.com/", "https://app.example.com"],
    ["  https://app.example.com/oi/  ", "https://app.example.com/oi"],
    ["http://localhost:3000", "http://localhost:3000"],
  ])("normalizes %s", (configured, expected) => {
    expect(clientWith(configured).webAppUrl).toBe(expected);
  });

  it.each([
    ["unset", undefined],
    ["blank", "  "],
    ["not a URL", "app.example.com"],
    ["not http(s)", "ftp://app.example.com"],
    ["carrying credentials", "https://user:pw@app.example.com"],
    ["carrying a query", "https://app.example.com/?a=1"],
  ])("has no web app URL when it is %s, rather than refusing to start", (_case, configured) => {
    expect(clientWith(configured).webAppUrl).toBeNull();
  });

  it("keeps the web app URL when bound to a signal", () => {
    const client = clientWith("https://app.example.com").withSignal(new AbortController().signal);
    expect(client.webAppUrl).toBe("https://app.example.com");
  });
});
