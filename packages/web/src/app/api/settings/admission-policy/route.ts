import { ADMISSION_POLICY_MAX_BODY_BYTES } from "@open-inspect/shared/admission-settings";
import { enforceSameOriginFetchMetadata } from "@/lib/bff-request-guard";
import { settingsProxy } from "@/lib/settings-proxy";

const proxy = settingsProxy(
  () => "/settings/admission-policy",
  "sign-in allowlist",
  {},
  { maxBodyBytes: ADMISSION_POLICY_MAX_BODY_BYTES }
);

export const GET = proxy.GET;

export const PUT: typeof proxy.PUT = (request, context) => {
  // Defense-in-depth alongside middleware: positive browser Fetch Metadata evidence only.
  const rejection = enforceSameOriginFetchMetadata(request);
  if (rejection) return Promise.resolve(rejection);
  return proxy.PUT(request, context);
};
