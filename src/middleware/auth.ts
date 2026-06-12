import { Context, Next } from "hono";
import { Env } from "../types.js";

export async function basicAuth(
  c: Context<{ Bindings: Env }>,
  next: Next
) {
  // Skip auth for health check and OAuth callback
  if (
    c.req.path === "/health" ||
    c.req.path === "/auth/google/callback"
  ) {
    return next();
  }

  const expectedUser = c.env.BASIC_AUTH_USER;
  const expectedPass = c.env.BASIC_AUTH_PASS;

  // If no auth configured, allow access ONLY in non-prod.
  // In production a missing credential is a misconfigured
  // deploy — fail closed with 503 rather than silently
  // serving the admin UI to the entire internet.
  if (!expectedUser || !expectedPass) {
    if (process.env.NODE_ENV === "production") {
      return c.text(
        "Service misconfigured: BASIC_AUTH_USER / BASIC_AUTH_PASS not set",
        503
      );
    }
    return next();
  }

  const auth = c.req.header("Authorization");
  if (!auth || !auth.startsWith("Basic ")) {
    return unauthorizedResponse(c);
  }

  const decoded = atob(auth.slice(6));
  const colonIdx = decoded.indexOf(":");
  if (colonIdx === -1) {
    return unauthorizedResponse(c);
  }

  const user = decoded.slice(0, colonIdx);
  const pass = decoded.slice(colonIdx + 1);

  if (user !== expectedUser || pass !== expectedPass) {
    return unauthorizedResponse(c);
  }

  return next();
}

function unauthorizedResponse(c: Context) {
  return c.text("Unauthorized", 401, {
    "WWW-Authenticate": 'Basic realm="Scire Admin"',
  });
}
