import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { controlPlaneUserFetch } from "@/lib/control-plane";
import { POST } from "./route";

vi.mock("@/lib/control-plane", () => ({ controlPlaneUserFetch: vi.fn() }));

const context = { params: Promise.resolve({}) };

function postRequest(headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/integrations/github/app-configuration/check", {
    method: "POST",
    headers: { Cookie: "__Secure-openinspect.session_token=session.signature", ...headers },
  });
}

describe("GitHub App configuration check proxy", () => {
  beforeEach(() => vi.resetAllMocks());

  it("posts to the control plane check route and relays the report", async () => {
    const report = { status: "ok", problems: [] };
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(Response.json(report));

    const response = await POST(postRequest(), context);

    expect(controlPlaneUserFetch).toHaveBeenCalledWith(
      "/integration-settings/github/app-configuration/check",
      { method: "POST", body: "" },
      { timeoutMs: 30_000 }
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual(report);
  });

  it("relays a permission denial unchanged", async () => {
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(
      Response.json({ error: "Forbidden" }, { status: 403 })
    );

    const response = await POST(postRequest(), context);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Forbidden" });
  });

  it("answers 401 without calling the control plane when there is no session cookie", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/integrations/github/app-configuration/check", {
        method: "POST",
      }),
      context
    );

    expect(response.status).toBe(401);
    expect(controlPlaneUserFetch).not.toHaveBeenCalled();
  });

  it("answers a transport failure with the named action", async () => {
    vi.mocked(controlPlaneUserFetch).mockRejectedValue(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await POST(postRequest(), context);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Failed to check GitHub App configuration",
    });
  });
});
