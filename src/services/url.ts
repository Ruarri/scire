import { Context } from "hono";
import { Env } from "../types.js";

// Build the external (public-facing) URL for a path on
// this app. Behind a proxy like Render's, the container
// sees incoming requests as plain HTTP on localhost —
// c.req.url reflects the internal path, not the external
// URL the browser actually sees. We trust X-Forwarded-Proto
// and X-Forwarded-Host (both Render and most reverse
// proxies set them correctly), falling back to Host and
// the URL's own scheme when those headers aren't present
// (local dev).
//
// Used for OAuth redirect URIs where the string MUST match
// byte-for-byte what was authorized in the provider's
// allowlist — a protocol mismatch is enough to fail.
export function externalUrl(
  c: Context<{ Bindings: Env }>,
  path: string
): string {
  const proto =
    c.req.header("X-Forwarded-Proto") ||
    (c.req.url.startsWith("https://") ? "https" : "http");
  const host =
    c.req.header("X-Forwarded-Host") ||
    c.req.header("Host") ||
    new URL(c.req.url).host;
  return `${proto}://${host}${path}`;
}
