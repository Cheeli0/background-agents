import { beforeEach, describe, expect, it } from "vitest";
import { githubAppConfigurationReportSchema } from "@open-inspect/shared/types/github-app-configuration";
import { cleanD1Tables } from "./cleanup";
import { serviceFetch, serviceFetchWithBindings } from "./helpers";

const URL = "https://test.local/integration-settings/github/app-configuration/check";

describe("POST /integration-settings/github/app-configuration/check (integration)", () => {
  beforeEach(cleanD1Tables);

  it("tells an owner the control plane has no App credentials, without calling GitHub", async () => {
    const response = await serviceFetchWithBindings(
      {
        GITHUB_APP_ID: undefined,
        GITHUB_APP_PRIVATE_KEY: undefined,
        GITHUB_APP_INSTALLATION_ID: undefined,
      },
      URL,
      { method: "POST" }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(githubAppConfigurationReportSchema.parse(await response.json())).toMatchObject({
      status: "unavailable",
      problems: [{ code: "credentials_missing", severity: "error" }],
    });
  });

  it("requires integrations.manage, which a member lacks", async () => {
    const response = await serviceFetch(URL, {
      method: "POST",
      as: { userId: "66666666666666666666666666666666", role: "member" },
    });

    expect(response.status).toBe(403);
  });

  it("is a POST only", async () => {
    expect((await serviceFetch(URL)).status).toBe(404);
  });
});
