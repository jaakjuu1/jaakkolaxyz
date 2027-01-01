# Peliviikko (subscriber newsletter)

Plan for the subscriber-only weekly digest at `/uutiskirje`. This is **not**
permission to deploy, send real mail, or change DNS. Those steps need Juuso's
explicit yes.

## What lives where

| Piece | Where |
|---|---|
| Public pages `/uutiskirje`, `/uutiskirje/<slug>`, confirm/unsubscribe landings | EmDash (`cms/`) |
| Subscribe, confirm, magic-link, unsubscribe, gated issue JSON, draft API | Express `:5000` (`server/newsletter-*.ts`) |
| Admin preview / test-send / send | `/dashboard/newsletter` and `/api/dashboard/newsletter/*` (Caddy Basic Auth, same as the ops dashboard) |
| Subscriber list, issues, send log | SQLite `data/newsletter/newsletter.db` (Drizzle schema in `shared/newsletter-schema.ts`) |
| Local mail | `NEWSLETTER_EMAIL_MODE=sink` writes HTML+JSON under `data/newsletter/sink/` and does **not** call Resend |

The public list shows only title, date and teaser. The markdown body is returned
only when the request carries a valid `nl_session` cookie for a **confirmed**
subscriber.

## Why a separate subscriber cookie (not `jaakkola-magic-auth`)

`jaakkola-magic-auth.service` is a 30-day magic-link/OTP **forward_auth** for
`*.jaakkola.xyz`. It is not in this repository. Using it as the newsletter read
gate would mix two different jobs:

- Magic-auth decides who may open private hosts on the jaakkola.xyz domain.
- The newsletter needs a public signup list of arbitrary email addresses, double
  opt-in, unsubscribe, and a read cookie that only unlocks issue bodies.

Putting every confirmed reader on the magic-auth allowlist would either grant
them the same gate as private subdomains, or require host-scoped ACLs that this
repo cannot verify. A dedicated HMAC cookie, issued after a newsletter confirm
or read-link, stays scoped to `/uutiskirje`. Admin send stays behind the
existing `/dashboard` Basic Auth. The newsletter admin API uses a separate
`NEWSLETTER_ADMIN_TOKEN` (`X-Newsletter-Admin-Token`) so the existing dashboard
cron and `DASHBOARD_API_TOKEN` behaviour stay unchanged.

## Subscriber gate

Cookie: `nl_session`, HttpOnly, SameSite=Lax, 30 days, signed with
`NEWSLETTER_TOKEN_SECRET`.

Email links (all signed, purpose-bound):

| Purpose | Lifetime | URL |
|---|---|---|
| Confirm signup | 48 h, single use | email opens `/uutiskirje/vahvista?token=`; confirm is `POST` |
| Read / log in | issue URL | `/uutiskirje/<slug>`; login form sends a 30 min access link |
| Session cookie | 30 d | set after confirm or access; bound to unsubscribe generation |
| Unsubscribe | ~10 years, deterministic | body link opens `/uutiskirje/peru?token=`; `POST` unsubscribes. |

Every issue email includes `List-Unsubscribe: </api/newsletter/unsubscribe?token=…>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. A one-click POST to that API URL unsubscribes immediately.

Only `status=confirmed` rows receive issues. Consent times:
`consent_requested_at`, `consent_confirmed_at`, `unsubscribed_at`.

## Draft-issue interface (for the weekly job)

The job **must not** publish or send. It only creates or updates a **draft**.

### A. Authenticated HTTP (preferred)

`POST https://jaakkola.xyz/api/newsletter/drafts`

Headers:

```http
Authorization: Bearer $NEWSLETTER_DRAFT_TOKEN
Content-Type: application/json
```

JSON body, either:

```json
{
  "slug": "2027-01-08-peliviikko",
  "title": "Peliviikko: 8.1.2027",
  "date": "2027-01-08",
  "teaser": "Lyhyt julkinen tiiseri, max 500 merkkiä.",
  "body": "Markdown-runko ilman etusivua."
}
```

or a single markdown document:

```json
{ "markdown": "---\nslug: 2027-01-08-peliviikko\ntitle: \"...\"\ndate: 2027-01-08\nteaser: \"...\"\n---\n\nRunko\n" }
```

Rules:

- `slug`: `^[a-z0-9][a-z0-9-]{0,80}$`
- `date`: `YYYY-MM-DD`
- Success `201` (created) or `200` (updated existing **draft**) with
  `{ "success": true, "data": { "slug", "status": "draft", "created": true|false } }`
- `401` without the token; `503` if `NEWSLETTER_DRAFT_TOKEN` is unset
- `409` if that slug is already **published** (published issues are not overwritten)
- The handler never sets `status=published` and never sends mail

Caddy must send `/api/newsletter/*` to Express `:5000`.

### B. Markdown file drop

Write one file per issue into `$NEWSLETTER_INBOX_DIR` (default
`data/newsletter/inbox/`). Filename should be `<slug>.md`. Shape: see
`content/newsletter/example-issue.md`.

Express ingests `*.md` in that folder on startup, when the admin page loads,
and when `POST /api/dashboard/newsletter/ingest` is called. Ingested files move
to `inbox/processed/`. Same validation as the API. Draft only.

A file on disk is not a URL. Do not put issue markdown under `cms/public` or
`data/learn`.

## Admin send (manual)

1. Open `/dashboard/newsletter` (Caddy Basic Auth).
2. Preview the HTML.
3. Optional: **Testilähetys** to one address. This does not mark the issue sent
   and does not use the subscriber list.
4. **Julkaise sivulle** makes the teaser public. Full text stays gated.
5. **Lähetä tilaajille** requires a confirm dialog and `POST` body
   `{ "confirm": true }`. There is no cron send.

Idempotency: `newsletter_sends.issue_id` is the primary key. A second send of a
`sent` issue returns `alreadySent: true` and does not call Resend again.
Each confirmed subscriber gets a `newsletter_deliveries` row (`queued` before
the provider call, provider id after ack). Retries skip acked rows and reuse
the per-recipient Resend idempotency key `nl-issue-<issueId>-<subscriberId>`.
A `sending` lock older than 10 minutes can be reclaimed. Failed sends can be
retried; already-acked addresses are not mailed again.

Sends use Resend with the send-only `RESEND_API_KEY` (one message per
subscriber, with that idempotency key). Audience
sync is optional and needs a **full-access** key
(`NEWSLETTER_RESEND_AUDIENCE_SYNC=1`, `NEWSLETTER_RESEND_FULL_API_KEY`,
`NEWSLETTER_RESEND_AUDIENCE_ID`). The local DB remains the source of truth.

## Environment variables

See `.env.example`. Required before the feature can sign tokens:

- `NEWSLETTER_TOKEN_SECRET` — long random string
- `NEWSLETTER_FROM_EMAIL` — address on a domain verified in Resend
- `NEWSLETTER_FROM_NAME` — default `Peliviikko`
- `NEWSLETTER_PUBLIC_URL` — `https://jaakkola.xyz`
- `NEWSLETTER_EMAIL_MODE` — `sink` (default, no provider call) or `resend`
- `NEWSLETTER_DRAFT_TOKEN` — bearer token for the weekly job
- `NEWSLETTER_ADMIN_TOKEN` — required in production for `/api/dashboard/newsletter/*`
- `RESEND_API_KEY` — send-only is enough for batch sends
- Optional: `NEWSLETTER_DB_PATH`, `NEWSLETTER_INBOX_DIR`, `NEWSLETTER_SINK_DIR`,
  `NEWSLETTER_SEED_DEMO=1` (local demo issue), `NEWSLETTER_API_ORIGIN` (CMS →
  Express, default `http://127.0.0.1:5000`)

`CONTACT_FROM_EMAIL` is unrelated; leave it as-is.

## Resend domain and DNS (TODO, not done in this PR)

`jaakkola.xyz` is probably **not** verified in Resend yet. `CONTACT_FROM_EMAIL`
is unset, so contact mail falls back to `onboarding@resend.dev`. Newsletter
mail to arbitrary subscribers needs a verified domain.

TODO for Juuso (one-way door; do not do this from the agent):

1. In the Resend dashboard, add domain `jaakkola.xyz` **or** a subdomain such as
   `news.jaakkola.xyz`. A subdomain keeps newsletter reputation separate.
2. Resend will show the exact records. Typical set (confirm against the
   dashboard, values are per-domain):
   - **DKIM**: `TXT` or `CNAME` on `resend._domainkey.<domain>` (or the name
     Resend shows)
   - **SPF**: `TXT` on the domain or on the `send.` / bounce host Resend names,
     including `include:amazonses.com` as instructed
   - **MX** (optional, for receiving/bounces): as Resend lists, often on
     `send.<domain>`
   - **DMARC** (recommended): `TXT` on `_dmarc.<domain>`, e.g.
     `v=DMARC1; p=none; rua=mailto:…`
3. Wait until Resend marks the domain **verified**.
4. Set `NEWSLETTER_FROM_EMAIL` to an address on that domain, e.g.
   `uutiskirje@news.jaakkola.xyz`, and `NEWSLETTER_EMAIL_MODE=resend`.
5. Do **not** point production DNS from this PR.

Until the domain is verified, keep `NEWSLETTER_EMAIL_MODE=sink` so a mistaken
click cannot call Resend. The send-only key cannot list audiences; that is why
the subscriber list is in SQLite.

## Deploy (manual SSH; needs Juuso's yes)

Do not run these from this PR.

### 1. Express (`jaakkolaxyz.service`)

Same pattern as [deploy.md](deploy.md): build from the merge commit, back up
SQLite (`data/newsletter/newsletter.db` once it exists), stop, copy `dist/index.cjs` **and**
`public-static/dashboard/newsletter.html` (the admin route reads that source
path, not only `dist/public/`), start.

Add the new variables to the server `.env`. Schema is created on start
(`initNewsletterSchema`). Include `newsletter` in the backup loop:

```bash
for db in ateneum dashboard contact newsletter; do ...
```

### 2. EmDash (`jaakkolaxyz-cms.service`)

CMS code change: build a release on the server as in
[deploy-cms.md](deploy-cms.md) §6.5. The pages `/uutiskirje*` fetch Express on
loopback.

### 3. Caddy

Add this handle to the live `jaakkola.xyz` block, **before** the catch-all to
EmDash. Do not replace the whole block and do not run a splice script for this
change:

```caddy
handle /api/newsletter/* {
	reverse_proxy 127.0.0.1:5000
}
```

`/dashboard*` already goes to Express, so `/dashboard/newsletter` needs no new
matcher. Reload only after Juuso's yes ([deploy-cms.md](deploy-cms.md) §5.4).

### 4. Verify (after deploy)

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://jaakkola.xyz/uutiskirje
curl -s https://jaakkola.xyz/api/newsletter/issues
# body of a published issue without a cookie must have "gated":true and no html
```

## Local run (no real mail)

```bash
# Express
NEWSLETTER_TOKEN_SECRET=local-dev-secret \
NEWSLETTER_EMAIL_MODE=sink \
NEWSLETTER_PUBLIC_URL=http://localhost:4321 \
NEWSLETTER_SEED_DEMO=1 \
NEWSLETTER_DRAFT_TOKEN=local-draft \
npm run dev

# CMS (proxies /api/newsletter to :5000)
cd cms && npm run dev
```

Open `http://localhost:4321/uutiskirje`. Confirmation mail is in
`data/newsletter/sink/` or `GET /api/dashboard/newsletter/sink`. Admin:
`http://localhost:5000/dashboard/newsletter`.
