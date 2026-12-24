import assert from "node:assert/strict";
import test from "node:test";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server.js";
import nextConfig from "../next.config.ts";

async function configuredHeaders(path) {
  const url = `https://festival.example.test${path}`;
  return (await unstable_getResponseFromNextConfig({ url, nextConfig })).headers;
}

test("pages, APIs and static files carry the browser security headers", async () => {
  for (const path of [
    "/",
    "/en/",
    "/de/planner/",
    "/api/auth/me/",
    "/sw.js",
    "/share/plan1-example/",
  ]) {
    const headers = await configuredHeaders(path);
    const policy = headers.get("content-security-policy")?.split("; ") ?? [];
    assert.equal(headers.get("x-content-type-options"), "nosniff", path);
    assert.ok(policy.includes("frame-ancestors 'none'"), path);
    assert.ok(policy.includes("base-uri 'self'"), path);
    assert.ok(policy.includes("object-src 'none'"), path);
    // Subdomains and the preload list need a separate decision by the operator.
    assert.match(headers.get("strict-transport-security") ?? "", /^max-age=[1-9]\d*$/, path);
  }
});

test("the site-wide rule leaves stricter referrer policies in force", async () => {
  // Next.js drops a route's own header when next.config.ts already set the same name.
  for (const path of [
    "/api/auth/google/callback/",
    "/api/calendar/feed/",
    "/api/analytics/page-view/",
  ])
    assert.equal((await configuredHeaders(path)).get("referrer-policy"), null, path);
  for (const path of ["/share/plan1-example/", "/api/share/plan1-example/"])
    assert.equal((await configuredHeaders(path)).get("referrer-policy"), "no-referrer", path);
});
