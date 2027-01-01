import path from "path";
import { Resend } from "resend";
import { escapeHtml } from "./contact";
import { ensurePrivateDir, newsletterSinkDir, writePrivateFile } from "./newsletter-db";
import { createHash } from "crypto";

export interface NewsletterEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
  idempotencyKey?: string;
}

export class NewsletterMailError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(message: string, status = 500, retryAfterMs: number | null = null) {
    super(message);
    this.name = "NewsletterMailError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isRetryableMailError(error: unknown): error is NewsletterMailError {
  return error instanceof NewsletterMailError && (error.status === 429 || error.status >= 500);
}

export interface NewsletterMailer {
  send(email: NewsletterEmail): Promise<{ id: string }>;
  sendBatch(emails: NewsletterEmail[], idempotencyKey?: string): Promise<{ ids: string[] }>;
}

export function newsletterFromAddress(env: NodeJS.ProcessEnv = process.env): string {
  const email = env.NEWSLETTER_FROM_EMAIL?.trim();
  const name = env.NEWSLETTER_FROM_NAME?.trim() || "Peliviikko";
  if (!email) return `${name} <onboarding@resend.dev>`;
  if (email.includes("<")) return email;
  return `${name} <${email}>`;
}

export function publicSiteUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.NEWSLETTER_PUBLIC_URL?.trim() || "https://jaakkola.xyz").replace(/\/$/, "");
}

export function emailMode(env: NodeJS.ProcessEnv = process.env): "sink" | "resend" {
  const mode = env.NEWSLETTER_EMAIL_MODE?.trim().toLowerCase();
  if (mode === "resend") return "resend";
  return "sink";
}

/** Resend idempotency keys must stay within 256 characters. */
export function hashIdempotencyKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function writeSink(email: NewsletterEmail, dir: string): string {
  ensurePrivateDir(dir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = `${stamp}_${createHash("sha256").update(email.to).digest("hex").slice(0, 12)}`;
  const record = {
    ...email,
    sunkAt: new Date().toISOString(),
  };
  writePrivateFile(path.join(dir, `${base}.json`), JSON.stringify(record, null, 2));
  writePrivateFile(
    path.join(dir, `${base}.html`),
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(email.subject)}</title>
     <p><strong>From:</strong> ${escapeHtml(email.from)}<br>
     <strong>To:</strong> ${escapeHtml(email.to)}<br>
     <strong>Subject:</strong> ${escapeHtml(email.subject)}</p>
     <hr>${email.html}`,
  );
  console.log(`[newsletter] sink wrote ${base}.html subject=${email.subject}`);
  return `sink_${base}`;
}

export function createSinkMailer(dir = newsletterSinkDir()): NewsletterMailer {
  return {
    async send(email) {
      return { id: writeSink(email, dir) };
    },
    async sendBatch(emails) {
      return { ids: emails.map((email) => writeSink(email, dir)) };
    },
  };
}

export function createResendMailer(apiKey: string): NewsletterMailer {
  const resend = new Resend(apiKey);
  return {
    async send(email) {
      const { data, error } = await resend.emails.send(
        {
          from: email.from,
          to: email.to,
          subject: email.subject,
          html: email.html,
          text: email.text,
          headers: email.headers,
        },
        email.idempotencyKey ? { idempotencyKey: hashIdempotencyKey(email.idempotencyKey) } : undefined,
      );
      if (error) {
        throw new NewsletterMailError(
          `${error.name}: ${error.message}`,
          error.statusCode ?? 500,
        );
      }
      return { id: data?.id ?? "unknown" };
    },
    async sendBatch(emails, idempotencyKey) {
      const ids: string[] = [];
      for (let i = 0; i < emails.length; i += 100) {
        const chunk = emails.slice(i, i + 100);
        const { data, error } = await resend.batch.send(
          chunk.map((email) => ({
            from: email.from,
            to: email.to,
            subject: email.subject,
            html: email.html,
            text: email.text,
            headers: email.headers,
          })),
          idempotencyKey ? { idempotencyKey: hashIdempotencyKey(`${idempotencyKey}-${i}`) } : undefined,
        );
        if (error) throw new Error(`${error.name}: ${error.message}`);
        for (const row of data?.data ?? []) ids.push(row.id);
      }
      return { ids };
    },
  };
}

export function createDefaultMailer(env: NodeJS.ProcessEnv = process.env): NewsletterMailer {
  if (emailMode(env) === "resend") {
    const key = env.RESEND_API_KEY?.trim();
    if (!key) throw new Error("NEWSLETTER_EMAIL_MODE=resend requires RESEND_API_KEY");
    return createResendMailer(key);
  }
  return createSinkMailer();
}

export function buildConfirmEmail(opts: {
  from: string;
  to: string;
  confirmUrl: string;
}): NewsletterEmail {
  const subject = "Vahvista Peliviikko-tilauksesi";
  const text = `Hei,\n\nvahvista tilauksesi Peliviikkoon avaamalla tämä linkki (voimassa 48 tuntia):\n${opts.confirmUrl}\n\nJos et tilannut kirjettä, jätä viesti huomiotta.\n`;
  const html = `
    <p>Hei,</p>
    <p>vahvista tilauksesi <strong>Peliviikkoon</strong> — viikoittaiseen koosteeseen parhaista vibe-koodatuista selainpeleistä.</p>
    <p><a href="${escapeHtml(opts.confirmUrl)}">Vahvista tilaus</a></p>
    <p>Linkki on voimassa 48 tuntia. Jos et tilannut kirjettä, jätä tämä viesti huomiotta.</p>
  `;
  return { from: opts.from, to: opts.to, subject, html, text };
}

export function buildAccessEmail(opts: {
  from: string;
  to: string;
  accessUrl: string;
}): NewsletterEmail {
  const subject = "Kirjautumislinkki Peliviikkoon";
  const text = `Avaa Peliviikko tällä linkillä (voimassa 30 minuuttia):\n${opts.accessUrl}\n`;
  const html = `
    <p>Avaa Peliviikon numerot tällä linkillä:</p>
    <p><a href="${escapeHtml(opts.accessUrl)}">Avaa uutiskirje</a></p>
    <p>Linkki on voimassa 30 minuuttia ja toimii kerran.</p>
  `;
  return { from: opts.from, to: opts.to, subject, html, text };
}

export function buildIssueEmail(opts: {
  from: string;
  to: string;
  title: string;
  teaser: string;
  readUrl: string;
  unsubscribeUrl: string;
  listUnsubscribeUrl?: string;
}): NewsletterEmail {
  const subject = opts.title;
  const listUrl = opts.listUnsubscribeUrl ?? opts.unsubscribeUrl;
  const text = `${opts.title}\n\n${opts.teaser}\n\nLue koko numero: ${opts.readUrl}\n\nPeruuta tilaus: ${opts.unsubscribeUrl}\n`;
  const html = `
    <h1>${escapeHtml(opts.title)}</h1>
    <p>${escapeHtml(opts.teaser)}</p>
    <p><a href="${escapeHtml(opts.readUrl)}">Lue koko numero</a></p>
    <hr>
    <p style="color:#666;font-size:12px"><a href="${escapeHtml(opts.unsubscribeUrl)}">Peruuta tilaus</a></p>
  `;
  return {
    from: opts.from,
    to: opts.to,
    subject,
    html,
    text,
    headers: {
      "List-Unsubscribe": `<${listUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

export async function sendWithRetry(
  mailer: NewsletterMailer,
  email: NewsletterEmail,
  options: {
    attempts?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<{ id: string }> {
  const attempts = options.attempts ?? 4;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await mailer.send(email);
    } catch (error) {
      lastError = error;
      if (!isRetryableMailError(error) || attempt === attempts) throw error;
      const wait = error.retryAfterMs ?? Math.min(8000, 250 * 2 ** (attempt - 1));
      await sleep(wait);
    }
  }
  throw lastError;
}

/**
 * Optional Resend audience sync. Needs a full-access key; the production
 * send-only key cannot list or edit audiences. Failures are logged, never
 * allowed to undo a local subscribe/unsubscribe.
 */
export async function syncResendAudience(opts: {
  env?: NodeJS.ProcessEnv;
  email: string;
  action: "add" | "remove";
  log?: (message: string) => void;
}): Promise<void> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((message: string) => console.log(`[newsletter] ${message}`));
  if (env.NEWSLETTER_RESEND_AUDIENCE_SYNC?.trim() !== "1") return;
  const audienceId = env.NEWSLETTER_RESEND_AUDIENCE_ID?.trim();
  const fullKey = env.NEWSLETTER_RESEND_FULL_API_KEY?.trim();
  if (!audienceId || !fullKey) {
    log("audience sync skipped: NEWSLETTER_RESEND_AUDIENCE_ID or NEWSLETTER_RESEND_FULL_API_KEY missing");
    return;
  }
  try {
    const resend = new Resend(fullKey);
    if (opts.action === "add") {
      const { error } = await resend.contacts.create({
        audienceId,
        email: opts.email,
        unsubscribed: false,
      } as { audienceId: string; email: string; unsubscribed: boolean });
      if (error) throw new Error(`${error.name}: ${error.message}`);
    } else {
      const { error } = await resend.contacts.remove({ audienceId, email: opts.email });
      if (error) throw new Error(`${error.name}: ${error.message}`);
    }
  } catch (error: any) {
    log(`audience sync failed: ${error?.message ?? error}`);
  }
}
