import { NextResponse } from "next/server";

const PRIVATE_NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

/** Safe HTTP methods per RFC 9110 that do not mutate state. */
const SAFE_API_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The only BFF mutation route that accepts multipart form uploads instead of JSON. */
const SESSION_ATTACHMENT_UPLOAD_PATH = /^\/api\/sessions\/[A-Za-z0-9-]+\/attachments$/;

export function isStateChangingMethod(method: string): boolean {
  return !SAFE_API_METHODS.has(method.toUpperCase());
}

/** Extracts the lowercase media type without parameters, or null when the header is absent. */
export function parseMediaType(contentType: string | null): string | null {
  if (contentType === null) return null;
  return contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function isJsonContentType(contentType: string | null): boolean {
  return parseMediaType(contentType) === "application/json";
}

function isMultipartUploadRoute(method: string, pathname: string): boolean {
  return method.toUpperCase() === "POST" && SESSION_ATTACHMENT_UPLOAD_PATH.test(pathname);
}

/**
 * Reports whether headers indicate a non-empty request body.
 * Treats malformed or non-zero Content-Length and any Transfer-Encoding as carrying a body.
 */
export function hasDeclaredRequestBody(headers: Headers): boolean {
  if (headers.has("transfer-encoding")) return true;
  const contentLength = headers.get("content-length");
  return contentLength !== null && contentLength.trim() !== "0";
}

function unsupportedMediaTypeResponse(expected: string): NextResponse {
  return NextResponse.json(
    { error: `Content-Type must be ${expected}` },
    { status: 415, headers: PRIVATE_NO_STORE_HEADERS }
  );
}

/**
 * Requires positive browser Fetch Metadata evidence (`Sec-Fetch-Site: same-origin`).
 * Host and forwarded headers are not trusted as origin evidence.
 */
export function enforceSameOriginFetchMetadata(
  request: Pick<Request, "headers">
): NextResponse | null {
  if (request.headers.get("sec-fetch-site") !== "same-origin") {
    return NextResponse.json(
      { error: "Same-origin Fetch Metadata is required" },
      { status: 403, headers: PRIVATE_NO_STORE_HEADERS }
    );
  }
  return null;
}

/**
 * Enforces `Content-Type: application/json` on JSON mutation requests.
 *
 * When `allowEmptyBody` is true, requests without a `Content-Type` header are permitted only when
 * no request body is declared (e.g. bodyless `DELETE` or lifecycle `POST` actions). Any supplied
 * non-JSON `Content-Type` is rejected with 415.
 */
export function enforceJsonBodyContentType(
  request: Pick<Request, "headers">,
  options: { allowEmptyBody?: boolean } = {}
): NextResponse | null {
  const contentType = request.headers.get("content-type");
  if (contentType !== null) {
    return isJsonContentType(contentType) ? null : unsupportedMediaTypeResponse("application/json");
  }
  if (!options.allowEmptyBody || hasDeclaredRequestBody(request.headers)) {
    return unsupportedMediaTypeResponse("application/json");
  }
  return null;
}

/**
 * Enforces `Content-Type` on state-changing `/api/*` requests in middleware.
 */
export function enforceMutationContentType(
  request: Pick<Request, "method" | "headers">,
  pathname: string
): NextResponse | null {
  if (!isStateChangingMethod(request.method)) return null;

  if (isMultipartUploadRoute(request.method, pathname)) {
    return parseMediaType(request.headers.get("content-type")) === "multipart/form-data"
      ? null
      : unsupportedMediaTypeResponse("multipart/form-data");
  }

  return enforceJsonBodyContentType(request, { allowEmptyBody: true });
}

/**
 * Central Fetch Metadata and media-type guard for state-changing BFF `/api/*` requests.
 * Safe methods (`GET`, `HEAD`, `OPTIONS`) pass through untouched.
 */
export function enforceApiMutationRequest(
  request: Pick<Request, "method" | "headers">,
  pathname: string
): NextResponse | null {
  if (!isStateChangingMethod(request.method)) return null;

  return enforceSameOriginFetchMetadata(request) ?? enforceMutationContentType(request, pathname);
}
