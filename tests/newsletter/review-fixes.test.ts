import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, statSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import cookieParser from "cookie-parser";
import { closeNewsletterDb, initNewsletterSchema, newsletterDbPath } from "../../server/newsletter-db";
import { registerNewsletterRoutes } from "../../server/newsletter-routes";
import { hashIdempotencyKey, type NewsletterEmail, type NewsletterMailer } from "../../server/newsletter-email";
import { renderIssueHtml } from "../../server/newsletter-markdown";
import { publishIssue, upsertDraft } from "../../server/newsletter";

const tempDir = mkdtempSync(path.join(os.tmpdir(), "newsletter-review-"));
process.env.NEWSLETTER_DB_PATH = path.join(tempDir, "newsletter.db");
process.env.NEWSLETTER_INBOX_DIR = path.join(tempDir, "inbox");
process.env.NEWSLETTER_SINK_DIR = path.join(tempDir, "sink");
process.env.NEWSLETTER_TOKEN_SECRET = "test-newsletter-secret-value";
process.env.NEWSLETTER_DRAFT_TOKEN = "draft-token-for-tests";
process.env.NEWSLETTER_PUBLIC_URL = "http://newsletter.test";
process.env.NEWSLETTER_EMAIL_MODE = "sink";
process.env.NEWSLETTER_SEED_DEMO = "0";
process.env.NODE_ENV = "test";

class MemoryMailer implements NewsletterMailer {
  sent: NewsletterEmail[] = [];
  failOnce = false;
  async send(email: NewsletterEmail) {
    if (this.failOnce) {
      this.failOnce = false;
      throw new Error("provider timeout");
    }
    this.sent.push(email);
    return { id: `mem_${this.sent.length}` };
  }
  async sendBatch(emails: NewsletterEmail[]) {
    const ids = [];
    for (const email of emails) ids.push((await this.send(email)).id);
    return { ids };
  }
}

const mailer = new MemoryMailer();
let baseUrl = "";
let server: ReturnType<express.Express["listen"]>;

function deps() {
  return {
    secret: process.env.NEWSLETTER_TOKEN_SECRET!,
    mailer,
    from: "Peliviikko <uutiskirje@example.test>",
    publicUrl: "http://newsletter.test",
    env: { ...process.env, NEWSLETTER_EMAIL_MODE: "resend" },
    log: () => {},
  };
}

before(async () => {
  initNewsletterSchema();
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  registerNewsletterRoutes(app, deps);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  closeNewsletterDb();
  rmSync(tempDir, { recursive: true, force: true });
});

async function json(pathname: string, init?: RequestInit) {
  const res = await fetch(`${baseUrl}${pathname}`, init);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function confirmEmail(email: string) {
  await json("/api/newsletter/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  const mail = [...mailer.sent].reverse().find((row) => row.to === email && row.subject.includes("Vahvista"));
  assert.ok(mail);
  const match = mail!.html.match(/token=([^"&]+)/);
  assert.ok(match);
  const token = decodeURIComponent(match![1]);
  const res = await fetch(`${baseUrl}/api/newsletter/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
    redirect: "manual",
  });
  assert.equal(res.status, 302);
}

test("XSS payloads in issue markdown are stripped by the allowlist sanitizer", () => {
  const html = renderIssueHtml(`
Hello
<script>alert(1)</script>
<img src=x onerror=alert(1)>
<a href="javascript:alert(1)">x</a>
<a href="https://ok.example/path">ok</a>
<a href="mailto:a@b.c">mail</a>
<iframe src="https://evil.example"></iframe>
`);
  assert.equal(html.includes("<script"), false);
  assert.equal(html.includes("onerror"), false);
  assert.equal(html.includes("javascript:"), false);
  assert.equal(html.includes("<iframe"), false);
  assert.match(html, /href="https:\/\/ok.example\/path"/);
  assert.match(html, /href="mailto:a@b.c"/);
});

test("hashed idempotency keys stay within 256 characters for 1000 recipients", () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `sub_${"x".repeat(20)}${i}`);
  const raw = `nl-issue-iss_demo-${ids.join(",")}`;
  assert.ok(raw.length > 256);
  const hashed = hashIdempotencyKey(raw);
  assert.equal(hashed.length, 64);
  assert.ok(hashed.length <= 256);
  for (const id of ids) {
    const per = hashIdempotencyKey(`nl-issue-iss_demo-${id}`);
    assert.ok(per.length <= 256);
  }
});

test("retry after a list change does not resend acked recipients, and unsubscribe does not stick the send", async () => {
  upsertDraft({
    slug: "2027-03-01-lista",
    title: "Lista-numero",
    date: "2027-03-01",
    teaser: "Lista",
    markdown: "Lista body",
    source: "test",
  });
  publishIssue("2027-03-01-lista");
  await confirmEmail("eka@example.test");
  await confirmEmail("toka@example.test");

  const originalSend = mailer.send.bind(mailer);
  let listaCalls = 0;
  mailer.send = async (email) => {
    if (email.subject === "Lista-numero") {
      listaCalls += 1;
      if (listaCalls === 2) throw new Error("provider timeout");
    }
    return originalSend(email);
  };
  const first = await json("/api/dashboard/newsletter/issues/2027-03-01-lista/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(first.status, 502);
  mailer.send = originalSend;

  await confirmEmail("kolmas@example.test");
  const retry = await json("/api/dashboard/newsletter/issues/2027-03-01-lista/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(retry.status, 200);
  const listaMails = mailer.sent.filter((row) => row.subject === "Lista-numero");
  const counts = new Map<string, number>();
  for (const row of listaMails) counts.set(row.to, (counts.get(row.to) ?? 0) + 1);
  assert.equal(counts.get("eka@example.test"), 1);
  assert.equal(counts.get("toka@example.test"), 1);
  assert.equal(counts.get("kolmas@example.test"), 1);

  upsertDraft({
    slug: "2027-03-08-unsub",
    title: "Unsub-numero",
    date: "2027-03-08",
    teaser: "Unsub",
    markdown: "Unsub body",
    source: "test",
  });
  publishIssue("2027-03-08-unsub");
  mailer.failOnce = true;
  const failed = await json("/api/dashboard/newsletter/issues/2027-03-08-unsub/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(failed.status, 502);

  const issueMail = [...mailer.sent].reverse().find((row) => row.to === "eka@example.test" && row.headers?.["List-Unsubscribe"]);
  assert.ok(issueMail);
  const token = new URL(issueMail!.headers!["List-Unsubscribe"].replace(/^<|>$/g, "")).searchParams.get("token");
  const unsubRes = await fetch(`${baseUrl}/api/newsletter/unsubscribe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
    redirect: "manual",
  });
  assert.equal(unsubRes.status, 302);

  const afterUnsub = await json("/api/dashboard/newsletter/issues/2027-03-08-unsub/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(afterUnsub.status, 200);
  assert.equal(afterUnsub.body.alreadySent, false);
});

test("newsletter db and sink files are private, and sink logs omit addresses", async () => {
  const dbPath = newsletterDbPath();
  const mode = (file: string) => statSync(file).mode & 0o777;
  assert.equal(mode(path.dirname(dbPath)), 0o700);
  assert.equal(mode(dbPath), 0o600);

  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    const { createSinkMailer } = await import("../../server/newsletter-email");
    await createSinkMailer(process.env.NEWSLETTER_SINK_DIR).send({
      from: "Peliviikko <uutiskirje@example.test>",
      to: "secret-address@example.test",
      subject: "Sink privacy",
      html: "<p>token=abc</p>",
      text: "token=abc",
    });
  } finally {
    console.log = original;
  }
  assert.equal(logs.some((line) => line.includes("secret-address@example.test")), false);
  const sinkDir = process.env.NEWSLETTER_SINK_DIR!;
  assert.equal(mode(sinkDir), 0o700);
  for (const name of readdirSync(sinkDir)) {
    assert.equal(mode(path.join(sinkDir, name)), 0o600);
  }
});

test("production logger skips newsletter response bodies", () => {
  const src = readFileSync(path.resolve("server/index.ts"), "utf8");
  assert.match(src, /!path\.startsWith\("\/api\/newsletter"\)/);
  assert.match(src, /!path\.startsWith\("\/api\/dashboard\/newsletter"\)/);
});

test("newsletter API logs do not include response bodies or tokens", async () => {
  const app = express();
  app.use((req, res, next) => {
    const mayLogResponseBody =
      !req.path.startsWith("/api/newsletter") && !req.path.startsWith("/api/dashboard/newsletter");
    let captured: unknown;
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (mayLogResponseBody) captured = body;
      return originalJson(body);
    }) as typeof res.json;
    res.on("finish", () => {
      if (req.path.startsWith("/api")) {
        lines.push(`${req.method} ${req.path} :: ${captured ? JSON.stringify(captured) : ""}`);
      }
    });
    next();
  });
  app.use(express.json());
  app.use(cookieParser());
  registerNewsletterRoutes(app, deps);
  const logServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => logServer.once("listening", resolve));
  const url = `http://127.0.0.1:${(logServer.address() as AddressInfo).port}`;
  const lines: string[] = [];
  await fetch(`${url}/api/dashboard/newsletter/sink`);
  logServer.close();
  const joined = lines.join("\n");
  assert.equal(joined.includes("token="), false);
  assert.equal(joined.includes("@example.test"), false);
  assert.match(joined, /\/api\/dashboard\/newsletter\/sink/);
});

test("final send is blocked in sink mode", async () => {
  upsertDraft({
    slug: "2027-03-15-sink",
    title: "Sink-numero",
    date: "2027-03-15",
    teaser: "Sink",
    markdown: "Sink body",
    source: "test",
  });
  publishIssue("2027-03-15-sink");
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  registerNewsletterRoutes(app, () => ({
    ...deps(),
    env: { ...process.env, NEWSLETTER_EMAIL_MODE: "sink" },
  }));
  const sinkServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => sinkServer.once("listening", resolve));
  const url = `http://127.0.0.1:${(sinkServer.address() as AddressInfo).port}`;
  const res = await fetch(`${url}/api/dashboard/newsletter/issues/2027-03-15-sink/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  const body = (await res.json()) as { message?: string };
  sinkServer.close();
  assert.equal(res.status, 409);
  assert.equal(body.message, "sink_mode");
});

test("RFC 8058 POST to the List-Unsubscribe header URL unsubscribes", async () => {
  await confirmEmail("rfc@example.test");
  upsertDraft({
    slug: "2027-04-01-rfc",
    title: "RFC-numero",
    date: "2027-04-01",
    teaser: "RFC",
    markdown: "RFC body",
    source: "test",
  });
  publishIssue("2027-04-01-rfc");
  const send = await json("/api/dashboard/newsletter/issues/2027-04-01-rfc/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(send.status, 200);
  const mail = [...mailer.sent].reverse().find((row) => row.to === "rfc@example.test" && row.subject === "RFC-numero");
  assert.ok(mail);
  const headerUrl = mail!.headers!["List-Unsubscribe"].replace(/^<|>$/g, "");
  assert.match(headerUrl, /\/api\/newsletter\/unsubscribe\?token=/);
  assert.match(mail!.html, /\/uutiskirje\/peru\?token=/);
  const target = new URL(headerUrl);
  const res = await fetch(`${baseUrl}${target.pathname}${target.search}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click",
  });
  assert.equal(res.status, 200);
  const { openNewsletterDb } = await import("../../server/newsletter-db");
  const row = openNewsletterDb()
    .sqlite.prepare("SELECT status FROM newsletter_subscribers WHERE email = ?")
    .get("rfc@example.test") as { status: string };
  assert.equal(row.status, "unsubscribed");
});

test("a retry rebuilds a byte-identical issue email payload", async () => {
  await confirmEmail("ident@example.test");
  upsertDraft({
    slug: "2027-04-08-ident",
    title: "Ident-numero",
    date: "2027-04-08",
    teaser: "Ident",
    markdown: "Ident body",
    source: "test",
  });
  publishIssue("2027-04-08-ident");
  const { sendIssue } = await import("../../server/newsletter");
  const payloads: string[] = [];
  const original = mailer.send.bind(mailer);
  mailer.send = async (email) => {
    if (email.subject === "Ident-numero" && email.to === "ident@example.test") {
      payloads.push(JSON.stringify(email));
      if (payloads.length === 1) throw new Error("provider timeout");
    }
    return original(email);
  };
  try {
    const first = await sendIssue(deps(), "2027-04-08-ident");
    assert.equal(first.ok, false);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = await sendIssue(deps(), "2027-04-08-ident");
    assert.equal(second.ok, true);
    assert.equal(payloads.length, 2);
    assert.equal(payloads[0], payloads[1]);
  } finally {
    mailer.send = original;
  }
});

test("a 429 is retried after Retry-After and the send completes", async () => {
  await confirmEmail("pace@example.test");
  upsertDraft({
    slug: "2027-04-15-pace",
    title: "Pace-numero",
    date: "2027-04-15",
    teaser: "Pace",
    markdown: "Pace body",
    source: "test",
  });
  publishIssue("2027-04-15-pace");
  const { sendIssue } = await import("../../server/newsletter");
  const { NewsletterMailError } = await import("../../server/newsletter-email");
  const waits: number[] = [];
  let calls = 0;
  const original = mailer.send.bind(mailer);
  mailer.send = async (email) => {
    if (email.subject === "Pace-numero" && email.to === "pace@example.test") {
      calls += 1;
      if (calls === 1) throw new NewsletterMailError("rate limited", 429, 25);
    }
    return original(email);
  };
  try {
    const result = await sendIssue(
      {
        ...deps(),
        paceMs: 0,
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
      "2027-04-15-pace",
    );
    assert.equal(result.ok, true);
    assert.deepEqual(waits, [25]);
    assert.equal(calls, 2);
  } finally {
    mailer.send = original;
  }
});

test("issue emails link to the normal issue URL, not a one-time access token", async () => {
  await confirmEmail("linkki@example.test");
  upsertDraft({
    slug: "2027-03-22-linkki",
    title: "Linkki-numero",
    date: "2027-03-22",
    teaser: "Linkki",
    markdown: "Linkki body",
    source: "test",
  });
  publishIssue("2027-03-22-linkki");
  const send = await json("/api/dashboard/newsletter/issues/2027-03-22-linkki/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(send.status, 200);
  const mail = [...mailer.sent].reverse().find((row) => row.to === "linkki@example.test" && row.subject === "Linkki-numero");
  assert.ok(mail);
  assert.match(mail!.html, /\/uutiskirje\/2027-03-22-linkki/);
  assert.equal(mail!.html.includes("/api/newsletter/access"), false);
});
