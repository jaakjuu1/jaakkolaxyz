import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import { createHash, timingSafeEqual } from "crypto";
import fs from "fs";
import path from "path";
import { createRateLimiter } from "./contact";
import {
  cleanupUnconfirmedSignups,
  confirmSubscriber,
  createDefaultNewsletterDeps,
  deleteSubscriberByEmail,
  ensureNewsletterReady,
  getAdminIssue,
  ingestInbox,
  listAdminIssues,
  listPublishedIssues,
  newsletterAdminStatus,
  publishIssue,
  redeemAccessToken,
  requestAccessLink,
  requestSubscribe,
  seedDemoIssueIfEmpty,
  sendIssue,
  SESSION_COOKIE,
  sessionSubscriber,
  subscribeInputSchema,
  testSendIssue,
  unsubscribeByToken,
  upsertDraft,
  viewPublishedIssue,
  type NewsletterDeps,
} from "./newsletter";
import { parseIssueMarkdown } from "./newsletter-markdown";
import { newsletterSinkDir, normalizeEmail } from "./newsletter-db";
import { syncResendAudience } from "./newsletter-email";

function readCookie(req: Request): string | undefined {
  const value = req.cookies?.[SESSION_COOKIE];
  return typeof value === "string" ? value : undefined;
}

function setSessionCookie(res: Response, session: string, expiresAt: Date) {
  res.cookie(SESSION_COOKIE, session, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    expires: expiresAt,
    path: "/",
  });
}

function clearSessionCookie(res: Response) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

function noStore(res: Response) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function safeEqual(got: string, expected: string): boolean {
  const a = createHash("sha256").update(got).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function maybeNewsletterAdminToken(req: Request, res: Response): boolean {
  const expected = process.env.NEWSLETTER_ADMIN_TOKEN?.trim();
  if (!expected) {
    if (process.env.NODE_ENV === "production") {
      res.status(503).json({ error: "NEWSLETTER_ADMIN_TOKEN is required for newsletter admin" });
      return false;
    }
    return true;
  }
  const got = String(req.headers["x-newsletter-admin-token"] ?? "");
  if (!got || !safeEqual(got, expected)) {
    res.status(401).json({ error: "invalid token" });
    return false;
  }
  return true;
}

function draftAuthorized(req: Request): boolean {
  const expected = process.env.NEWSLETTER_DRAFT_TOKEN?.trim();
  if (!expected) return false;
  const header = req.get("authorization") || "";
  const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  const alt = req.get("x-newsletter-draft-token")?.trim() || "";
  return (bearer !== "" && safeEqual(bearer, expected)) || (alt !== "" && safeEqual(alt, expected));
}

function safeNextPath(value: unknown): string {
  if (typeof value !== "string") return "/uutiskirje";
  if (!value.startsWith("/uutiskirje")) return "/uutiskirje";
  if (value.includes("://") || value.includes("\\")) return "/uutiskirje";
  return value;
}

function createKeyedRateLimiter(options: {
  windowMs: number;
  max: number;
  key: (req: Request) => string | null;
}): RequestHandler {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = options.key(req);
    if (!key) return next();
    const t = Date.now();
    const recent = (hits.get(key) ?? []).filter((time) => t - time < options.windowMs);
    if (recent.length >= options.max) {
      hits.set(key, recent);
      return res.status(429).json({ success: false, message: "Too many requests, please try again later" });
    }
    recent.push(t);
    hits.set(key, recent);
    if (hits.size > 5000) {
      hits.forEach((times, stored) => {
        if (times.every((time) => t - time >= options.windowMs)) hits.delete(stored);
      });
    }
    next();
  };
}

function createGlobalRateLimiter(options: { windowMs: number; max: number }): RequestHandler {
  let hits: number[] = [];
  return (_req: Request, res: Response, next: NextFunction) => {
    const t = Date.now();
    hits = hits.filter((time) => t - time < options.windowMs);
    if (hits.length >= options.max) {
      return res.status(429).json({ success: false, message: "Too many requests, please try again later" });
    }
    hits.push(t);
    next();
  };
}

function deleteSinkMessagesFor(email: string): number {
  const dir = newsletterSinkDir();
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    const filePath = path.join(dir, name);
    if (!fs.statSync(filePath).isFile()) continue;
    const text = fs.readFileSync(filePath, "utf8");
    if (text.includes(email)) {
      fs.unlinkSync(filePath);
      removed += 1;
    }
  }
  return removed;
}

export function registerNewsletterRoutes(app: Express, depsFactory: () => NewsletterDeps = createDefaultNewsletterDeps) {
  ensureNewsletterReady();
  cleanupUnconfirmedSignups();
  const cleanupTimer = setInterval(() => {
    try {
      cleanupUnconfirmedSignups();
    } catch (error) {
      console.error("[newsletter] pending cleanup failed:", error);
    }
  }, 60 * 60 * 1000);
  cleanupTimer.unref();
  if (process.env.NEWSLETTER_SEED_DEMO === "1") {
    seedDemoIssueIfEmpty();
  } else {
    ingestInbox();
  }

  const rateMax = process.env.NODE_ENV === "test" ? 1000 : 5;
  const subscribeLimit = createRateLimiter({ windowMs: 10 * 60 * 1000, max: rateMax });
  const loginLimit = createRateLimiter({ windowMs: 10 * 60 * 1000, max: rateMax });
  const subscribeEmailLimit = createKeyedRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: process.env.NODE_ENV === "test" ? 1000 : 3,
    key: (req) => (typeof req.body?.email === "string" ? normalizeEmail(req.body.email) : null),
  });
  const loginEmailLimit = createKeyedRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: process.env.NODE_ENV === "test" ? 1000 : 3,
    key: (req) => (typeof req.body?.email === "string" ? normalizeEmail(req.body.email) : null),
  });
  const subscribeGlobal = createGlobalRateLimiter({ windowMs: 10 * 60 * 1000, max: process.env.NODE_ENV === "test" ? 5000 : 30 });
  const loginGlobal = createGlobalRateLimiter({ windowMs: 10 * 60 * 1000, max: process.env.NODE_ENV === "test" ? 5000 : 30 });

  app.get("/dashboard/newsletter", (_req, res) => {
    res.sendFile(path.resolve(process.cwd(), "public-static", "dashboard", "newsletter.html"));
  });
  app.get("/dashboard/newsletter/", (_req, res) => {
    res.redirect(302, "/dashboard/newsletter");
  });

  app.post("/api/newsletter/subscribe", subscribeLimit, subscribeGlobal, subscribeEmailLimit, async (req, res) => {
    noStore(res);
    const parsed = subscribeInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ success: false, message: "Tarkista sähköpostiosoite." });
    }
    try {
      const deps = depsFactory();
      await requestSubscribe(deps, parsed.data);
      return res.status(201).json({
        success: true,
        message: "Jos osoite on kelvollinen, lähetimme vahvistuslinkin. Tarkista postilaatikko.",
      });
    } catch (error: any) {
      console.error("[newsletter] subscribe failed:", error?.message ?? error);
      return res.status(500).json({ success: false, message: "Tilaus epäonnistui. Yritä myöhemmin." });
    }
  });

  app.post("/api/newsletter/login", loginLimit, loginGlobal, loginEmailLimit, async (req, res) => {
    noStore(res);
    const email = typeof req.body?.email === "string" ? req.body.email : "";
    try {
      const deps = depsFactory();
      if (email) await requestAccessLink(deps, email);
      return res.status(201).json({
        success: true,
        message: "Jos osoite kuuluu vahvistetulle tilaajalle, lähetimme kirjautumislinkin.",
      });
    } catch (error: any) {
      console.error("[newsletter] login mail failed:", error?.message ?? error);
      return res.status(500).json({ success: false, message: "Linkin lähetys epäonnistui." });
    }
  });

  app.get("/api/newsletter/session", (req, res) => {
    noStore(res);
    try {
      const deps = depsFactory();
      const sub = sessionSubscriber(deps, readCookie(req));
      return res.json({ success: true, subscribed: Boolean(sub) });
    } catch {
      return res.json({ success: true, subscribed: false });
    }
  });

  app.post("/api/newsletter/logout", (_req, res) => {
    clearSessionCookie(res);
    return res.json({ success: true });
  });

  app.get("/api/newsletter/issues", (_req, res) => {
    noStore(res);
    return res.json({ success: true, data: listPublishedIssues() });
  });

  app.get("/api/newsletter/issues/:slug", (req, res) => {
    noStore(res);
    try {
      const deps = depsFactory();
      const view = viewPublishedIssue(deps, req.params.slug, readCookie(req));
      if (!view) return res.status(404).json({ success: false, message: "Numeroa ei löytynyt." });
      return res.json({ success: true, data: view });
    } catch {
      const issue = listPublishedIssues().find((row) => row.slug === req.params.slug);
      if (!issue) return res.status(404).json({ success: false, message: "Numeroa ei löytynyt." });
      return res.json({ success: true, data: { ...issue, gated: true } });
    }
  });

  app.get("/api/newsletter/confirm", (req, res) => {
    noStore(res);
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const publicUrl = process.env.NEWSLETTER_PUBLIC_URL?.replace(/\/$/, "") || "";
    return res.redirect(302, `${publicUrl}/uutiskirje/vahvista?token=${encodeURIComponent(token)}`);
  });

  app.post("/api/newsletter/confirm", async (req, res) => {
    noStore(res);
    try {
      const deps = depsFactory();
      const token = req.body?.token ?? req.query.token;
      const result = await confirmSubscriber(deps, token);
      if (!result.ok) {
        return res.redirect(302, `${deps.publicUrl}/uutiskirje/vahvistettu?tila=virhe`);
      }
      setSessionCookie(res, result.session, result.expiresAt);
      return res.redirect(302, `${deps.publicUrl}/uutiskirje/vahvistettu?tila=ok`);
    } catch {
      return res.redirect(302, "/uutiskirje/vahvistettu?tila=virhe");
    }
  });

  app.get("/api/newsletter/access", (req, res) => {
    noStore(res);
    try {
      const deps = depsFactory();
      const result = redeemAccessToken(deps, req.query.token);
      const next = safeNextPath(req.query.next);
      if (!result.ok) {
        return res.redirect(302, `${deps.publicUrl}/uutiskirje?tila=linkki-vanhentunut`);
      }
      setSessionCookie(res, result.session, result.expiresAt);
      return res.redirect(302, `${deps.publicUrl}${next}`);
    } catch {
      return res.redirect(302, "/uutiskirje?tila=linkki-vanhentunut");
    }
  });

  app.get("/api/newsletter/unsubscribe", (req, res) => {
    noStore(res);
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const publicUrl = process.env.NEWSLETTER_PUBLIC_URL?.replace(/\/$/, "") || "";
    return res.redirect(302, `${publicUrl}/uutiskirje/peru?token=${encodeURIComponent(token)}`);
  });

  app.post("/api/newsletter/unsubscribe", async (req, res) => {
    noStore(res);
    try {
      const deps = depsFactory();
      const token = req.query.token ?? req.body?.token;
      const result = await unsubscribeByToken(deps, token);
      clearSessionCookie(res);
      const oneClick = req.body?.["List-Unsubscribe"] === "One-Click" || req.body?.listUnsubscribe === "One-Click";
      const wantsHtml = !oneClick && ((req.get("accept") || "").includes("text/html") || typeof req.body?.token === "string");
      if (!result.ok) {
        if (wantsHtml) return res.redirect(302, `${deps.publicUrl}/uutiskirje/peruttu?tila=virhe`);
        return res.status(400).json({ success: false });
      }
      if (wantsHtml) return res.redirect(302, `${deps.publicUrl}/uutiskirje/peruttu?tila=ok`);
      return res.status(200).json({ success: true });
    } catch {
      return res.status(500).json({ success: false });
    }
  });

  app.post("/api/newsletter/drafts", (req, res) => {
    noStore(res);
    if (!process.env.NEWSLETTER_DRAFT_TOKEN?.trim()) {
      return res.status(503).json({ success: false, message: "NEWSLETTER_DRAFT_TOKEN is not set" });
    }
    if (!draftAuthorized(req)) {
      return res.status(401).json({ success: false, message: "unauthorized" });
    }
    try {
      let draft;
      if (typeof req.body?.markdown === "string" && req.body.markdown.includes("---")) {
        const parsed = parseIssueMarkdown(req.body.markdown);
        draft = upsertDraft({ ...parsed, markdown: parsed.body, source: "api" });
      } else {
        const slug = String(req.body?.slug ?? "");
        const title = String(req.body?.title ?? "");
        const date = String(req.body?.date ?? "");
        const teaser = String(req.body?.teaser ?? "");
        const markdown = String(req.body?.body ?? req.body?.markdown ?? "");
        draft = upsertDraft({ slug, title, date, teaser, markdown, source: "api" });
      }
      return res.status(draft.created ? 201 : 200).json({
        success: true,
        data: { slug: draft.slug, status: "draft", created: draft.created },
      });
    } catch (error: any) {
      const status = error?.status === 409 ? 409 : 400;
      return res.status(status).json({ success: false, message: error?.message ?? "invalid draft" });
    }
  });

  app.get("/api/dashboard/newsletter/status", (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    noStore(res);
    return res.json({ success: true, data: newsletterAdminStatus() });
  });

  app.get("/api/dashboard/newsletter/issues", (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    noStore(res);
    return res.json({ success: true, data: listAdminIssues() });
  });

  app.get("/api/dashboard/newsletter/issues/:slug", (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    noStore(res);
    const issue = getAdminIssue(req.params.slug);
    if (!issue) return res.status(404).json({ success: false, message: "not found" });
    return res.json({ success: true, data: issue });
  });

  app.post("/api/dashboard/newsletter/issues/:slug/publish", (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    const result = publishIssue(req.params.slug);
    if (!result.ok) return res.status(404).json({ success: false, message: result.reason });
    return res.json({ success: true });
  });

  app.post("/api/dashboard/newsletter/ingest", (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    return res.json({ success: true, data: ingestInbox() });
  });

  app.post("/api/dashboard/newsletter/cleanup", (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    return res.json({ success: true, deleted: cleanupUnconfirmedSignups() });
  });

  app.post("/api/dashboard/newsletter/subscribers/delete", async (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    if (req.body?.confirm !== true) {
      return res.status(400).json({ success: false, message: "delete requires confirm: true" });
    }
    const email = typeof req.body?.email === "string" ? normalizeEmail(req.body.email) : "";
    const deleted = deleteSubscriberByEmail(email);
    const sinkRemoved = email ? deleteSinkMessagesFor(email) : 0;
    if (deleted && email) {
    await syncResendAudience({ email, action: "remove" });
    }
    return res.json({ success: true, deleted, sinkRemoved });
  });

  app.post("/api/dashboard/newsletter/issues/:slug/test-send", async (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    const email = typeof req.body?.email === "string" ? req.body.email : "";
    try {
      const deps = depsFactory();
      const result = await testSendIssue(deps, req.params.slug, email);
      if (!result.ok) return res.status(400).json({ success: false, message: result.reason });
      return res.json({ success: true, message: "Testilähetys kirjattiin (ei merkitse numeroa lähetetyksi)." });
    } catch (error: any) {
      return res.status(502).json({ success: false, message: error?.message ?? "test send failed" });
    }
  });

  app.post("/api/dashboard/newsletter/issues/:slug/send", async (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    if (req.body?.confirm !== true) {
      return res.status(400).json({ success: false, message: "send requires confirm: true" });
    }
    try {
      const deps = depsFactory();
      const result = await sendIssue(deps, req.params.slug);
      if (!result.ok) return res.status(result.status).json({ success: false, message: result.reason });
      return res.json({
        success: true,
        alreadySent: result.alreadySent,
        recipientCount: result.recipientCount,
      });
    } catch (error: any) {
      return res.status(502).json({ success: false, message: error?.message ?? "send failed" });
    }
  });

  app.get("/api/dashboard/newsletter/sink", async (req, res) => {
    if (!maybeNewsletterAdminToken(req, res)) return;
    noStore(res);
    if (process.env.NEWSLETTER_EMAIL_MODE === "resend") {
      return res.status(404).json({ success: false, message: "sink is off" });
    }
    const fs = await import("fs");
    const { newsletterSinkDir } = await import("./newsletter-db");
    const dir = newsletterSinkDir();
    if (!fs.existsSync(dir)) return res.json({ success: true, data: [] });
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .reverse();
    const data = files.map((name) => JSON.parse(fs.readFileSync(`${dir}/${name}`, "utf8")));
    return res.json({ success: true, data });
  });
}
