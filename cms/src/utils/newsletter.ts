/**
 * Server-side fetch of the newsletter API on Express (port 5000).
 * The CMS never stores issue bodies; the API decides whether html is included.
 */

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

function apiOrigin(): string {
	return (process.env.NEWSLETTER_API_ORIGIN || "http://127.0.0.1:5000").replace(/\/$/, "");
}

async function apiGet<T>(path: string, cookieHeader: string | null): Promise<T | null> {
	const headers: Record<string, string> = { accept: "application/json" };
	if (cookieHeader) headers.cookie = cookieHeader;
	try {
		const res = await fetch(`${apiOrigin()}${path}`, { headers });
		if (res.status === 404) return null;
		if (!res.ok) return null;
		return (await res.json()) as T;
	} catch {
		return null;
	}
}

export async function listNewsletterIssues(): Promise<PublicIssue[]> {
	const body = await apiGet<{ success: boolean; data: PublicIssue[] }>("/api/newsletter/issues", null);
	return body?.data ?? [];
}

export async function getNewsletterIssue(slug: string, cookieHeader: string | null): Promise<IssueView | null> {
	const body = await apiGet<{ success: boolean; data: IssueView }>(
		`/api/newsletter/issues/${encodeURIComponent(slug)}`,
		cookieHeader,
	);
	return body?.data ?? null;
}

export async function newsletterSession(cookieHeader: string | null): Promise<boolean> {
	const body = await apiGet<{ success: boolean; subscribed: boolean }>("/api/newsletter/session", cookieHeader);
	return Boolean(body?.subscribed);
}

export function formatIssueDate(date: string): string {
	const parsed = new Date(`${date}T00:00:00Z`);
	if (Number.isNaN(parsed.getTime())) return date;
	return new Intl.DateTimeFormat("fi-FI", { dateStyle: "long", timeZone: "UTC" }).format(parsed);
}
