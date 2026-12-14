/** A stand-in control-plane client for tests of the MCP tools. */

import { vi } from "vitest";
import type { ControlPlaneClient } from "./client";

/** A control-plane client whose requests are recorded and answered by the handlers given. */
export function fakeToolClient(
  handlers: {
    get?: (path: string, query?: unknown) => unknown;
    post?: (path: string, body?: unknown, options?: unknown) => unknown;
    patch?: (path: string, body?: unknown) => unknown;
  },
  webAppUrl: string | null = null
) {
  const get = vi.fn(async (path: string, query?: unknown) => handlers.get?.(path, query));
  const post = vi.fn(async (path: string, body?: unknown, options?: unknown) =>
    handlers.post?.(path, body, options)
  );
  const patch = vi.fn(async (path: string, body?: unknown) => handlers.patch?.(path, body));
  const client = {
    get,
    post,
    patch,
    webAppUrl,
    withSignal: () => client,
  } as unknown as ControlPlaneClient;
  return { client, get, post, patch };
}
