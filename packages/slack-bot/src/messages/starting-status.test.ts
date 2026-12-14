import { describe, expect, it, vi } from "vitest";
import { setAgentSessionStatusBestEffort } from "../activity-status";
import type { Env } from "../types";
import { createStartingStatus } from "./blocks";

vi.mock("../activity-status", () => ({ setAgentSessionStatusBestEffort: vi.fn() }));

describe("starting status", () => {
  it("settles written() only once a slow processing write has landed", async () => {
    let land!: () => void;
    vi.mocked(setAgentSessionStatusBestEffort).mockImplementationOnce(
      () => new Promise<void>((resolve) => (land = resolve))
    );
    const status = createStartingStatus(() => {}, {} as Env, "C123");
    status.show("1.0", "fix login");

    let written = false;
    const done = status.written().then(() => (written = true));
    await Promise.resolve();
    expect(written).toBe(false);

    land();
    await done;
    expect(written).toBe(true);
  });

  it("settles at once when nothing was shown", async () => {
    const status = createStartingStatus(() => {}, {} as Env, "C123");
    await expect(status.written()).resolves.toBeUndefined();
  });

  it("marks the thread closed, keeps, or clears, as the request's check says", async () => {
    const statusOf = async (next: "active" | "closed" | "keep") => {
      vi.mocked(setAgentSessionStatusBestEffort).mockClear().mockResolvedValue(undefined);
      const status = createStartingStatus(() => {}, {} as Env, "C123");
      status.show("1.0");
      status.clear(async () => next);
      await status.written();
      return vi.mocked(setAgentSessionStatusBestEffort).mock.calls.map((call) => call[3]);
    };
    expect(await statusOf("closed")).toEqual(["processing", "closed"]);
    expect(await statusOf("keep")).toEqual(["processing"]);
    expect(await statusOf("active")).toEqual(["processing", "active"]);
  });
});
