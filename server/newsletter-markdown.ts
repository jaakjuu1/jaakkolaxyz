import { Marked } from "marked";
import matter from "gray-matter";
import sanitizeHtml from "sanitize-html";

const marked = new Marked({ gfm: true, breaks: false });

export const ISSUE_SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
export const ISSUE_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface ParsedIssueMarkdown {
  slug: string;
  title: string;
  date: string;
  teaser: string;
  body: string;
}

export function isIssueSlug(slug: unknown): slug is string {
  return typeof slug === "string" && ISSUE_SLUG.test(slug);
}

const ALLOWED_TAGS = [
  "p",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "blockquote",
  "ul",
  "ol",
  "li",
  "strong",
  "em",
  "b",
  "i",
  "code",
  "pre",
  "a",
  "img",
];

/** Allowlist sanitizer. Raw HTML in markdown is stripped down to safe tags. */
export function sanitizeIssueHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      a: ["href", "title", "rel"],
      img: ["src", "alt", "title"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowedSchemesByTag: {
      img: ["http", "https"],
    },
    allowProtocolRelative: false,
    transformTags: {
      a: sanitizeHtml.simpleTransform("a", { rel: "noopener noreferrer" }),
    },
  });
}

export function renderIssueHtml(markdown: string): string {
  const html = marked.parse(markdown, { async: false }) as string;
  return sanitizeIssueHtml(html);
}

export function parseIssueMarkdown(raw: string, fallbackSlug?: string): ParsedIssueMarkdown {
  const { data, content } = matter(raw);
  const slug = String(data.slug ?? fallbackSlug ?? "").trim();
  const title = String(data.title ?? "").trim();
  const date = String(data.date ?? "").trim();
  const teaser = String(data.teaser ?? "").trim();
  const body = content.trim();
  if (!isIssueSlug(slug)) throw new Error("slug must be lowercase letters, digits and hyphens");
  if (!title || title.length > 200) throw new Error("title is required (max 200)");
  if (!ISSUE_DATE.test(date)) throw new Error("date must be YYYY-MM-DD");
  if (!teaser || teaser.length > 500) throw new Error("teaser is required (max 500)");
  if (!body) throw new Error("markdown body is required");
  if (body.length > 100_000) throw new Error("markdown body is too long");
  return { slug, title, date, teaser, body };
}
