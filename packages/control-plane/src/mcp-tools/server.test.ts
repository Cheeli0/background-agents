/**
 * The tool surface as a client sees it, checked over a real MCP transport: the tool list, write
 * hints, schemas, argument validation, descriptions, raw text results, and per-call cancellation.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { PERSONAL_ACCESS_TOKEN_PREFIX } from "@open-inspect/shared/types/personal-access-tokens";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ControlPlaneClient,
  ControlPlaneError,
  MISSING_PERMISSION_HINT,
  type ControlPlaneFetch,
} from "./client";
import { fakeToolClient } from "./fake-tool-client.test-support";
import { createHostedMcpServer } from "./server";
import { TOOLS } from "./tools";

const TOKEN = `${PERSONAL_ACCESS_TOKEN_PREFIX}${"a".repeat(64)}`;
const BASE_URL = "https://control-plane.test";

const handlers: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(handlers.splice(0).map((handler) => handler.close()));
  vi.restoreAllMocks();
});

/**
 * Serve the hosted server the way the `/mcp` route does, and connect a 2025-era Streamable HTTP
 * client to it, which is the protocol today's hosted clients speak.
 */
async function connectHosted(client: ControlPlaneClient): Promise<Client> {
  const handler = createMcpHandler(() => createHostedMcpServer(client), {
    legacy: "stateless",
    responseMode: "json",
  });
  handlers.push(handler);
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const mcpClient = new Client({ name: "test", version: "0" });
  await mcpClient.connect(transport);
  return mcpClient;
}

/** A real control-plane client whose requests go to `transport` in place of the router. */
function routedClient(transport: ControlPlaneFetch): ControlPlaneClient {
  return new ControlPlaneClient({ baseUrl: BASE_URL, token: TOKEN, fetch: transport });
}

describe("tool surface", () => {
  it("lists every tool over a real transport, schemas converted and hints set", async () => {
    // tools/list is where a zod shape the SDK cannot convert to JSON Schema
    // actually fails, and where a client reads the write hints. Exercising the
    // real path catches both; constructing the server alone catches neither.
    const mcpClient = await connectHosted(fakeToolClient({}).client);

    const { tools } = await mcpClient.listTools();
    expect(tools.map((entry) => entry.name).sort()).toEqual(
      TOOLS.map((entry) => entry.name).sort()
    );

    const writes = tools.filter((entry) => entry.annotations?.readOnlyHint === false);
    expect(writes.map((entry) => entry.name).sort()).toEqual([
      "archive_session",
      "create_automation",
      "create_session",
      "import_skill_from_git",
      "rename_session",
      "send_prompt",
      "stop_session",
      "trigger_automation",
      "unarchive_session",
      "update_skill_from_git",
    ]);
    expect(tools).toHaveLength(26);
    // Re-import moves the skill's current revision, which is what later
    // sessions load; a client reads this to decide how hard to prompt.
    const hints = Object.fromEntries(
      tools.map((entry) => [entry.name, entry.annotations?.destructiveHint])
    );
    expect(hints.update_skill_from_git).toBe(true);
    expect(hints.import_skill_from_git).toBe(false);
    expect(hints.list_skills).toBe(false);
    // Starting or steering a session adds work; it replaces nothing a later reader acts on.
    expect(hints.create_session).toBe(false);
    expect(hints.send_prompt).toBe(false);
    // Each lifecycle write changes the session in place, so a client is told to prompt harder,
    // even for the ones that can be undone.
    for (const name of ["stop_session", "archive_session", "unarchive_session", "rename_session"]) {
      expect(hints[name], name).toBe(true);
    }
    expect(hints.list_session_children).toBe(false);
    expect(hints.get_session_child).toBe(false);
    // Discovery changes nothing, though a token needs sessions.create for it.
    expect(hints.list_session_targets).toBe(false);
    expect(hints.list_models).toBe(false);

    // The nested unions are the shapes most likely to fail: the import tool's
    // assignments, and the shared trigger-condition union that create_automation
    // reuses rather than restating.
    const importTool = tools.find((entry) => entry.name === "import_skill_from_git");
    expect(importTool?.inputSchema.properties).toHaveProperty("assignments");
    const createTool = tools.find((entry) => entry.name === "create_automation");
    expect(createTool?.inputSchema.properties).toHaveProperty("trigger_config");
    expect(createTool?.inputSchema.required).toEqual(["name", "instructions"]);
    const renameTool = tools.find((entry) => entry.name === "rename_session");
    expect(renameTool?.inputSchema.required).toEqual(["session_id", "title"]);
    const childTool = tools.find((entry) => entry.name === "get_session_child");
    expect(childTool?.inputSchema.required).toEqual(["session_id", "child_id"]);
    await mcpClient.close();
  });

  it("validates and forwards a call over a real transport, and refuses invalid arguments", async () => {
    // The SDK validates arguments with these schemas, which may be built on a different zod
    // than the SDK resolves; this is the runtime half of the type bridge at registration.
    const { client, get } = fakeToolClient({ get: () => ({ sessions: [] }) });
    const mcpClient = await connectHosted(client);

    const ok = await mcpClient.callTool({
      name: "list_sessions",
      arguments: { status: "active", limit: 5 },
    });
    expect(ok.isError).toBeFalsy();
    expect(get).toHaveBeenCalledWith("/sessions", {
      status: "active",
      limit: 5,
      offset: undefined,
    });

    const invalid = await mcpClient.callTool({
      name: "list_sessions",
      arguments: { status: "running" },
    });
    expect(invalid.isError).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    await mcpClient.close();
  });

  it("forwards a session rename over a real transport, and refuses a blank title", async () => {
    const { client, patch } = fakeToolClient({ patch: () => ({ title: "Fix the flaky test" }) });
    const mcpClient = await connectHosted(client);

    const renamed = await mcpClient.callTool({
      name: "rename_session",
      arguments: { session_id: "s1", title: "  Fix the flaky test " },
    });
    expect(renamed.isError).toBeFalsy();
    expect(patch).toHaveBeenCalledWith("/sessions/s1/title", { title: "Fix the flaky test" });

    const blank = await mcpClient.callTool({
      name: "rename_session",
      arguments: { session_id: "s1", title: "   " },
    });
    expect(blank.isError).toBe(true);
    expect(patch).toHaveBeenCalledTimes(1);
    await mcpClient.close();
  });

  it("names the tool's own grant when a route refuses a permission it does not name", async () => {
    // Under enforced teams a session route refuses with `missing_permission` alone.
    const refusal = new ControlPlaneError(
      `POST /sessions/s1/archive returned 403: {"reason_code":"missing_permission"}\n` +
        MISSING_PERMISSION_HINT,
      403,
      "missing_permission"
    );
    const { client } = fakeToolClient({
      post: () => {
        throw refusal;
      },
    });
    const mcpClient = await connectHosted(client);

    const refused = await mcpClient.callTool({
      name: "archive_session",
      arguments: { session_id: "s1" },
    });
    expect(refused.isError).toBe(true);
    const [text] = refused.content as { type: string; text: string }[];
    expect(text?.text).toContain("returned 403");
    expect(text?.text).toContain(
      "This tool needs a token granted sessions.read and sessions.lifecycle, which this token " +
        "lacks or its owner no longer holds."
    );
    expect(text?.text).not.toContain(MISSING_PERMISSION_HINT);
    await mcpClient.close();
  });

  it("states the grant every tool needs in the description the model reads", async () => {
    const mcpClient = await connectHosted(fakeToolClient({}).client);

    const { tools } = await mcpClient.listTools();
    for (const definition of TOOLS) {
      const listed = tools.find((entry) => entry.name === definition.name);
      expect(listed?.description).toContain(`Requires a token granted ${definition.requires}.`);
    }
    await mcpClient.close();
  });
});

describe("text results", () => {
  it("returns a session diff file's raw patch unchanged, through the real client", async () => {
    const patch =
      'diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+"café" \\ path  \n';
    const seen: Request[] = [];
    const mcpClient = await connectHosted(
      routedClient(async (request) => {
        seen.push(request);
        return new Response(patch, { headers: { "Content-Type": "text/x-diff; charset=utf-8" } });
      })
    );

    const result = await mcpClient.callTool({
      name: "get_session_diff_file",
      arguments: { session_id: "session/1", revision_id: "rev 1", file_id: "file/../2" },
    });

    // Not JSON-encoded: the model reads the patch exactly as the route served it.
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: patch }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${BASE_URL}/sessions/session%2F1/diff/rev%201/files/file%2F..%2F2`);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.headers.get("Accept")).toBe("text/*");
    expect(seen[0]?.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    await mcpClient.close();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const skillSource = {
  provider: "github",
  repoOwner: "acme",
  repoName: "skills",
  requestedRef: "main",
  resolvedRef: "main",
  commitSha: "c".repeat(40),
  subdirectory: null,
  sourceSha256: "5".repeat(64),
};
const skillPreview = {
  name: "deploy-service",
  nameAvailable: true,
  revisionSha256: "d".repeat(64),
  totalBytes: 10,
  source: skillSource,
  warnings: [],
  files: [{ path: "SKILL.md" }],
};
const storedSkill = {
  skill: {
    id: "skill_1",
    name: "deploy-service",
    description: "How to deploy",
    enabled: true,
    currentRevisionId: "skillrev_2",
    revisionNumber: 2,
    source: { ...skillSource, importedAt: 1, revisionId: "skillrev_2" },
  },
  revisionCreated: true,
};

/**
 * Cancelling a tool whose write follows an earlier request. Served over an in-memory transport,
 * where the client's `notifications/cancelled` reaches the server instance running the call it
 * cancels; the stateless HTTP route builds a fresh instance for every message.
 */
describe.each([
  {
    name: "import_skill_from_git",
    args: { repo_owner: "acme", repo_name: "skills", ref: "main" },
    firstPath: "/skills/import/preview",
    firstResponse: skillPreview,
    mutationPath: "/skills/import",
  },
  {
    name: "update_skill_from_git",
    args: { skill_id: "skill_1", ref: "main" },
    firstPath: "/skills/skill_1/reimport/preview",
    firstResponse: skillPreview,
    mutationPath: "/skills/skill_1/reimport",
  },
  {
    // Creating is the first write here: a call cancelled while it is in flight must not go on to
    // prompt the session it created.
    name: "create_session",
    args: { prompt: "Investigate", repo_owner: "acme", repo_name: "web" },
    firstPath: "/sessions",
    firstResponse: { sessionId: "sess_1", status: "created" },
    mutationPath: "/sessions/sess_1/prompt",
  },
])("$name cancellation", ({ name, args, firstPath, firstResponse, mutationPath }) => {
  it.each([true, false])("fences the pending write only when cancelled (%s)", async (cancel) => {
    const firstStarted = deferred<AbortSignal>();
    const firstAnswer = deferred<Response>();
    const handlerSettled = deferred<void>();
    const definition = TOOLS.find((tool) => tool.name === name)!;
    const run = definition.run;
    vi.spyOn(definition, "run").mockImplementation(async (...runArgs) => {
      try {
        return await run(...runArgs);
      } finally {
        handlerSettled.resolve();
      }
    });

    const routed = vi.fn(async (request: Request) => {
      const { pathname } = new URL(request.url);
      if (pathname === firstPath) {
        firstStarted.resolve(request.signal);
        // Deliberately answer late, after any abort: the next write must check cancellation
        // itself rather than rely on the earlier request failing.
        return firstAnswer.promise;
      }
      return Response.json(pathname === "/skills" ? { skills: [] } : storedSkill);
    });
    const server = createHostedMcpServer(routedClient(routed));
    const mcpClient = new Client({ name: "cancellation-test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const sent = vi.spyOn(clientTransport, "send");
    const controller = new AbortController();

    try {
      await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
      // Attach the rejection handler immediately, before cancelling the call.
      const outcome = mcpClient
        .callTool({ name, arguments: args }, undefined, { signal: controller.signal })
        .then(
          (result) => ({ result, error: undefined }),
          (error: unknown) => ({ result: undefined, error })
        );
      const firstSignal = await firstStarted.promise;
      if (cancel) {
        controller.abort();
        await mcpClient.ping(); // Barrier: the server has processed notifications/cancelled.
        expect(sent.mock.calls.map(([message]) => message)).toContainEqual(
          expect.objectContaining({ method: "notifications/cancelled" })
        );
      }

      // Cancellation belongs to one call, not the server's shared client, even while that call's
      // handler is still pending.
      const next = await mcpClient.callTool({ name: "list_skills", arguments: {} });
      expect(next.isError).toBeFalsy();

      firstAnswer.resolve(Response.json(firstResponse));
      // The SDK suppresses a cancelled call's response before its handler settles, so awaiting
      // only the client call would miss a late write.
      await handlerSettled.promise;
      const result = await outcome;
      const mutations = routed.mock.calls.filter(
        ([request]) => new URL(request.url).pathname === mutationPath && request.method === "POST"
      );
      expect(mutations).toHaveLength(cancel ? 0 : 1);
      expect(firstSignal.aborted).toBe(cancel);
      if (cancel) {
        expect(result.error).toBeDefined();
      } else {
        expect(result.error).toBeUndefined();
        expect(result.result?.isError).toBeFalsy();
      }
    } finally {
      firstAnswer.resolve(Response.json(firstResponse));
      await mcpClient.close();
      await server.close();
    }
  });
});
