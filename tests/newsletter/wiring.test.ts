import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

test("production entrypoint registers newsletter routes before the SPA fallback", () => {
  const serverIndex = readFileSync(path.resolve("server/index.ts"), "utf8");
  assert.match(serverIndex, /registerNewsletterRoutes/);
  const register = serverIndex.indexOf("registerNewsletterRoutes(app);");
  const spaFallback = serverIndex.indexOf("serveStatic(app)");
  assert.ok(register >= 0, "registerNewsletterRoutes(app) must be called");
  assert.ok(spaFallback > register, "the SPA fallback must not swallow /api/newsletter/*");
});
