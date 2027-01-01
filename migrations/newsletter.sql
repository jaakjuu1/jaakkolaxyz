-- Subscriber-only newsletter (Peliviikko).
-- Applied automatically on Express start by initNewsletterSchema()
-- (CREATE TABLE IF NOT EXISTS). This file is the readable copy of that schema.
-- Database file: data/newsletter.db (NEWSLETTER_DB_PATH).

CREATE TABLE IF NOT EXISTS newsletter_subscribers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  status TEXT NOT NULL,
  consent_requested_at INTEGER NOT NULL,
  consent_confirmed_at INTEGER,
  unsubscribed_at INTEGER,
  confirm_nonce TEXT,
  unsub_generation INTEGER NOT NULL DEFAULT 0,
  consent_text_version TEXT,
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
