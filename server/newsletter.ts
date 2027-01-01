import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";
import { z } from "zod";
import {
  CONSENT_TEXT_VERSION,
  ensurePrivateDir,
  initNewsletterSchema,
  newNewsletterId,
  newsletterInboxDir,
  normalizeEmail,
  nowSeconds,
  openNewsletterDb,
  PENDING_SIGNUP_TTL_SECONDS,
} from "./newsletter-db";
import { emailMode } from "./newsletter-email";
import {
  buildAccessEmail,
  buildConfirmEmail,
  buildIssueEmail,
  createDefaultMailer,
  newsletterFromAddress,
  publicSiteUrl,
  sendWithRetry,
  syncResendAudience,
  type NewsletterMailer,
} from "./newsletter-email";
import { isIssueSlug, parseIssueMarkdown, renderIssueHtml } from "./newsletter-markdown";
import {
  signToken,
  TOKEN_TTL_SECONDS,
  verifyToken,
  type TokenPayload,
  type TokenPurpose,
} from "./newsletter-tokens";

export const SESSION_COOKIE = "nl_session";

export const subscribeInputSchema = z.object({
  email: z.string().trim().email().max(254),
  website: z.string().max(200).optional().default(""),
});

export interface NewsletterDeps {
  secret: string;
  mailer: NewsletterMailer;
  from: string;
  publicUrl: string;
  now?: () => number;
  log?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  paceMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PublicIssue {
  slug: string;
  title: string;
  date: string;
  teaser: string;
}

export interface IssueView extends PublicIssue {
  gated: boolean;
  html?: string;
}

interface SubscriberRow {
  id: string;
  email: string;
  status: string;
  consent_requested_at: number;
  consent_confirmed_at: number | null;
  unsubscribed_at: number | null;
  confirm_nonce: string | null;
  unsub_generation: number;
  consent_text_version: string | null;
}

interface IssueRow {
  id: string;
  slug: string;
  title: string;
  issue_date: string;
  teaser: string;
  body_markdown: string;
  status: string;
  published_at: number | null;
  created_at: number;
  updated_at: number;
  source: string;
}

function raw() {
  return openNewsletterDb().sqlite;
}

function nonce(): string {
  return randomBytes(16).toString("hex");
}

export function createDefaultNewsletterDeps(env: NodeJS.ProcessEnv = process.env): NewsletterDeps {
  const secret = env.NEWSLETTER_TOKEN_SECRET?.trim();
  if (!secret) {
    throw new Error("NEWSLETTER_TOKEN_SECRET is required");
  }
  return {
    secret,
    mailer: createDefaultMailer(env),
    from: newsletterFromAddress(env),
    publicUrl: publicSiteUrl(env),
    env,
    log: (message) => console.log(`[newsletter] ${message}`),
  };
}

function clock(deps: NewsletterDeps): number {
  return deps.now?.() ?? Date.now();
}

function issueToken(
  deps: NewsletterDeps,
  purpose: TokenPurpose,
  subscriber: {
    id: string;
    email: string;
    unsub_generation?: number | null;
    consent_confirmed_at?: number | null;
  },
  extraNonce?: string,
): string {
  const now = clock(deps);
  const payload: TokenPayload = {
    p: purpose,
    sid: subscriber.id,
    email: subscriber.email,
    exp: Math.floor(now / 1000) + TOKEN_TTL_SECONDS[purpose],
    n: extraNonce ?? nonce(),
  };
  if (purpose === "unsubscribe" || purpose === "session") {
    payload.g = subscriber.unsub_generation ?? 0;
  }
  if (purpose === "unsubscribe") {
    payload.n = `unsub-${subscriber.id}-${payload.g}`;
    // Fixed expiry from the stored confirm timestamp so retries keep the same payload.
    const issuedAt = subscriber.consent_confirmed_at ?? 0;
    payload.exp = issuedAt + TOKEN_TTL_SECONDS.unsubscribe;
  }
  return signToken(deps.secret, payload);
}

function getSubscriberById(id: string): SubscriberRow | undefined {
  return raw().prepare("SELECT * FROM newsletter_subscribers WHERE id = ?").get(id) as SubscriberRow | undefined;
}

function getSubscriberByEmail(email: string): SubscriberRow | undefined {
  return raw()
    .prepare("SELECT * FROM newsletter_subscribers WHERE email = ?")
    .get(normalizeEmail(email)) as SubscriberRow | undefined;
}

function consumeNonce(purpose: TokenPurpose, n: string, nowMs: number): boolean {
  try {
    raw()
      .prepare("INSERT INTO newsletter_used_tokens (nonce, purpose, used_at) VALUES (?, ?, ?)")
      .run(n, purpose, nowSeconds(nowMs));
    return true;
  } catch {
    return false;
  }
}

export function listPublishedIssues(): PublicIssue[] {
  const rows = raw()
    .prepare(
      "SELECT slug, title, issue_date, teaser FROM newsletter_issues WHERE status = 'published' ORDER BY issue_date DESC, created_at DESC",
    )
    .all() as Array<{ slug: string; title: string; issue_date: string; teaser: string }>;
  return rows.map((row) => ({
    slug: row.slug,
    title: row.title,
    date: row.issue_date,
    teaser: row.teaser,
  }));
}

export function getPublishedIssue(slug: string): IssueRow | undefined {
  if (!isIssueSlug(slug)) return undefined;
  return raw()
    .prepare("SELECT * FROM newsletter_issues WHERE slug = ? AND status = 'published'")
    .get(slug) as IssueRow | undefined;
}

export function sessionSubscriber(deps: NewsletterDeps, cookie: unknown): SubscriberRow | null {
  const payload = verifyToken(deps.secret, cookie, "session", clock(deps));
  if (!payload) return null;
  const row = getSubscriberById(payload.sid);
  if (!row || row.email !== payload.email) return null;
  if (row.status !== "confirmed") return null;
  if ((payload.g ?? 0) !== (row.unsub_generation ?? 0)) return null;
  return row;
}

export function viewPublishedIssue(deps: NewsletterDeps, slug: string, cookie: unknown): IssueView | null {
  const issue = getPublishedIssue(slug);
  if (!issue) return null;
  const base: IssueView = {
    slug: issue.slug,
    title: issue.title,
    date: issue.issue_date,
    teaser: issue.teaser,
    gated: true,
  };
  if (!sessionSubscriber(deps, cookie)) return base;
  return { ...base, gated: false, html: renderIssueHtml(issue.body_markdown) };
}

export async function requestSubscribe(
  deps: NewsletterDeps,
  input: { email: string; website?: string },
): Promise<{ ok: true; honeypot: boolean }> {
  if (input.website && input.website.trim()) {
    return { ok: true, honeypot: true };
  }
  const email = normalizeEmail(input.email);
  const now = clock(deps);
  const ts = nowSeconds(now);
  let row = getSubscriberByEmail(email);
  if (row?.status === "confirmed") {
    // Same public answer as a new signup, so the form does not leak membership.
    return { ok: true, honeypot: false };
  }
  const confirmNonce = nonce();
  if (!row) {
    const id = newNewsletterId("sub");
    raw()
      .prepare(
        `INSERT INTO newsletter_subscribers
         (id, email, status, consent_requested_at, confirm_nonce, consent_text_version, created_at, updated_at)
         VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)`,
      )
      .run(id, email, ts, confirmNonce, CONSENT_TEXT_VERSION, ts, ts);
    row = getSubscriberById(id)!;
  } else {
    raw()
      .prepare(
        `UPDATE newsletter_subscribers
         SET status = 'pending', consent_requested_at = ?, unsubscribed_at = NULL,
             confirm_nonce = ?, consent_text_version = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(ts, confirmNonce, CONSENT_TEXT_VERSION, ts, row.id);
    row = getSubscriberById(row.id)!;
  }
  const token = issueToken(deps, "confirm", row, confirmNonce);
  const confirmUrl = `${deps.publicUrl}/uutiskirje/vahvista?token=${encodeURIComponent(token)}`;
  await deps.mailer.send({
    ...buildConfirmEmail({ from: deps.from, to: email, confirmUrl }),
    idempotencyKey: `nl-confirm-${row.id}-${confirmNonce}`,
  });
  deps.log?.(`confirm mail queued for subscriber ${row.id}`);
  return { ok: true, honeypot: false };
}

export async function confirmSubscriber(
  deps: NewsletterDeps,
  token: unknown,
): Promise<{ ok: true; session: string; expiresAt: Date } | { ok: false; reason: string }> {
  const payload = verifyToken(deps.secret, token, "confirm", clock(deps));
  if (!payload) return { ok: false, reason: "invalid" };
  const row = getSubscriberById(payload.sid);
  if (!row || row.email !== payload.email) return { ok: false, reason: "invalid" };
  if (row.confirm_nonce && row.confirm_nonce !== payload.n) return { ok: false, reason: "invalid" };
  if (!consumeNonce("confirm", payload.n, clock(deps))) return { ok: false, reason: "used" };
  const ts = nowSeconds(clock(deps));
  raw()
    .prepare(
      `UPDATE newsletter_subscribers
       SET status = 'confirmed', consent_confirmed_at = ?, unsubscribed_at = NULL,
           confirm_nonce = NULL, consent_text_version = COALESCE(consent_text_version, ?),
           unsub_generation = unsub_generation + 1, updated_at = ?
       WHERE id = ?`,
    )
    .run(ts, CONSENT_TEXT_VERSION, ts, row.id);
  await syncResendAudience({ env: deps.env, email: row.email, action: "add", log: deps.log });
  const confirmed = getSubscriberById(row.id)!;
  const session = issueToken(deps, "session", confirmed);
  return {
    ok: true,
    session,
    expiresAt: new Date(clock(deps) + TOKEN_TTL_SECONDS.session * 1000),
  };
}

export async function requestAccessLink(deps: NewsletterDeps, emailRaw: string): Promise<void> {
  const email = normalizeEmail(emailRaw);
  const row = getSubscriberByEmail(email);
  if (!row || row.status !== "confirmed") return;
  const token = issueToken(deps, "access", row);
  const accessUrl = `${deps.publicUrl}/api/newsletter/access?token=${encodeURIComponent(token)}`;
  await deps.mailer.send({
    ...buildAccessEmail({ from: deps.from, to: email, accessUrl }),
    idempotencyKey: `nl-access-${row.id}-${nonce()}`,
  });
}

export function redeemAccessToken(
  deps: NewsletterDeps,
  token: unknown,
): { ok: true; session: string; expiresAt: Date } | { ok: false } {
  const payload = verifyToken(deps.secret, token, "access", clock(deps));
  if (!payload) return { ok: false };
  const row = getSubscriberById(payload.sid);
  if (!row || row.email !== payload.email || row.status !== "confirmed") return { ok: false };
  if (!consumeNonce("access", payload.n, clock(deps))) return { ok: false };
  return {
    ok: true,
    session: issueToken(deps, "session", row),
    expiresAt: new Date(clock(deps) + TOKEN_TTL_SECONDS.session * 1000),
  };
}

export async function unsubscribeByToken(
  deps: NewsletterDeps,
  token: unknown,
): Promise<{ ok: true } | { ok: false }> {
  const payload = verifyToken(deps.secret, token, "unsubscribe", clock(deps));
  if (!payload) return { ok: false };
  const row = getSubscriberById(payload.sid);
  if (!row || row.email !== payload.email) return { ok: false };
  if ((payload.g ?? 0) !== (row.unsub_generation ?? 0)) return { ok: false };
  if (row.status === "unsubscribed") return { ok: true };
  const ts = nowSeconds(clock(deps));
  raw()
    .prepare(
      `UPDATE newsletter_subscribers
       SET status = 'unsubscribed', unsubscribed_at = ?, confirm_nonce = NULL, updated_at = ?
       WHERE id = ?`,
    )
    .run(ts, ts, row.id);
  await syncResendAudience({ env: deps.env, email: row.email, action: "remove", log: deps.log });
  return { ok: true };
}

export function unsubscribeTokenFor(
  deps: NewsletterDeps,
  subscriber: {
    id: string;
    email: string;
    unsub_generation?: number | null;
    consent_confirmed_at?: number | null;
  },
): string {
  return issueToken(deps, "unsubscribe", subscriber);
}

export function unsubscribeUrlFor(
  deps: NewsletterDeps,
  subscriber: {
    id: string;
    email: string;
    unsub_generation?: number | null;
    consent_confirmed_at?: number | null;
  },
): string {
  const token = unsubscribeTokenFor(deps, subscriber);
  return `${deps.publicUrl}/uutiskirje/peru?token=${encodeURIComponent(token)}`;
}

export function listUnsubscribeUrlFor(
  deps: NewsletterDeps,
  subscriber: {
    id: string;
    email: string;
    unsub_generation?: number | null;
    consent_confirmed_at?: number | null;
  },
): string {
  const token = unsubscribeTokenFor(deps, subscriber);
  return `${deps.publicUrl}/api/newsletter/unsubscribe?token=${encodeURIComponent(token)}`;
}

export function issueReadUrl(deps: NewsletterDeps, slug: string): string {
  return `${deps.publicUrl}/uutiskirje/${slug}`;
}

export interface DraftInput {
  slug: string;
  title: string;
  date: string;
  teaser: string;
  markdown: string;
  source: string;
}

export function upsertDraft(input: DraftInput): { id: string; slug: string; created: boolean } {
  const parsed = parseIssueMarkdown(
    `---\nslug: ${JSON.stringify(input.slug)}\ntitle: ${JSON.stringify(input.title)}\ndate: ${JSON.stringify(input.date)}\nteaser: ${JSON.stringify(input.teaser)}\n---\n${input.markdown}`,
  );
  const existing = raw().prepare("SELECT * FROM newsletter_issues WHERE slug = ?").get(parsed.slug) as
    | IssueRow
    | undefined;
  const ts = nowSeconds();
  if (existing) {
    if (existing.status === "published") {
      throw Object.assign(new Error("published issues cannot be overwritten by a draft drop"), { status: 409 });
    }
    raw()
      .prepare(
        `UPDATE newsletter_issues
         SET title = ?, issue_date = ?, teaser = ?, body_markdown = ?, updated_at = ?, source = ?
         WHERE id = ?`,
      )
      .run(parsed.title, parsed.date, parsed.teaser, parsed.body, ts, input.source, existing.id);
    return { id: existing.id, slug: existing.slug, created: false };
  }
  const id = newNewsletterId("iss");
  raw()
    .prepare(
      `INSERT INTO newsletter_issues
       (id, slug, title, issue_date, teaser, body_markdown, status, created_at, updated_at, source)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
    )
    .run(id, parsed.slug, parsed.title, parsed.date, parsed.teaser, parsed.body, ts, ts, input.source);
  return { id, slug: parsed.slug, created: true };
}

export function ingestInbox(inboxDir = newsletterInboxDir()): Array<{ file: string; slug?: string; error?: string }> {
  ensurePrivateDir(inboxDir);
  const processed = path.join(inboxDir, "processed");
  ensurePrivateDir(processed);
  const results: Array<{ file: string; slug?: string; error?: string }> = [];
  for (const name of fs.readdirSync(inboxDir)) {
    if (!name.endsWith(".md") || name.startsWith(".")) continue;
    const filePath = path.join(inboxDir, name);
    if (!fs.statSync(filePath).isFile()) continue;
    try {
      const parsed = parseIssueMarkdown(fs.readFileSync(filePath, "utf8"), name.replace(/\.md$/, ""));
      upsertDraft({ ...parsed, markdown: parsed.body, source: "inbox" });
      fs.renameSync(filePath, path.join(processed, `${Date.now()}-${name}`));
      results.push({ file: name, slug: parsed.slug });
    } catch (error: any) {
      results.push({ file: name, error: error?.message ?? String(error) });
    }
  }
  return results;
}

export function listAdminIssues() {
  ingestInbox();
  const issues = raw()
    .prepare("SELECT * FROM newsletter_issues ORDER BY issue_date DESC, created_at DESC")
    .all() as IssueRow[];
  const sends = raw().prepare("SELECT * FROM newsletter_sends").all() as Array<{
    issue_id: string;
    status: string;
    recipient_count: number;
    finished_at: number | null;
  }>;
  const sendByIssue = new Map(sends.map((s) => [s.issue_id, s]));
  return issues.map((issue) => ({
    id: issue.id,
    slug: issue.slug,
    title: issue.title,
    date: issue.issue_date,
    teaser: issue.teaser,
    status: issue.status,
    publishedAt: issue.published_at,
    source: issue.source,
    send: sendByIssue.get(issue.id) ?? null,
    html: renderIssueHtml(issue.body_markdown),
    markdown: issue.body_markdown,
  }));
}

export function getAdminIssue(slug: string) {
  if (!isIssueSlug(slug)) return null;
  ingestInbox();
  const issue = raw().prepare("SELECT * FROM newsletter_issues WHERE slug = ?").get(slug) as IssueRow | undefined;
  if (!issue) return null;
  const send = raw().prepare("SELECT * FROM newsletter_sends WHERE issue_id = ?").get(issue.id) as
    | { status: string; recipient_count: number }
    | undefined;
  return {
    id: issue.id,
    slug: issue.slug,
    title: issue.title,
    date: issue.issue_date,
    teaser: issue.teaser,
    status: issue.status,
    html: renderIssueHtml(issue.body_markdown),
    markdown: issue.body_markdown,
    send: send ?? null,
  };
}

export function publishIssue(slug: string): { ok: true } | { ok: false; reason: string } {
  const issue = raw().prepare("SELECT * FROM newsletter_issues WHERE slug = ?").get(slug) as IssueRow | undefined;
  if (!issue) return { ok: false, reason: "not_found" };
  const ts = nowSeconds();
  raw()
    .prepare("UPDATE newsletter_issues SET status = 'published', published_at = COALESCE(published_at, ?), updated_at = ? WHERE id = ?")
    .run(ts, ts, issue.id);
  return { ok: true };
}

function confirmedSubscribers(): SubscriberRow[] {
  return raw()
    .prepare("SELECT * FROM newsletter_subscribers WHERE status = 'confirmed' ORDER BY consent_confirmed_at ASC")
    .all() as SubscriberRow[];
}

function issueEmailFor(deps: NewsletterDeps, issue: IssueRow, subscriber: SubscriberRow) {
  return buildIssueEmail({
    from: deps.from,
    to: subscriber.email,
    title: issue.title,
    teaser: issue.teaser,
    readUrl: issueReadUrl(deps, issue.slug),
    unsubscribeUrl: unsubscribeUrlFor(deps, subscriber),
    listUnsubscribeUrl: listUnsubscribeUrlFor(deps, subscriber),
  });
}

export async function testSendIssue(
  deps: NewsletterDeps,
  slug: string,
  toEmail: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const issue = raw().prepare("SELECT * FROM newsletter_issues WHERE slug = ?").get(slug) as IssueRow | undefined;
  if (!issue) return { ok: false, reason: "not_found" };
  const email = normalizeEmail(toEmail);
  if (!z.string().email().safeParse(email).success) return { ok: false, reason: "invalid_email" };
  const existing = getSubscriberByEmail(email);
  const confirmed = existing && existing.status === "confirmed" ? existing : null;
  const unsubscribeUrl = confirmed ? unsubscribeUrlFor(deps, confirmed) : `${deps.publicUrl}/uutiskirje`;
  const listUnsubscribeUrl = confirmed
    ? listUnsubscribeUrlFor(deps, confirmed)
    : `${deps.publicUrl}/uutiskirje`;
  const readUrl = issueReadUrl(deps, issue.slug);
  const message = buildIssueEmail({
    from: deps.from,
    to: email,
    title: `[TEST] ${issue.title}`,
    teaser: issue.teaser,
    readUrl,
    unsubscribeUrl,
    listUnsubscribeUrl,
  });
  await deps.mailer.send({ ...message, idempotencyKey: `nl-test-${issue.id}-${email}-${nowSeconds(clock(deps))}` });
  deps.log?.(`test send of ${issue.slug} to a single address`);
  return { ok: true };
}

export async function sendIssue(
  deps: NewsletterDeps,
  slug: string,
): Promise<
  | { ok: true; alreadySent: boolean; recipientCount: number }
  | { ok: false; reason: string; status: number }
> {
  const issue = raw().prepare("SELECT * FROM newsletter_issues WHERE slug = ?").get(slug) as IssueRow | undefined;
  if (!issue) return { ok: false, reason: "not_found", status: 404 };
  if (issue.status !== "published") return { ok: false, reason: "not_published", status: 409 };
  if (emailMode(deps.env ?? process.env) !== "resend") {
    return { ok: false, reason: "sink_mode", status: 409 };
  }
  if (confirmedSubscribers().length === 0) {
    return { ok: false, reason: "no_subscribers", status: 409 };
  }

  const db = raw();
  const STALE_SENDING_SECONDS = 10 * 60;
  const claimed = db.transaction(() => {
    const existing = db.prepare("SELECT * FROM newsletter_sends WHERE issue_id = ?").get(issue.id) as
      | { status: string; recipient_count: number; started_at: number }
      | undefined;
    if (existing?.status === "sent") {
      return { kind: "already" as const, recipientCount: existing.recipient_count };
    }
    const ts = nowSeconds(clock(deps));
    if (existing?.status === "sending" && ts - existing.started_at < STALE_SENDING_SECONDS) {
      return { kind: "busy" as const };
    }
    if (existing) {
      const result = db
        .prepare(
          `UPDATE newsletter_sends
           SET status = 'sending', started_at = ?, error = NULL
           WHERE issue_id = ? AND status != 'sent'
             AND (status != 'sending' OR started_at <= ?)`,
        )
        .run(ts, issue.id, ts - STALE_SENDING_SECONDS);
      if (result.changes !== 1) return { kind: "busy" as const };
    } else {
      try {
        db.prepare(
          "INSERT INTO newsletter_sends (issue_id, status, started_at, recipient_count) VALUES (?, 'sending', ?, 0)",
        ).run(issue.id, ts);
      } catch {
        return { kind: "busy" as const };
      }
    }
    return { kind: "claimed" as const };
  })();

  if (claimed.kind === "already") {
    return { ok: true, alreadySent: true, recipientCount: claimed.recipientCount };
  }
  if (claimed.kind === "busy") {
    return { ok: false, reason: "send_in_progress", status: 409 };
  }

  try {
    const subscribers = confirmedSubscribers();
    const confirmedIds = new Set(subscribers.map((sub) => sub.id));
    db.prepare(
      `UPDATE newsletter_deliveries SET provider_id = 'skipped'
       WHERE issue_id = ? AND kind = 'issue' AND (provider_id IS NULL OR provider_id = 'queued')
         AND subscriber_id NOT IN (SELECT id FROM newsletter_subscribers WHERE status = 'confirmed')`,
    ).run(issue.id);

    const insertQueued = db.prepare(
      `INSERT OR IGNORE INTO newsletter_deliveries (issue_id, subscriber_id, kind, sent_at, provider_id)
       VALUES (?, ?, 'issue', ?, 'queued')`,
    );
    const queuedAt = nowSeconds(clock(deps));
    for (const sub of subscribers) insertQueued.run(issue.id, sub.id, queuedAt);

    const pending = subscribers.filter((sub) => {
      const row = db
        .prepare(
          "SELECT provider_id FROM newsletter_deliveries WHERE issue_id = ? AND subscriber_id = ? AND kind = 'issue'",
        )
        .get(issue.id, sub.id) as { provider_id: string | null } | undefined;
      return !row || row.provider_id === "queued" || row.provider_id === null;
    });

    const paceMs = deps.paceMs ?? (process.env.NODE_ENV === "test" ? 0 : 120);
    const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    for (let i = 0; i < pending.length; i++) {
      const sub = pending[i];
      if (i > 0 && paceMs > 0) await sleep(paceMs);
      const result = await sendWithRetry(
        deps.mailer,
        {
          ...issueEmailFor(deps, issue, sub),
          idempotencyKey: `nl-issue-${issue.id}-${sub.id}`,
        },
        { sleep },
      );
      db.prepare(
        `UPDATE newsletter_deliveries SET sent_at = ?, provider_id = ?
         WHERE issue_id = ? AND subscriber_id = ? AND kind = 'issue'`,
      ).run(nowSeconds(clock(deps)), result.id, issue.id, sub.id);
    }

    const recipientCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM newsletter_deliveries
           WHERE issue_id = ? AND kind = 'issue' AND provider_id IS NOT NULL
             AND provider_id != 'queued' AND provider_id != 'skipped'`,
        )
        .get(issue.id) as { n: number }
    ).n;
    const stillQueued = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM newsletter_deliveries d
           JOIN newsletter_subscribers s ON s.id = d.subscriber_id
           WHERE d.issue_id = ? AND d.kind = 'issue' AND s.status = 'confirmed'
             AND (d.provider_id IS NULL OR d.provider_id = 'queued')`,
        )
        .get(issue.id) as { n: number }
    ).n;
    if (stillQueued > 0) {
      throw new Error(`send incomplete: ${stillQueued} recipients still queued`);
    }
    void confirmedIds;
    db.prepare(
      "UPDATE newsletter_sends SET status = 'sent', finished_at = ?, recipient_count = ?, error = NULL WHERE issue_id = ?",
    ).run(nowSeconds(clock(deps)), recipientCount, issue.id);
    deps.log?.(`issue ${issue.slug} sent to ${recipientCount} confirmed subscribers`);
    return { ok: true, alreadySent: false, recipientCount };
  } catch (error: any) {
    db.prepare("UPDATE newsletter_sends SET status = 'failed', error = ? WHERE issue_id = ? AND status != 'sent'").run(
      String(error?.message ?? error).slice(0, 500),
      issue.id,
    );
    return { ok: false, reason: "send_failed", status: 502 };
  }
}

export function cleanupUnconfirmedSignups(nowMs = Date.now()): number {
  const cutoff = nowSeconds(nowMs) - PENDING_SIGNUP_TTL_SECONDS;
  const result = raw()
    .prepare("DELETE FROM newsletter_subscribers WHERE status = 'pending' AND consent_requested_at < ?")
    .run(cutoff);
  return result.changes;
}

export function deleteSubscriberByEmail(emailRaw: string): boolean {
  const email = normalizeEmail(emailRaw);
  const row = getSubscriberByEmail(email);
  if (!row) return false;
  raw().prepare("DELETE FROM newsletter_deliveries WHERE subscriber_id = ?").run(row.id);
  raw().prepare("DELETE FROM newsletter_subscribers WHERE id = ?").run(row.id);
  return true;
}

export function newsletterAdminStatus(env: NodeJS.ProcessEnv = process.env) {
  const confirmedCount = (
    raw().prepare("SELECT COUNT(*) AS n FROM newsletter_subscribers WHERE status = 'confirmed'").get() as { n: number }
  ).n;
  const mode = emailMode(env);
  return {
    emailMode: mode,
    confirmedCount,
    canSend: mode === "resend" && confirmedCount > 0,
    consentTextVersion: CONSENT_TEXT_VERSION,
  };
}

export function seedDemoIssueIfEmpty(): void {
  const count = (raw().prepare("SELECT COUNT(*) AS n FROM newsletter_issues").get() as { n: number }).n;
  if (count > 0) return;
  upsertDraft({
    slug: "2027-01-01-avaus",
    title: "Peliviikko: avausnumero",
    date: "2027-01-01",
    teaser:
      "Kolme selainpeliä, jotka syntyivät nopeasti: rata, yöpuutarha ja kahden pelaajan kirjekyyhky. Koko teksti on tilaajille.",
    markdown: `Tervetuloa **Peliviikkoon**. Tämä on viikoittainen kooste parhaista vibe-koodatuista selainpeleistä.

## Viikon pelit

1. **Radanrakentaja** — piirrät radan hiirellä ja katsot, pysyykö vaunu kyydissä.
2. **Yösato** — pieni idle-puutarha, joka ei kysy tiliä.
3. **Kirjekyyhky** — kaksi pelaajaa, yksi näppäimistö, viestit perille tai ei.

## Miksi nämä

Pelit toimivat selaimessa ilman asennusta. Avaa ne puhelimella, jos voit.

Tämä kappale näkyy vain vahvistetuille tilaajille.`,
    source: "seed",
  });
  publishIssue("2027-01-01-avaus");
}

export function ensureNewsletterReady(): void {
  initNewsletterSchema();
}
