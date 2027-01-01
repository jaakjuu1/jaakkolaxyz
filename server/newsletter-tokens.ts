import { createHmac, timingSafeEqual } from "crypto";

export const TOKEN_PURPOSES = ["confirm", "access", "session", "unsubscribe"] as const;
export type TokenPurpose = (typeof TOKEN_PURPOSES)[number];

export interface TokenPayload {
  p: TokenPurpose;
  /** Subscriber id. */
  sid: string;
  /** Lowercased email, bound into the signature so a stolen id is not enough. */
  email: string;
  exp: number;
  n: string;
  /** Unsubscribe tokens bind to consent_confirmed_at so an old link cannot cancel a later re-subscribe. */
  g?: number;
}

function b64url(buf: Buffer | string): string {
  const b = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
  return b.toString("base64url");
}

function sign(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("base64url");
}

export function signToken(secret: string, payload: TokenPayload): string {
  if (!secret) throw new Error("NEWSLETTER_TOKEN_SECRET is required to sign tokens");
  const body = b64url(JSON.stringify(payload));
  return `${body}.${sign(secret, body)}`;
}

export function verifyToken(
  secret: string,
  token: unknown,
  purpose: TokenPurpose,
  nowMs: number = Date.now(),
): TokenPayload | null {
  if (!secret || typeof token !== "string" || !token.includes(".")) return null;
  const dot = token.lastIndexOf(".");
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  if (!body || !mac) return null;
  const expected = sign(secret, body);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let payload: TokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
  } catch {
    return null;
  }
  if (payload.p !== purpose) return null;
  if (typeof payload.sid !== "string" || typeof payload.email !== "string") return null;
  if (typeof payload.exp !== "number" || typeof payload.n !== "string") return null;
  if (payload.g !== undefined && typeof payload.g !== "number") return null;
  if (payload.exp * 1000 <= nowMs) return null;
  return payload;
}

export const TOKEN_TTL_SECONDS: Record<TokenPurpose, number> = {
  confirm: 48 * 60 * 60,
  access: 30 * 60,
  session: 30 * 24 * 60 * 60,
  unsubscribe: 10 * 365 * 24 * 60 * 60,
};
