import { enforceSameOriginFetchMetadata } from "@/lib/bff-request-guard";
import { settingsProxy } from "@/lib/settings-proxy";

const proxy = settingsProxy(
  () => "/settings/personal-access-token-policy",
  "personal access token policy"
);

export const GET = proxy.GET;

export const PUT: typeof proxy.PUT = (request, context) => {
  // The policy can switch off every token in the workspace, so keep a route-level
  // defense-in-depth Fetch Metadata check alongside middleware.
  const rejection = enforceSameOriginFetchMetadata(request);
  if (rejection) return Promise.resolve(rejection);
  return proxy.PUT(request, context);
};
