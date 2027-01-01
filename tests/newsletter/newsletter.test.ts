import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import cookieParser from "cookie-parser";
import { closeNewsletterDb, initNewsletterSchema } from "../../server/newsletter-db";
import { registerNewsletterRoutes } from "../../server/newsletter-routes";
import type { NewsletterEmail, NewsletterMailer } from "../../server/newsletter-email";
import { upsertDraft, publishIssue } from "../../server/newsletter";

const tempDir = mkdtempSync(path.join(os.tmpdir(), "newsletter-test-"));
process.env.NEWSLETTER_DB_PATH = path.join(tempDir, "newsletter.db");
process.env.NEWSLETTER_INBOX_DIR = path.join(tempDir, "inbox");
process.env.NEWSLETTER_SINK_DIR = path.join(tempDir, "sink");
process.env.NEWSLETTER_TOKEN_SECRET = "test-newsletter-secret-value";
process.env.NEWSLETTER_DRAFT_TOKEN = "draft-token-for-tests";
process.env.NEWSLETTER_PUBLIC_URL = "http://newsletter.test";
process.env.NEWSLETTER_EMAIL_MODE = "sink";
process.env.NEWSLETTER_SEED_DEMO = "0";
process.env.NODE_ENV = "test";
delete process.env.DASHBOARD_API_TOKEN;

const FULL_BODY_MARK = "Tämä kappale näkyy vain vahvistetuille tilaajille.";

class MemoryMailer implements NewsletterMailer {
  sent: NewsletterEmail[] = [];
  batches: NewsletterEmail[][] = [];
  async send(email: NewsletterEmail) {
    this.sent.push(email);
    return { id: `mem_${this.sent.length}` };
  }
  async sendBatch(emails: NewsletterEmail[]) {
    this.batches.push(emails);
    this.sent.push(...emails);
    return { ids: emails.map((_, i) => `batch_${this.sent.length}_${i}`) };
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

async function postConfirm(token: string) {
  return fetch(`${baseUrl}/api/newsletter/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
    redirect: "manual",
  });
}

async function postUnsubscribe(token: string) {
  return fetch(`${baseUrl}/api/newsletter/unsubscribe`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ token }),
    redirect: "manual",
  });
}

before(async () => {
  initNewsletterSchema();
  upsertDraft({
    slug: "2027-01-01-avaus",
    title: "Peliviikko: avausnumero",
    date: "2027-01-01",
    teaser: "Julkinen tiiseri ilman koko tekstiä.",
    markdown: `Julkinen johdanto ei ole tässä.\n\n${FULL_BODY_MARK}`,
    source: "test",
  });
  publishIssue("2027-01-01-avaus");
  upsertDraft({
    slug: "2027-01-08-luonnos",
    title: "Luonnos jota ei saa näyttää",
    date: "2027-01-08",
    teaser: "Luonnoksen tiiseri",
    markdown: "Luonnoksen salainen runko XYZ-DRAFT-BODY",
    source: "test",
  });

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
  return { res, body, status: res.status };
}

function cookieFrom(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  const header = raw.find((row) => row.startsWith("nl_session=")) ?? res.headers.get("set-cookie") ?? "";
  return header.split(";")[0];
}

function tokenFromLastMail(kind: "confirm" | "access" | "unsubscribe", to?: string): string {
  const mail = [...mailer.sent].reverse().find((row) => {
    if (to && row.to !== to) return false;
    if (kind === "confirm") return row.subject.includes("Vahvista");
    if (kind === "access") return row.subject.includes("Kirjautumislinkki");
    return row.html.includes("/api/newsletter/unsubscribe");
  });
  assert.ok(mail, `expected a ${kind} email`);
  const match = mail!.html.match(/token=([^"&]+)/) || mail!.text.match(/token=([^\s]+)/);
  assert.ok(match, "token missing from email");
  return decodeURIComponent(match![1]);
}

test("public issue list shows title, date and teaser, never the body", async () => {
  const { status, body } = await json("/api/newsletter/issues");
  assert.equal(status, 200);
  const dumped = JSON.stringify(body);
  assert.equal(dumped.includes(FULL_BODY_MARK), false);
  assert.equal(dumped.includes("XYZ-DRAFT-BODY"), false);
  assert.equal(dumped.includes("Luonnos jota ei saa näyttää"), false);
  assert.equal(body.data[0].title, "Peliviikko: avausnumero");
  assert.equal(body.data[0].teaser, "Julkinen tiiseri ilman koko tekstiä.");
  assert.equal("html" in body.data[0], false);
  assert.equal("markdown" in body.data[0], false);
});

test("a non-subscriber cannot fetch the full body from the public issue route", async () => {
  const { status, body } = await json("/api/newsletter/issues/2027-01-01-avaus");
  assert.equal(status, 200);
  assert.equal(body.data.gated, true);
  assert.equal(body.data.html, undefined);
  assert.equal(JSON.stringify(body).includes(FULL_BODY_MARK), false);
});

test("draft issues are not readable on the public route", async () => {
  const { status, body } = await json("/api/newsletter/issues/2027-01-08-luonnos");
  assert.equal(status, 404);
  assert.equal(JSON.stringify(body).includes("XYZ-DRAFT-BODY"), false);
});

test("honeypot signups look successful and send nothing", async () => {
  const before = mailer.sent.length;
  const { status, body } = await json("/api/newsletter/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "botti@example.test", website: "http://spam.test" }),
  });
  assert.equal(status, 201);
  assert.equal(body.success, true);
  assert.equal(mailer.sent.length, before);
});

test("double opt-in: pending subscribers cannot read, confirm opens the body, unsubscribe closes it", async () => {
  const signup = await json("/api/newsletter/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "lukija@example.test" }),
  });
  assert.equal(signup.status, 201);

  const pending = await json("/api/newsletter/issues/2027-01-01-avaus");
  assert.equal(pending.body.data.gated, true);
  assert.equal(JSON.stringify(pending.body).includes(FULL_BODY_MARK), false);

  const confirmToken = tokenFromLastMail("confirm", "lukija@example.test");
  const confirmGet = await fetch(`${baseUrl}/api/newsletter/confirm?token=${encodeURIComponent(confirmToken)}`, {
    redirect: "manual",
  });
  assert.equal(confirmGet.status, 302);
  assert.match(confirmGet.headers.get("location") ?? "", /\/uutiskirje\/vahvista/);
  const confirmRes = await postConfirm(confirmToken);
  assert.equal(confirmRes.status, 302);
  const cookie = cookieFrom(confirmRes);
  assert.ok(cookie.startsWith("nl_session="));

  const reused = await postConfirm(confirmToken);
  assert.match(reused.headers.get("location") ?? "", /tila=virhe/);

  const opened = await json("/api/newsletter/issues/2027-01-01-avaus", { headers: { cookie } });
  assert.equal(opened.body.data.gated, false);
  assert.match(opened.body.data.html, new RegExp(FULL_BODY_MARK));

  const unsubToken = tokenFromLastMail("confirm");
  // Issue emails carry the unsubscribe token; craft one via a test send after publish.
  void unsubToken;

  const issueMail = mailer.sent.find((row) => row.headers?.["List-Unsubscribe"]);
  // No issue mail yet. Build unsubscribe by logging in and... we need an unsubscribe token.
  // Request is done below after send. For now unsubscribe using a token from a later issue mail.

  const login = await json("/api/newsletter/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "lukija@example.test" }),
  });
  assert.equal(login.status, 201);
  const accessToken = tokenFromLastMail("access");
  const accessRes = await fetch(
    `${baseUrl}/api/newsletter/access?token=${encodeURIComponent(accessToken)}&next=/uutiskirje/2027-01-01-avaus`,
    { redirect: "manual" },
  );
  assert.equal(accessRes.status, 302);
  const accessCookie = cookieFrom(accessRes);
  const again = await json("/api/newsletter/issues/2027-01-01-avaus", { headers: { cookie: accessCookie } });
  assert.equal(again.body.data.gated, false);
});

test("unsubscribe is one click and then the full body is denied", async () => {
  await json("/api/newsletter/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "poistuja@example.test" }),
  });
  const confirmToken = tokenFromLastMail("confirm", "poistuja@example.test");
  const confirmRes = await postConfirm(confirmToken);
  const cookie = cookieFrom(confirmRes);

  const send = await json("/api/dashboard/newsletter/issues/2027-01-01-avaus/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(send.status, 200);
  const issueMail = [...mailer.sent].reverse().find((row) => row.to === "poistuja@example.test" && row.headers?.["List-Unsubscribe"]);
  assert.ok(issueMail);
  assert.equal(issueMail?.headers?.["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  const unsubUrl = issueMail!.headers!["List-Unsubscribe"].replace(/^<|>$/g, "");
  assert.match(unsubUrl, /\/api\/newsletter\/unsubscribe\?token=/);
  assert.match(issueMail!.html, /\/uutiskirje\/peru\?token=/);
  const token = new URL(unsubUrl).searchParams.get("token");
  assert.ok(token);

  const unsubGet = await fetch(`${baseUrl}/api/newsletter/unsubscribe?token=${encodeURIComponent(token!)}`, {
    redirect: "manual",
  });
  assert.equal(unsubGet.status, 302);
  assert.match(unsubGet.headers.get("location") ?? "", /\/uutiskirje\/peru/);
  const stillOpen = await json("/api/newsletter/issues/2027-01-01-avaus", { headers: { cookie } });
  assert.equal(stillOpen.body.data.gated, false);

  const headerPath = new URL(unsubUrl).pathname + new URL(unsubUrl).search;
  const oneClick = await fetch(`${baseUrl}${headerPath}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click",
  });
  assert.equal(oneClick.status, 200);

  const after = await json("/api/newsletter/issues/2027-01-01-avaus", { headers: { cookie } });
  assert.equal(after.body.data.gated, true);
  assert.equal(JSON.stringify(after.body).includes(FULL_BODY_MARK), false);
});

test("test-send does not mark the issue as sent, and a real send is idempotent", async () => {
  upsertDraft({
    slug: "2027-01-15-toinen",
    title: "Toinen numero",
    date: "2027-01-15",
    teaser: "Toinen tiiseri",
    markdown: "Toisen numeron runko SECOND-BODY",
    source: "test",
  });
  publishIssue("2027-01-15-toinen");

  const beforeBatches = mailer.batches.length;
  const testSend = await json("/api/dashboard/newsletter/issues/2027-01-15-toinen/test-send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "juuso@example.test" }),
  });
  assert.equal(testSend.status, 200);
  assert.equal(mailer.batches.length, beforeBatches);

  const preview = await json("/api/dashboard/newsletter/issues/2027-01-15-toinen");
  assert.equal(preview.body.data.send, null);

  const first = await json("/api/dashboard/newsletter/issues/2027-01-15-toinen/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.alreadySent, false);
  const sentAfterFirst = mailer.sent.filter((row) => row.subject === "Toinen numero").length;
  assert.ok(sentAfterFirst > 0);

  const second = await json("/api/dashboard/newsletter/issues/2027-01-15-toinen/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.alreadySent, true);
  assert.equal(mailer.sent.filter((row) => row.subject === "Toinen numero").length, sentAfterFirst);
});

test("send without confirm:true is refused", async () => {
  const res = await json("/api/dashboard/newsletter/issues/2027-01-01-avaus/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 400);
});

test("draft API writes an unpublished issue and never publishes it", async () => {
  const denied = await json("/api/newsletter/drafts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      slug: "2027-01-22-api",
      title: "API-luonnos",
      date: "2027-01-22",
      teaser: "Tiiseri",
      body: "Runko",
    }),
  });
  assert.equal(denied.status, 401);

  const created = await json("/api/newsletter/drafts", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer draft-token-for-tests",
    },
    body: JSON.stringify({
      slug: "2027-01-22-api",
      title: "API-luonnos",
      date: "2027-01-22",
      teaser: "Tiiseri",
      body: "Runko API-DRAFT-BODY",
    }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.data.status, "draft");

  const pub = await json("/api/newsletter/issues/2027-01-22-api");
  assert.equal(pub.status, 404);
  const list = await json("/api/newsletter/issues");
  assert.equal(JSON.stringify(list.body).includes("API-luonnos"), false);
});

test("retry after a failed send does not mail already-acked subscribers again", async () => {
  upsertDraft({
    slug: "2027-02-01-retry",
    title: "Retry-numero",
    date: "2027-02-01",
    teaser: "Retry",
    markdown: "Retry body",
    source: "test",
  });
  publishIssue("2027-02-01-retry");

  await json("/api/newsletter/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "retry@example.test" }),
  });
  const confirmToken = tokenFromLastMail("confirm", "retry@example.test");
  await postConfirm(confirmToken);

  let calls = 0;
  const original = mailer.send.bind(mailer);
  mailer.send = async (email) => {
    if (email.subject === "Retry-numero") {
      calls += 1;
      if (calls === 1) throw new Error("provider timeout");
    }
    return original(email);
  };
  try {
    const first = await json("/api/dashboard/newsletter/issues/2027-02-01-retry/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(first.status, 502);
    const second = await json("/api/dashboard/newsletter/issues/2027-02-01-retry/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(second.status, 200);
    const third = await json("/api/dashboard/newsletter/issues/2027-02-01-retry/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(third.body.alreadySent, true);
    const retryMails = mailer.sent.filter((row) => row.subject === "Retry-numero");
    const byRecipient = new Map<string, number>();
    for (const row of retryMails) byRecipient.set(row.to, (byRecipient.get(row.to) ?? 0) + 1);
    for (const count of byRecipient.values()) assert.equal(count, 1);
  } finally {
    mailer.send = original;
  }
});

test("an old unsubscribe token cannot cancel a later re-subscribe", async () => {
  await json("/api/newsletter/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "palaaja@example.test" }),
  });
  let confirmToken = tokenFromLastMail("confirm", "palaaja@example.test");
  await postConfirm(confirmToken);

  await json("/api/dashboard/newsletter/issues/2027-01-01-avaus/test-send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "palaaja@example.test" }),
  });
  const firstMail = [...mailer.sent].reverse().find((row) => row.to === "palaaja@example.test" && row.headers?.["List-Unsubscribe"]);
  assert.ok(firstMail);
  const oldToken = new URL(firstMail!.headers!["List-Unsubscribe"].replace(/^<|>$/g, "")).searchParams.get("token");
  assert.ok(oldToken);
  const decoded = JSON.parse(Buffer.from(oldToken!.split(".")[0], "base64url").toString("utf8"));
  assert.equal(decoded.p, "unsubscribe");
  assert.equal(typeof decoded.g, "number");

  const unsub = await postUnsubscribe(oldToken!);
  assert.equal(unsub.status, 302);

  await json("/api/newsletter/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "palaaja@example.test" }),
  });
  confirmToken = tokenFromLastMail("confirm", "palaaja@example.test");
  const reconfirm = await postConfirm(confirmToken);
  assert.match(reconfirm.headers.get("location") ?? "", /tila=ok/);
  const cookie = cookieFrom(reconfirm);

  const replay = await postUnsubscribe(oldToken!);
  assert.match(replay.headers.get("location") ?? "", /tila=virhe/);

  const stillOpen = await json("/api/newsletter/issues/2027-01-01-avaus", { headers: { cookie } });
  assert.equal(stillOpen.body.data.gated, false);
});

test("a forged session cookie cannot read the body", async () => {
  const { body } = await json("/api/newsletter/issues/2027-01-01-avaus", {
    headers: { cookie: "nl_session=forged.token" },
  });
  assert.equal(body.data.gated, true);
  assert.equal(JSON.stringify(body).includes(FULL_BODY_MARK), false);
});
