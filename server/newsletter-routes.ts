import type { Express, Request, Response } from "express";
import path from "path";
import { createRateLimiter } from "./contact";
import {
  confirmSubscriber,
  createDefaultNewsletterDeps,
  ensureNewsletterReady,
  getAdminIssue,
  ingestInbox,
  listAdminIssues,
  listPublishedIssues,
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
}

function maybeDashboardToken(req: Request, res: Response): boolean {
  const expected = process.env.DASHBOARD_API_TOKEN?.trim();
  if (!expected) {
    if (process.env.NODE_ENV === "production") {
      res.status(503).json({ error: "DASHBOARD_API_TOKEN is required for newsletter admin" });
      return false;
    }
    return true;
  }
  const got = req.headers["x-dashboard-token"];
  if (got !== expected) {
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
  return bearer === expected || alt === expected;
}

function safeNextPath(value: unknown): string {
  if (typeof value !== "string") return "/uutiskirje";
  if (!value.startsWith("/uutiskirje")) return "/uutiskirje";
  if (value.includes("://") || value.includes("\\")) return "/uutiskirje";
  return value;
}

export function registerNewsletterRoutes(app: Express, depsFactory: () => NewsletterDeps = createDefaultNewsletterDeps) {
  ensureNewsletterReady();
  if (process.env.NEWSLETTER_SEED_DEMO === "1") {
    seedDemoIssueIfEmpty();
  } else {
    ingestInbox();
  }

  const rateMax = process.env.NODE_ENV === "test" ? 1000 : 5;
  const subscribeLimit = createRateLimiter({ windowMs: 10 * 60 * 1000, max: rateMax });
  const loginLimit = createRateLimiter({ windowMs: 10 * 60 * 1000, max: rateMax });

  app.get("/dashboard/newsletter", (_req, res) => {
    res.sendFile(path.resolve(process.cwd(), "public-static", "dashboard", "newsletter.html"));
  });
  app.get("/dashboard/newsletter/", (_req, res) => {
    res.redirect(302, "/dashboard/newsletter");
  });

  app.post("/api/newsletter/subscribe", subscribeLimit, async (req, res) => {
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

  app.post("/api/newsletter/login", loginLimit, async (req, res) => {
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

  app.get("/api/newsletter/confirm", async (req, res) => {
    noStore(res);
    try {
      const deps = depsFactory();
      const result = await confirmSubscriber(deps, req.query.token);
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

  const handleUnsubscribe = async (req: Request, res: Response) => {
    noStore(res);
    try {
      const deps = depsFactory();
      const token = req.query.token ?? req.body?.token;
      const result = await unsubscribeByToken(deps, token);
      clearSessionCookie(res);
      const wantsHtml = req.method === "GET" || (req.get("accept") || "").includes("text/html");
      if (!result.ok) {
        if (wantsHtml) return res.redirect(302, `${deps.publicUrl}/uutiskirje/peruttu?tila=virhe`);
        return res.status(400).json({ success: false });
      }
      if (wantsHtml) return res.redirect(302, `${deps.publicUrl}/uutiskirje/peruttu?tila=ok`);
      return res.status(200).json({ success: true });
    } catch {
      return res.status(500).json({ success: false });
    }
  };

  app.get("/api/newsletter/unsubscribe", handleUnsubscribe);
  app.post("/api/newsletter/unsubscribe", handleUnsubscribe);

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

  app.get("/api/dashboard/newsletter/issues", (req, res) => {
    if (!maybeDashboardToken(req, res)) return;
    noStore(res);
    return res.json({ success: true, data: listAdminIssues() });
  });

  app.get("/api/dashboard/newsletter/issues/:slug", (req, res) => {
    if (!maybeDashboardToken(req, res)) return;
    noStore(res);
    const issue = getAdminIssue(req.params.slug);
    if (!issue) return res.status(404).json({ success: false, message: "not found" });
    return res.json({ success: true, data: issue });
  });

  app.post("/api/dashboard/newsletter/issues/:slug/publish", (req, res) => {
    if (!maybeDashboardToken(req, res)) return;
    const result = publishIssue(req.params.slug);
    if (!result.ok) return res.status(404).json({ success: false, message: result.reason });
    return res.json({ success: true });
  });

  app.post("/api/dashboard/newsletter/ingest", (req, res) => {
    if (!maybeDashboardToken(req, res)) return;
    return res.json({ success: true, data: ingestInbox() });
  });

  app.post("/api/dashboard/newsletter/issues/:slug/test-send", async (req, res) => {
    if (!maybeDashboardToken(req, res)) return;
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
    if (!maybeDashboardToken(req, res)) return;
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
    if (!maybeDashboardToken(req, res)) return;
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
