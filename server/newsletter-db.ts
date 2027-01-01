import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import fs from "fs";
import path from "path";
import * as schema from "@shared/newsletter-schema";

export function newsletterDbPath(): string {
  return process.env.NEWSLETTER_DB_PATH || path.resolve(process.cwd(), "data", "newsletter.db");
}

export function newsletterInboxDir(): string {
  return process.env.NEWSLETTER_INBOX_DIR || path.resolve(process.cwd(), "data", "newsletter", "inbox");
}

export function newsletterSinkDir(): string {
  return process.env.NEWSLETTER_SINK_DIR || path.resolve(process.cwd(), "data", "newsletter", "sink");
}

let sqlite: Database.Database | null = null;
let db: ReturnType<typeof drizzle<typeof schema>> | null = null;
let openedPath: string | null = null;

export function openNewsletterDb(dbPath = newsletterDbPath()) {
  if (sqlite && openedPath === dbPath) {
    return { sqlite, db: db! };
  }
  if (sqlite) {
    sqlite.close();
    sqlite = null;
    db = null;
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  sqlite = new Database(dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  db = drizzle(sqlite, { schema });
  openedPath = dbPath;
  return { sqlite, db };
}

export function closeNewsletterDb() {
  if (sqlite) {
    sqlite.close();
    sqlite = null;
    db = null;
    openedPath = null;
  }
}

export function newNewsletterId(prefix = ""): string {
  const ts = Date.now().toString(36);
  const rnd = Math.random().toString(36).slice(2, 10);
  return prefix ? `${prefix}_${ts}${rnd}` : `${ts}${rnd}`;
}

export function initNewsletterSchema(dbPath = newsletterDbPath()): void {
  const { sqlite: raw } = openNewsletterDb(dbPath);
  raw.exec(`
    CREATE TABLE IF NOT EXISTS newsletter_subscribers (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      status TEXT NOT NULL,
      consent_requested_at INTEGER NOT NULL,
      consent_confirmed_at INTEGER,
      unsubscribed_at INTEGER,
      confirm_nonce TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_newsletter_subscribers_email
      ON newsletter_subscribers(email COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_newsletter_subscribers_status
      ON newsletter_subscribers(status);

    CREATE TABLE IF NOT EXISTS newsletter_issues (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      issue_date TEXT NOT NULL,
      teaser TEXT NOT NULL,
      body_markdown TEXT NOT NULL,
      status TEXT NOT NULL,
      published_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT 'api'
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_newsletter_issues_slug
      ON newsletter_issues(slug);
    CREATE INDEX IF NOT EXISTS idx_newsletter_issues_status
      ON newsletter_issues(status);

    CREATE TABLE IF NOT EXISTS newsletter_sends (
      issue_id TEXT PRIMARY KEY REFERENCES newsletter_issues(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      recipient_count INTEGER NOT NULL DEFAULT 0,
      error TEXT
    );

    CREATE TABLE IF NOT EXISTS newsletter_deliveries (
      issue_id TEXT NOT NULL,
      subscriber_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      provider_id TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_newsletter_deliveries_pk
      ON newsletter_deliveries(issue_id, subscriber_id, kind);

    CREATE TABLE IF NOT EXISTS newsletter_used_tokens (
      nonce TEXT PRIMARY KEY,
      purpose TEXT NOT NULL,
      used_at INTEGER NOT NULL
    );
  `);
  const columns = new Set(
    (raw.prepare("PRAGMA table_info(newsletter_subscribers)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!columns.has("unsub_generation")) {
    raw.exec("ALTER TABLE newsletter_subscribers ADD COLUMN unsub_generation INTEGER NOT NULL DEFAULT 0");
  }
}

export function nowSeconds(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
