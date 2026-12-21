import { settingsProxy } from "@/lib/settings-proxy";

/** Covers the control plane's own GitHub calls, which run in two sequential stages. */
const GITHUB_APP_CHECK_TIMEOUT_MS = 30_000;

export const { POST } = settingsProxy(
  () => "/integration-settings/github/app-configuration/check",
  "GitHub App configuration",
  { POST: "check GitHub App configuration" },
  { timeoutMs: GITHUB_APP_CHECK_TIMEOUT_MS }
);
