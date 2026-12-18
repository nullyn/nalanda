import {
	listBookmarkReplySources,
	type BookmarkReplySource,
} from "./bookmark-reply-sources";
import type {
	BookmarkReplyCandidate,
	BookmarkReplyPreview,
	BookmarkReplyPreviewSource,
} from "./bookmark-reply-contracts";
import {
	createChromeDevToolsCli,
	type ChromeDevToolsCli,
} from "./chrome-devtools-cli";
import type { XurlMentionData } from "./types";

const REPLY_CANDIDATE_LIMIT = 25;

export interface BrowserReplyDomArticle {
	statusUrl: string;
	statusLinks: string[];
	replyToHandles: string[];
	text: string;
	authorHandle: string;
	authorName: string;
	createdAt: string;
	likeCount: number;
}

export interface BrowserReplyDomPayload {
	articles: unknown[];
	pageStatusUrls: unknown[];
}

function statusId(url: string) {
	const match = url.match(
		/^https:\/\/(?:x|twitter)\.com\/[^/]+\/status\/(\d+)(?:[/?#].*)?$/i,
	);
	return match?.[1] ?? null;
}

function validArticle(article: unknown): article is BrowserReplyDomArticle {
	if (!article || typeof article !== "object") return false;
	const value = article as Partial<BrowserReplyDomArticle>;
	return Boolean(
		typeof value.statusUrl === "string" &&
		Array.isArray(value.statusLinks) &&
		value.statusLinks.every((link) => typeof link === "string") &&
		Array.isArray(value.replyToHandles) &&
		value.replyToHandles.every((handle) => typeof handle === "string") &&
		typeof value.text === "string" &&
		typeof value.authorHandle === "string" &&
		typeof value.authorName === "string" &&
		typeof value.createdAt === "string" &&
		typeof value.likeCount === "number" &&
		statusId(value.statusUrl) &&
		value.text.trim() &&
		value.authorHandle.trim() &&
		!Number.isNaN(Date.parse(value.createdAt)),
	);
}

/** Pure conversion of only the initially rendered status-page DOM. */
export function transformBrowserReplyDom(
	source: BookmarkReplySource,
	payload: BrowserReplyDomPayload,
): BookmarkReplyCandidate[] {
	if (!browserPageMatchesSource(source, payload)) return [];
	const candidates = new Map<string, BookmarkReplyCandidate>();
	for (const article of payload.articles) {
		if (!validArticle(article)) continue;
		const id = statusId(article.statusUrl);
		if (!id || id === source.id || candidates.has(id)) continue;
		if (
			article.authorHandle.replace(/^@/, "").toLowerCase() ===
			source.authorHandle?.replace(/^@/, "").toLowerCase()
		)
			continue;
		const linkedIds = new Set(
			article.statusLinks.map(statusId).filter(Boolean),
		);
		linkedIds.delete(id);
		// A direct reply has exactly the source as its rendered in-conversation link.
		// More links make its nesting relationship ambiguous, so leave it out.
		if (linkedIds.size !== 1 || !linkedIds.has(source.id)) continue;
		// A quote can contain the source status link too. Require the visible reply
		// context to name the source author before synthesizing a reply relationship.
		if (
			!article.replyToHandles.some(
				(handle) =>
					handle.replace(/^@/, "").toLowerCase() ===
					source.authorHandle?.replace(/^@/, "").toLowerCase(),
			)
		)
			continue;
		const authorId = `browser:${article.authorHandle.replace(/^@/, "")}`;
		const tweet: XurlMentionData = {
			id,
			author_id: authorId,
			text: article.text.trim(),
			created_at: article.createdAt,
			referenced_tweets: [{ type: "replied_to", id: source.id }],
			public_metrics: {
				like_count: Math.max(0, Number(article.likeCount) || 0),
			},
		};
		candidates.set(id, {
			id,
			text: tweet.text,
			createdAt: tweet.created_at,
			conversationId: null,
			replyToId: source.id,
			likeCount: tweet.public_metrics?.like_count ?? 0,
			author: {
				id: authorId,
				handle: article.authorHandle.replace(/^@/, ""),
				displayName:
					article.authorName.trim() || article.authorHandle.replace(/^@/, ""),
			},
			tweet,
			media: [],
		});
	}
	return [...candidates.values()]
		.sort(
			(a, b) =>
				a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
		)
		.slice(0, REPLY_CANDIDATE_LIMIT);
}

export function browserPageMatchesSource(
	source: BookmarkReplySource,
	payload: BrowserReplyDomPayload,
) {
	const sourceHandle = source.authorHandle?.replace(/^@/, "").toLowerCase();
	if (!sourceHandle || !Array.isArray(payload.pageStatusUrls)) return false;
	if (
		!payload.pageStatusUrls.some(
			(url) => typeof url === "string" && statusId(url) === source.id,
		)
	)
		return false;
	return payload.articles.some(
		(article) =>
			validArticle(article) &&
			statusId(article.statusUrl) === source.id &&
			article.authorHandle.replace(/^@/, "").toLowerCase() === sourceHandle,
	);
}

export const BROWSER_REPLY_DOM_SCRIPT = String.raw`() => {
  const canonical = (href) => {
    try { const u = new URL(href, location.href); return /^\/(?:[^/]+)\/status\/\d+/.test(u.pathname) ? u.href : null; } catch { return null; }
  };
  const metric = (article) => {
    const node = article.querySelector('[data-testid="like"], [aria-label*="like" i]');
    const value = node?.getAttribute('aria-label') || node?.textContent || '0';
    const n = Number(String(value).replace(/[^0-9]/g, ''));
    return Number.isFinite(n) ? n : 0;
  };
  const handleFromHref = (href) => {
    try { const u = new URL(href, location.href); return u.pathname.match(/^\/([A-Za-z0-9_]+)(?:\/|$)/)?.[1] || null; } catch { return null; }
  };
  const articles = [...document.querySelectorAll('article')].map((article) => {
    const links = [...article.querySelectorAll('a[href*="/status/"]')].map((a) => canonical(a.href)).filter(Boolean);
    const time = article.querySelector('time');
    const user = article.querySelector('[data-testid="User-Name"]');
    const handle = (user?.textContent || '').match(/@[A-Za-z0-9_]+/)?.[0] || '';
    const replyContext = [...article.querySelectorAll('div, span')].find((node) => /^Replying to(?:\s|$)/i.test(node.textContent?.trim() || ''));
    const replyToHandles = replyContext ? [...replyContext.querySelectorAll('a[href]')].map((a) => handleFromHref(a.href)).filter(Boolean) : [];
    return { statusUrl: canonical(time?.closest('a')?.href || '') || '', statusLinks: links, replyToHandles,
      text: article.querySelector('[data-testid="tweetText"]')?.textContent || '', authorHandle: handle,
      authorName: (user?.textContent || '').replace(/@[A-Za-z0-9_]+.*/, '').trim(),
      createdAt: time?.getAttribute('datetime') || '', likeCount: metric(article) };
  });
  return { articles, pageStatusUrls: articles.map((article) => article.statusUrl).filter(Boolean) };
}`;

function pageId(value: unknown) {
	if (!value || typeof value !== "object") return null;
	const id = (value as Record<string, unknown>).pageId;
	if (typeof id === "number" && Number.isSafeInteger(id)) return id;
	if (typeof id === "string" && /^\d+$/.test(id)) {
		const numericId = Number(id);
		return Number.isSafeInteger(numericId) ? numericId : null;
	}
	return null;
}

function asPayload(value: unknown): BrowserReplyDomPayload {
	if (
		!value ||
		typeof value !== "object" ||
		!Array.isArray((value as { articles?: unknown }).articles) ||
		!Array.isArray((value as { pageStatusUrls?: unknown }).pageStatusUrls)
	) {
		throw new Error("browser returned an invalid DOM payload");
	}
	return value as BrowserReplyDomPayload;
}

/** Normalizes Chrome DevTools' evaluate_script result without accepting page text. */
export function unwrapBrowserReplyDomPayload(
	value: unknown,
): BrowserReplyDomPayload {
	if (
		value &&
		typeof value === "object" &&
		typeof (value as { message?: unknown }).message === "string"
	) {
		const match = (value as { message: string }).message.match(
			/^Script ran on page and returned:\r?\n```json\r?\n([\s\S]*?)\r?\n```$/,
		);
		if (!match) throw new Error("browser returned an invalid DOM payload");
		try {
			return asPayload(JSON.parse(match[1]));
		} catch {
			throw new Error("browser returned an invalid DOM payload");
		}
	}
	return asPayload(value);
}

export async function previewBookmarkRepliesInBrowser(
	options: {
		limit?: number;
		sourceTweetIds?: string[];
		chrome?: ChromeDevToolsCli;
	} = {},
): Promise<BookmarkReplyPreview> {
	const limit = options.limit ?? 5;
	if (!Number.isInteger(limit) || limit < 1)
		throw new Error("--limit must be a positive integer");
	if (limit > 5) throw new Error("--limit must not exceed 5");
	const requestedSourceIds = options.sourceTweetIds?.map((id) => id.trim());
	if (!requestedSourceIds?.length || requestedSourceIds.some((id) => !id)) {
		throw new Error(
			"--source must be a non-empty comma-separated list of tweet ids",
		);
	}
	const availableSources = listBookmarkReplySources(Number.MAX_SAFE_INTEGER);
	const sourcesById = new Map(
		availableSources.map((source) => [source.id, source]),
	);
	const unknownSourceIds = requestedSourceIds.filter(
		(id) => !sourcesById.has(id),
	);
	if (unknownSourceIds.length > 0) {
		throw new Error(
			`Unknown bookmark or indexed-parent source id(s): ${unknownSourceIds.join(", ")}`,
		);
	}
	const sources = requestedSourceIds
		.map((id) => sourcesById.get(id))
		.filter((source): source is BookmarkReplySource => Boolean(source))
		.slice(0, limit);
	const chrome = options.chrome ?? createChromeDevToolsCli();
	try {
		await chrome.assertReady();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			sources: sources.map((source) => ({
				source,
				status: "unavailable",
				candidates: [],
				error: message,
			})),
			summary: {
				scanned: sources.length,
				bird: 0,
				xurl: 0,
				browser: 0,
				unavailable: sources.length,
				candidates: 0,
			},
		};
	}
	const previewSources: BookmarkReplyPreviewSource[] = [];
	for (const source of sources) {
		if (!source.authorHandle) {
			previewSources.push({
				source,
				status: "unavailable",
				candidates: [],
				error: "source author handle is unavailable",
			});
			continue;
		}
		let id: number | null = null;
		try {
			const handle = source.authorHandle.replace(/^@/, "");
			if (!handle) throw new Error("source author handle is unavailable");
			id = pageId(
				await chrome.newPage(`https://x.com/${handle}/status/${source.id}`),
			);
			if (id === null) throw new Error("browser did not return a page id");
			await chrome.selectPage(id);
			const payload = unwrapBrowserReplyDomPayload(
				await chrome.evaluateScript(BROWSER_REPLY_DOM_SCRIPT),
			);
			if (!browserPageMatchesSource(source, payload)) {
				previewSources.push({
					source,
					status: "unavailable",
					candidates: [],
					error:
						"initial browser page did not prove the requested source status",
				});
				continue;
			}
			const candidates = transformBrowserReplyDom(source, payload);
			previewSources.push(
				candidates.length > 0
					? { source, status: "browser", candidates }
					: {
							source,
							status: "unavailable",
							candidates: [],
							error: "no provable direct replies in initial rendered DOM",
						},
			);
		} catch (error) {
			previewSources.push({
				source,
				status: "unavailable",
				candidates: [],
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			if (id) {
				try {
					await chrome.closePage(id);
				} catch {
					/* Preserve extraction result; this tab is still only agent-created. */
				}
			}
		}
	}
	return {
		sources: previewSources,
		summary: {
			scanned: previewSources.length,
			bird: 0,
			xurl: 0,
			browser: previewSources.filter((source) => source.status === "browser")
				.length,
			unavailable: previewSources.filter(
				(source) => source.status === "unavailable",
			).length,
			candidates: previewSources.reduce(
				(total, source) => total + source.candidates.length,
				0,
			),
		},
	};
}
