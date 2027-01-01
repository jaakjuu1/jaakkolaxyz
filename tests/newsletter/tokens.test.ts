import assert from "node:assert/strict";
import { test } from "node:test";
import { signToken, verifyToken } from "../../server/newsletter-tokens";

const secret = "test-newsletter-secret-value";

function payload(overrides: Partial<Parameters<typeof signToken>[1]> = {}) {
  return {
    p: "confirm" as const,
    sid: "sub_1",
    email: "lukija@example.test",
    exp: Math.floor(Date.now() / 1000) + 3600,
    n: "nonce-1",
    ...overrides,
  };
}

test("a signed token verifies for the same purpose", () => {
  const token = signToken(secret, payload());
  const got = verifyToken(secret, token, "confirm");
  assert.ok(got);
  assert.equal(got?.sid, "sub_1");
  assert.equal(got?.email, "lukija@example.test");
});

test("a token signed for confirm is rejected as a session or unsubscribe token", () => {
  const token = signToken(secret, payload({ p: "confirm" }));
  assert.equal(verifyToken(secret, token, "session"), null);
  assert.equal(verifyToken(secret, token, "unsubscribe"), null);
  assert.equal(verifyToken(secret, token, "access"), null);
});

test("an expired token is rejected", () => {
  const token = signToken(secret, payload({ exp: Math.floor(Date.now() / 1000) - 5 }));
  assert.equal(verifyToken(secret, token, "confirm"), null);
});

test("a tampered payload is rejected", () => {
  const token = signToken(secret, payload());
  const [body, mac] = token.split(".");
  const tampered = Buffer.from(body, "base64url").toString("utf8").replace("sub_1", "sub_2");
  const forged = `${Buffer.from(tampered, "utf8").toString("base64url")}.${mac}`;
  assert.equal(verifyToken(secret, forged, "confirm"), null);
});

test("the wrong secret cannot verify a token", () => {
  const token = signToken(secret, payload());
  assert.equal(verifyToken("other-secret", token, "confirm"), null);
});
