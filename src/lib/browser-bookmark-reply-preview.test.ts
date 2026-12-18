// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetBirdclawPathsForTests } from "./config";
import { getNativeDb, resetDatabaseForTests } from "./db";
import {
	previewBookmarkRepliesInBrowser,
	transformBrowserReplyDom,
	unwrapBrowserReplyDomPayload,
	type BrowserReplyDomArticle,
} from "./browser-bookmark-reply-preview";
import type { BookmarkReplySource } from "./bookmark-reply-enrichment";
import { importBookmarkReplySelections } from "./bookmark-reply-enrichment";
import type { ChromeDevToolsCli } from "./chrome-devtools-cli";

const roots: string[] = [];
const source: BookmarkReplySource = {
	id: "100",
	text: "source",
	conversationId: null,
	authorHandle: "owner",
};

function article(
	id: string,
	createdAt: string,
	links?: string[],
): BrowserReplyDomArticle {
	const statusUrl = `https://x.com/replier/status/${id}`;
	return {
		statusUrl,
		statusLinks: links ?? [statusUrl, "https://x.com/owner/status/100"],
		replyToHandles: ["owner"],
		text: `reply ${id}`,
		authorHandle: "replier",
		authorName: "Replier",
		createdAt,
		likeCount: 7,
	};
}

function sourceArticle(): BrowserReplyDomArticle {
	return {
		statusUrl: "https://x.com/owner/status/100",
		statusLinks: ["https://x.com/owner/status/100"],
		replyToHandles: [],
		text: "source",
		authorHandle: "owner",
		authorName: "Owner",
		createdAt: "2026-01-01T00:00:00.000Z",
		likeCount: 0,
	};
}

function payload(articles: unknown[]) {
	return {
		articles: [sourceArticle(), ...articles],
		pageStatusUrls: ["https://x.com/owner/status/100"],
	};
}

function setup(handle: string | null = "owner") {
	const root = mkdtempSync(path.join(os.tmpdir(), "birdclaw-browser-preview-"));
	roots.push(root);
	process.env.BIRDCLAW_HOME = root;
	resetBirdclawPathsForTests();
	resetDatabaseForTests();
	const profile = `insert into profiles (id, handle, display_name, bio, followers_count, avatar_hue, created_at) values ('p', '${handle ?? ""}', 'Owner', '', 0, 0, '2026-01-01T00:00:00.000Z');`;
	getNativeDb({ seedDemoData: false }).exec(`${profile}
    insert into tweets (id, account_id, author_profile_id, kind, text, created_at, is_replied, reply_to_id, like_count, media_count, bookmarked, liked, entities_json, media_json, quoted_tweet_id, conversation_id)
	    values ('100', 'a', 'p', 'bookmark', 'source', '2026-01-01T00:00:00.000Z', 0, null, 0, 0, 1, 0, '{}', '[]', null, null);
    insert into tweet_collections (account_id, tweet_id, kind, collected_at, source, raw_json, updated_at) values ('a', '100', 'bookmarks', null, 'test', '{}', '2026-01-01T00:00:00.000Z');`);
}

function chrome(
	payload: unknown,
	failure?: Error,
): ChromeDevToolsCli & {
	newPage: ReturnType<typeof vi.fn>;
	closePage: ReturnType<typeof vi.fn>;
} {
	return {
		assertReady: vi.fn().mockResolvedValue(undefined),
		status: vi.fn(),
		newPage: vi.fn().mockResolvedValue({ pageId: 73 }),
		selectPage: vi.fn().mockResolvedValue({}),
		evaluateScript: vi
			.fn()
			.mockImplementation(() =>
				failure ? Promise.reject(failure) : Promise.resolve(payload),
			),
		closePage: vi.fn().mockResolvedValue({}),
	};
}

afterEach(() => {
	resetDatabaseForTests();
	resetBirdclawPathsForTests();
	delete process.env.BIRDCLAW_HOME;
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("browser bookmark reply preview", () => {
	it("unwraps the evaluate_script JSON fence without changing a direct DOM payload", () => {
		const direct = payload([]);
		expect(unwrapBrowserReplyDomPayload(direct)).toBe(direct);
		expect(
			unwrapBrowserReplyDomPayload({
				message: `Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(direct)}\n\`\`\``,
			}),
		).toEqual(direct);
	});

	it("rejects malformed evaluate_script message envelopes", () => {
		expect(() =>
			unwrapBrowserReplyDomPayload({
				message: "Script ran on page and returned:\n```json\nnot-json\n```",
			}),
		).toThrow("browser returned an invalid DOM payload");
	});

	it("keeps only proven direct replies, deduplicates, sorts, and caps at 25", () => {
		const articles = Array.from({ length: 26 }, (_, index) =>
			article(
				String(200 + index),
				`2026-01-${String(27 - index).padStart(2, "0")}T00:00:00.000Z`,
			),
		);
		const candidates = transformBrowserReplyDom(
			source,
			payload([
				...articles,
				article("200", "2026-01-01T00:00:00.000Z"),
				article("300", "2026-01-01T00:00:00.000Z", [
					"https://x.com/replier/status/300",
					"https://x.com/owner/status/100",
					"https://x.com/other/status/200",
				]),
				{
					...article("303", "2026-01-01T00:00:00.000Z"),
					replyToHandles: [],
				},
				{ ...article("301", "bad-date"), createdAt: "bad-date" },
				{ ...article("302", "2026-01-01T00:00:00.000Z"), text: "" },
				{ statusUrl: 123, statusLinks: null, text: null },
			]),
		);
		expect(candidates).toHaveLength(25);
		expect(candidates.every((candidate) => candidate.replyToId === "100")).toBe(
			true,
		);
		expect(candidates.map((candidate) => candidate.id)).not.toContain("300");
		expect(candidates.map((candidate) => candidate.id)).not.toContain("303");
		expect(candidates[0]?.id).toBe("225");
		expect(candidates[0]?.tweet.referenced_tweets).toEqual([
			{ type: "replied_to", id: "100" },
		]);
		expect(candidates[0]?.media).toEqual([]);
	});

	it("uses only a new agent-created tab and closes it on success", async () => {
		setup("@owner");
		const client = chrome(
			payload([article("200", "2026-01-02T00:00:00.000Z")]),
		);
		const transaction = vi.spyOn(
			getNativeDb({ seedDemoData: false }),
			"transaction",
		);
		const preview = await previewBookmarkRepliesInBrowser({
			sourceTweetIds: ["100"],
			chrome: client,
		});
		expect(client.assertReady).toHaveBeenCalledTimes(1);
		expect(client.newPage).toHaveBeenCalledWith(
			"https://x.com/owner/status/100",
		);
		expect(client.selectPage).toHaveBeenCalledWith(73);
		expect(client.evaluateScript).toHaveBeenCalledWith(expect.any(String));
		expect(client.closePage).toHaveBeenCalledWith(73);
		expect(preview.sources[0]).toMatchObject({
			status: "browser",
			candidates: [expect.objectContaining({ id: "200" })],
		});
		expect(preview.summary).toMatchObject({ browser: 1, bird: 0, xurl: 0 });
		expect(transaction).not.toHaveBeenCalled();
	});

	it("does not open a tab for a source without a handle", async () => {
		setup(null);
		const client = chrome(payload([]));
		const preview = await previewBookmarkRepliesInBrowser({
			sourceTweetIds: ["100"],
			chrome: client,
		});
		expect(client.newPage).not.toHaveBeenCalled();
		expect(preview.sources[0]).toMatchObject({
			status: "unavailable",
			candidates: [],
		});
	});

	it("closes its exact new tab after extraction failure without database writes", async () => {
		setup();
		const client = chrome({}, new Error("bad payload"));
		const db = getNativeDb({ seedDemoData: false });
		const before = db.prepare("select count(*) as count from tweets").get();
		const preview = await previewBookmarkRepliesInBrowser({
			sourceTweetIds: ["100"],
			chrome: client,
		});
		expect(client.closePage).toHaveBeenCalledWith(73);
		expect(preview.sources[0]?.status).toBe("unavailable");
		expect(db.prepare("select count(*) as count from tweets").get()).toEqual(
			before,
		);
	});

	it("reports wrong pages and no provable candidates as unavailable", async () => {
		setup();
		const wrongPage = chrome({
			articles: [article("200", "2026-01-02T00:00:00.000Z")],
			pageStatusUrls: ["https://x.com/owner/status/999"],
		});
		const wrongPreview = await previewBookmarkRepliesInBrowser({
			sourceTweetIds: ["100"],
			chrome: wrongPage,
		});
		expect(wrongPreview.sources[0]).toMatchObject({
			status: "unavailable",
			error: expect.stringMatching(/did not prove/),
		});

		const noReplies = chrome(payload([]));
		const emptyPreview = await previewBookmarkRepliesInBrowser({
			sourceTweetIds: ["100"],
			chrome: noReplies,
		});
		expect(emptyPreview.sources[0]).toMatchObject({
			status: "unavailable",
			error: expect.stringMatching(/no provable/),
		});
	});

	it("excludes replies authored by the source author", () => {
		const selfReply = {
			...article("200", "2026-01-02T00:00:00.000Z"),
			authorHandle: "@owner",
		};
		expect(transformBrowserReplyDom(source, payload([selfReply]))).toEqual([]);
	});

	it("produces candidates accepted by the real importer validation and writer", async () => {
		setup();
		const [candidate] = transformBrowserReplyDom(
			source,
			payload([article("200", "2026-01-02T00:00:00.000Z")]),
		);
		if (!candidate) throw new Error("fixture did not produce a candidate");
		const result = await importBookmarkReplySelections({
			preview: {
				sources: [{ source, status: "browser", candidates: [candidate] }],
				summary: {
					scanned: 1,
					bird: 0,
					xurl: 0,
					browser: 1,
					unavailable: 0,
					candidates: 1,
				},
			},
			selections: [
				{
					sourceTweetId: source.id,
					replies: [{ replyTweetId: candidate.id, selectionReason: "test" }],
				},
			],
			selector: "test",
		});
		expect(result).toEqual({ sources: 1, selected: 1 });
	});

	it("limits explicitly selected browser sources to five by default", async () => {
		setup();
		const db = getNativeDb({ seedDemoData: false });
		for (let id = 101; id <= 105; id += 1) {
			db.prepare(
				"insert into tweets (id, account_id, author_profile_id, kind, text, created_at, is_replied, reply_to_id, like_count, media_count, bookmarked, liked, entities_json, media_json, quoted_tweet_id, conversation_id) values (?, 'a', 'p', 'bookmark', 'source', ?, 0, null, 0, 0, 1, 0, '{}', '[]', null, null)",
			).run(String(id), `2026-01-${id - 100 + 1}T00:00:00.000Z`);
			db.prepare(
				"insert into tweet_collections (account_id, tweet_id, kind, collected_at, source, raw_json, updated_at) values ('a', ?, 'bookmarks', null, 'test', '{}', '2026-01-01T00:00:00.000Z')",
			).run(String(id));
		}
		const client = chrome({ articles: [], pageStatusUrls: [] });
		const preview = await previewBookmarkRepliesInBrowser({
			sourceTweetIds: ["100", "101", "102", "103", "104"],
			chrome: client,
		});
		expect(preview.summary.scanned).toBe(5);
		expect(client.newPage).toHaveBeenCalledTimes(5);
	});

	it("rejects missing or unknown sources before any Chrome command", async () => {
		setup();
		const missingSourceClient = chrome(payload([]));
		await expect(
			previewBookmarkRepliesInBrowser({ chrome: missingSourceClient }),
		).rejects.toThrow(/--source must be a non-empty/);
		expect(missingSourceClient.assertReady).not.toHaveBeenCalled();
		expect(missingSourceClient.newPage).not.toHaveBeenCalled();

		const unknownSourceClient = chrome(payload([]));
		await expect(
			previewBookmarkRepliesInBrowser({
				sourceTweetIds: ["missing"],
				chrome: unknownSourceClient,
			}),
		).rejects.toThrow(
			/Unknown bookmark or indexed-parent source id\(s\): missing/,
		);
		expect(unknownSourceClient.assertReady).not.toHaveBeenCalled();
		expect(unknownSourceClient.newPage).not.toHaveBeenCalled();
	});

	it("returns unavailable sources when Chrome is not ready", async () => {
		setup();
		const client = chrome(payload([]));
		vi.mocked(client.assertReady).mockRejectedValueOnce(
			new Error("Chrome DevTools daemon is not running"),
		);

		await expect(
			previewBookmarkRepliesInBrowser({
				sourceTweetIds: ["100"],
				chrome: client,
			}),
		).resolves.toMatchObject({
			sources: [
				{
					status: "unavailable",
					candidates: [],
					error: "Chrome DevTools daemon is not running",
				},
			],
			summary: { scanned: 1, browser: 0, unavailable: 1, candidates: 0 },
		});
		expect(client.newPage).not.toHaveBeenCalled();
	});

	it("rejects browser source limits above five before Chrome work", async () => {
		setup();
		const client = chrome(payload([]));
		await expect(
			previewBookmarkRepliesInBrowser({
				limit: 6,
				sourceTweetIds: ["100"],
				chrome: client,
			}),
		).rejects.toThrow("--limit must not exceed 5");
		expect(client.assertReady).not.toHaveBeenCalled();
		expect(client.newPage).not.toHaveBeenCalled();
	});
});
