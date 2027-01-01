import { sqliteTable, text, integer, uniqueIndex, index } from "drizzle-orm/sqlite-core";

/**
 * Subscriber-only newsletter (Peliviikko).
 *
 * The subscriber list lives here, not in Resend: the production Resend key is
 * send-only and cannot manage audiences. Only rows with status "confirmed"
 * receive issues. Consent timestamps are unix seconds.
 */

export const newsletterSubscribers = sqliteTable(
  "newsletter_subscribers",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    status: text("status").notNull(), // pending | confirmed | unsubscribed
    consentRequestedAt: integer("consent_requested_at").notNull(),
    consentConfirmedAt: integer("consent_confirmed_at"),
    unsubscribedAt: integer("unsubscribed_at"),
    confirmNonce: text("confirm_nonce"),
    unsubGeneration: integer("unsub_generation").notNull().default(0),
    consentTextVersion: text("consent_text_version"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    emailUnique: uniqueIndex("idx_newsletter_subscribers_email").on(t.email),
    statusIdx: index("idx_newsletter_subscribers_status").on(t.status),
  }),
);

export const newsletterIssues = sqliteTable(
  "newsletter_issues",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    issueDate: text("issue_date").notNull(),
    teaser: text("teaser").notNull(),
    bodyMarkdown: text("body_markdown").notNull(),
    status: text("status").notNull(), // draft | published
    publishedAt: integer("published_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    source: text("source").notNull().default("api"),
  },
  (t) => ({
    slugUnique: uniqueIndex("idx_newsletter_issues_slug").on(t.slug),
    statusIdx: index("idx_newsletter_issues_status").on(t.status),
  }),
);

export const newsletterSends = sqliteTable("newsletter_sends", {
  issueId: text("issue_id")
    .primaryKey()
    .references(() => newsletterIssues.id, { onDelete: "cascade" }),
  status: text("status").notNull(), // sending | sent | failed
  startedAt: integer("started_at").notNull(),
  finishedAt: integer("finished_at"),
  recipientCount: integer("recipient_count").notNull().default(0),
  error: text("error"),
});

export const newsletterDeliveries = sqliteTable(
  "newsletter_deliveries",
  {
    issueId: text("issue_id").notNull(),
    subscriberId: text("subscriber_id").notNull(),
    kind: text("kind").notNull(), // issue | test
    sentAt: integer("sent_at").notNull(),
    providerId: text("provider_id"),
  },
  (t) => ({
    pk: uniqueIndex("idx_newsletter_deliveries_pk").on(t.issueId, t.subscriberId, t.kind),
  }),
);

export const newsletterUsedTokens = sqliteTable("newsletter_used_tokens", {
  nonce: text("nonce").primaryKey(),
  purpose: text("purpose").notNull(),
  usedAt: integer("used_at").notNull(),
});
