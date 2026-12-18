// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetBirdclawPathsForTests } from "./config";
import { getNativeDb, resetDatabaseForTests } from "./db";

const mocks = vi.hoisted(() => ({
	listThreadViaBird: vi.fn(),
	lookupTweetsByIds: vi.fn(),
	searchRecentByConversationId: vi.fn(),
	selectHighSignalBookmarkReplies: vi.fn(),
}));

vi.mock("./bird", () => ({
	listThreadViaBird: (...args: unknown[]) => mocks.listThreadViaBird(...args),
}));

vi.mock("./tweet-lookup", () => ({
	lookupTweetsByIds: (...args: unknown[]) => mocks.lookupTweetsByIds(...args),
}));

vi.mock("./xurl", () => ({
	searchRecentByConversationId: (...args: unknown[]) =>
		mocks.searchRecentByConversationId(...args),
}));

vi.mock("./openai", () => ({
	selectHighSignalBookmarkReplies: (...args: unknown[]) =>
		mocks.selectHighSignalBookmarkReplies(...args),
}));

const tempRoots: string[] = [];

function setupTempHome() {
	const tempRoot = mkdtempSync(path.join(os.tmpdir(), "birdclaw-replies-"));
	tempRoots.push(tempRoot);
	process.env.BIRDCLAW_HOME = tempRoot;
	resetBirdclawPathsForTests();
	resetDatabaseForTests();
}

function insertSourceTweets() {
	getNativeDb({ seedDemoData: false }).exec(`
    insert into tweets (
      id, account_id, author_profile_id, kind, text, created_at,
      is_replied, reply_to_id, like_count, media_count, bookmarked, liked,
      entities_json, media_json, quoted_tweet_id, conversation_id
    ) values
      ('reply_parent', 'acct_primary', 'profile_me', 'reference', 'Parent post',
       '2026-03-11T12:00:00.000Z', 0, null, 0, 0, 0, 0, '{}', '[]', null, 'conversation_parent'),
      ('reply_bookmark', 'acct_primary', 'profile_me', 'bookmark', 'Bookmark post',
       '2026-03-11T12:01:00.000Z', 0, null, 0, 0, 1, 0, '{}', '[]', 'reply_parent', 'conversation_bookmark');
    insert into tweet_collections (
      account_id, tweet_id, kind, collected_at, source, raw_json, updated_at
    ) values (
      'acct_primary', 'reply_bookmark', 'bookmarks', null, 'test', '{}',
      '2026-03-11T12:01:00.000Z'
    );
  `);
}

function reply(id: string, replyToId: string, createdAt: string) {
	return {
		id,
		author_id: "42",
		text: `${id} implementation detail`,
		created_at: createdAt,
		conversation_id: "conversation_bookmark",
		referenced_tweets: [{ type: "replied_to", id: replyToId }],
		public_metrics: { like_count: 2 },
	};
}

afterEach(() => {
	resetDatabaseForTests();
	resetBirdclawPathsForTests();
	delete process.env.BIRDCLAW_HOME;
	mocks.listThreadViaBird.mockReset();
	mocks.lookupTweetsByIds.mockReset();
	mocks.searchRecentByConversationId.mockReset();
	mocks.selectHighSignalBookmarkReplies.mockReset();
	for (const tempRoot of tempRoots.splice(0)) {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

describe("bookmark reply enrichment", () => {
	it("previews direct replies without writing, preferring bird then falling back to xurl", async () => {
		setupTempHome();
		insertSourceTweets();
		mocks.listThreadViaBird.mockImplementation(
			({ tweetId }: { tweetId: string }) => {
				if (tweetId === "reply_parent") {
					return Promise.reject(new Error("bird unavailable"));
				}
				return Promise.resolve({
					data: [
						reply("nested", "direct_late", "2026-03-11T12:04:00.000Z"),
						reply("direct_late", "reply_bookmark", "2026-03-11T12:03:00.000Z"),
						reply("direct_early", "reply_bookmark", "2026-03-11T12:02:00.000Z"),
					],
					includes: { users: [{ id: "42", username: "sam", name: "Sam" }] },
				});
			},
		);
		mocks.searchRecentByConversationId.mockResolvedValue({
			data: [
				reply("parent_direct", "reply_parent", "2026-03-11T12:05:00.000Z"),
			],
			includes: { users: [{ id: "42", username: "sam", name: "Sam" }] },
		});

		const before = getNativeDb({ seedDemoData: false })
			.prepare("select count(*) as count from tweets")
			.get() as { count: number };
		const { previewBookmarkReplyCandidates } =
			await import("./bookmark-reply-enrichment");
		const preview = await previewBookmarkReplyCandidates({ limit: 10 });
		const after = getNativeDb({ seedDemoData: false })
			.prepare("select count(*) as count from tweets")
			.get() as { count: number };

		expect(before.count).toBe(after.count);
		expect(preview.sources).toEqual([
			expect.objectContaining({
				source: expect.objectContaining({ id: "reply_bookmark" }),
				status: "bird",
				candidates: [
					expect.objectContaining({ id: "direct_early" }),
					expect.objectContaining({ id: "direct_late" }),
				],
			}),
			expect.objectContaining({
				source: expect.objectContaining({ id: "reply_parent" }),
				status: "xurl",
				candidates: [expect.objectContaining({ id: "parent_direct" })],
			}),
		]);
		expect(mocks.searchRecentByConversationId).toHaveBeenCalledWith(
			"conversation_parent",
			expect.objectContaining({ maxResults: 25 }),
		);
	});

	it("resolves a missing source conversation id from tweet lookup before falling back to xurl", async () => {
		setupTempHome();
		getNativeDb({ seedDemoData: false }).exec(`
      insert into tweets (
        id, account_id, author_profile_id, kind, text, created_at,
        is_replied, reply_to_id, like_count, media_count, bookmarked, liked,
        entities_json, media_json, quoted_tweet_id, conversation_id
      ) values (
        'reply_bookmark', 'acct_primary', 'profile_me', 'bookmark', 'Bookmark post',
        '2026-03-11T12:01:00.000Z', 0, null, 0, 0, 1, 0, '{}', '[]', null, null
      );
      insert into tweet_collections (
        account_id, tweet_id, kind, collected_at, source, raw_json, updated_at
      ) values (
        'acct_primary', 'reply_bookmark', 'bookmarks', null, 'test', '{}',
        '2026-03-11T12:01:00.000Z'
      );
    `);
		mocks.listThreadViaBird.mockRejectedValue(new Error("bird unavailable"));
		mocks.lookupTweetsByIds.mockResolvedValue({
			data: [
				{
					id: "reply_bookmark",
					created_at: "2026-03-11T12:01:00.000Z",
					conversation_id: "conversation_bookmark",
				},
			],
		});
		mocks.searchRecentByConversationId.mockResolvedValue({
			data: [
				reply("direct_early", "reply_bookmark", "2026-03-11T12:02:00.000Z"),
			],
			includes: { users: [{ id: "42", username: "sam", name: "Sam" }] },
		});

		const { previewBookmarkReplyCandidates } =
			await import("./bookmark-reply-enrichment");
		const preview = await previewBookmarkReplyCandidates({ limit: 1 });

		expect(mocks.lookupTweetsByIds).toHaveBeenCalledWith(["reply_bookmark"]);
		expect(mocks.searchRecentByConversationId).toHaveBeenCalledWith(
			"conversation_bookmark",
			expect.objectContaining({ maxResults: 25 }),
		);
		expect(preview.sources[0]).toEqual(
			expect.objectContaining({
				status: "xurl",
				candidates: [expect.objectContaining({ id: "direct_early" })],
			}),
		);
		// Preview lookup is read-only; it may use the resolved ID for xurl but must not cache it.
		expect(
			getNativeDb({ seedDemoData: false })
				.prepare("select conversation_id from tweets where id = ?")
				.get("reply_bookmark"),
		).toEqual({ conversation_id: null });
	});

	it("falls back to local canonical replies when live thread search is unavailable", async () => {
		setupTempHome();
		getNativeDb({ seedDemoData: false }).exec(`
      insert into profiles (
        id, handle, display_name, bio, followers_count, following_count,
        avatar_hue, avatar_url, location, url, verified_type, entities_json,
        raw_json, created_at
      ) values (
        'profile_source', 'source', 'Source', '', 0, 0, 0, null, null, null, null, '{}', '{}', '2026-03-11T12:00:00.000Z'
      ), (
        'profile_reply', 'reply', 'Reply', '', 0, 0, 0, null, null, null, null, '{}', '{}', '2026-03-11T12:00:00.000Z'
      );
      insert into tweets (
        id, account_id, author_profile_id, kind, text, created_at,
        is_replied, reply_to_id, like_count, media_count, bookmarked, liked,
        entities_json, media_json, quoted_tweet_id, conversation_id
      ) values (
        'reply_bookmark', 'acct_primary', 'profile_source', 'bookmark', 'Bookmark post',
        '2026-03-11T12:01:00.000Z', 0, null, 0, 0, 1, 0, '{}', '[]', null, null
      ), (
        'local_reply', 'acct_primary', 'profile_reply', 'reference', 'Local reply',
        '2026-03-11T12:02:00.000Z', 1, 'reply_bookmark', 12, 0, 0, 0,
        '{"urls":[{"start":0,"end":5,"url":"https://t.co/x","expanded_url":"https://example.com"}]}',
        '[]', null, null
      );
      insert into tweet_collections (
        account_id, tweet_id, kind, collected_at, source, raw_json, updated_at
      ) values (
        'acct_primary', 'reply_bookmark', 'bookmarks', null, 'test', '{}',
        '2026-03-11T12:01:00.000Z'
      );
    `);
		mocks.listThreadViaBird.mockRejectedValue(new Error("bird unavailable"));
		mocks.lookupTweetsByIds.mockResolvedValue({ data: [] });
		mocks.searchRecentByConversationId.mockRejectedValue(
			new Error("xurl empty"),
		);

		const { previewBookmarkReplyCandidates } =
			await import("./bookmark-reply-enrichment");
		const preview = await previewBookmarkReplyCandidates({ limit: 1 });

		expect(preview.sources[0]).toEqual(
			expect.objectContaining({
				status: "local",
				candidates: [expect.objectContaining({ id: "local_reply" })],
			}),
		);
	});

	it("imports only previewed candidates, caps selections, and refreshes saved reasons", async () => {
		setupTempHome();
		insertSourceTweets();
		mocks.listThreadViaBird.mockResolvedValue({
			data: [
				reply("import_direct", "reply_bookmark", "2026-03-11T12:02:00.000Z"),
			],
			includes: { users: [{ id: "42", username: "sam", name: "Sam" }] },
		});
		const { importBookmarkReplySelections, previewBookmarkReplyCandidates } =
			await import("./bookmark-reply-enrichment");
		const preview = await previewBookmarkReplyCandidates({
			limit: 1,
			sourceTweetIds: ["reply_bookmark"],
		});

		await expect(
			importBookmarkReplySelections({
				preview,
				selector: "codex",
				selections: [
					{
						sourceTweetId: "reply_bookmark",
						replies: [
							{ replyTweetId: "not_in_preview", selectionReason: "Nope" },
						],
					},
				],
			}),
		).rejects.toThrow("was not present in the preview");

		await expect(
			importBookmarkReplySelections({
				preview,
				selector: "codex",
				selections: [
					{
						sourceTweetId: "reply_bookmark",
						replies: Array.from({ length: 6 }, () => ({
							replyTweetId: "import_direct",
							selectionReason: "Too many",
						})),
					},
				],
			}),
		).rejects.toThrow("at most 5");

		await importBookmarkReplySelections({
			preview,
			selector: "codex",
			selections: [
				{
					sourceTweetId: "reply_bookmark",
					replies: [
						{
							replyTweetId: "import_direct",
							selectionReason: "Concrete implementation detail.",
						},
					],
				},
			],
		});
		await importBookmarkReplySelections({
			preview,
			selector: "codex",
			selections: [
				{
					sourceTweetId: "reply_bookmark",
					replies: [
						{
							replyTweetId: "import_direct",
							selectionReason: "Updated reason.",
						},
					],
				},
			],
		});

		expect(
			getNativeDb({ seedDemoData: false })
				.prepare(
					"select selection_reason, selector from bookmark_reply_selections where source_tweet_id = ? and reply_tweet_id = ?",
				)
				.get("reply_bookmark", "import_direct"),
		).toEqual({ selection_reason: "Updated reason.", selector: "codex" });
		expect(
			getNativeDb({ seedDemoData: false })
				.prepare(
					"select count(*) as count from tweets where id = 'import_direct'",
				)
				.get(),
		).toEqual({ count: 1 });
	});

	it("rejects untrusted preview candidates and unknown sources before importing", async () => {
		setupTempHome();
		insertSourceTweets();
		const { importBookmarkReplySelections } =
			await import("./bookmark-reply-enrichment");
		const base = reply("direct", "reply_bookmark", "2026-03-11T12:02:00.000Z");
		const candidate = {
			id: "direct",
			text: base.text,
			createdAt: base.created_at,
			conversationId: null,
			replyToId: "reply_bookmark",
			likeCount: 0,
			author: { id: "42", handle: "sam", displayName: "Sam" },
			tweet: base,
			media: [],
		};
		const preview = (value = candidate, sourceTweetId = "reply_bookmark") => ({
			sources: [
				{
					source: {
						id: sourceTweetId,
						text: "source",
						conversationId: null,
						authorHandle: "source",
					},
					status: "bird" as const,
					candidates: [value],
				},
			],
			summary: {
				scanned: 1,
				bird: 1,
				xurl: 0,
				browser: 0,
				unavailable: 0,
				candidates: 1,
			},
		});
		const select = (sourceTweetId = "reply_bookmark") => [
			{
				sourceTweetId,
				replies: [{ replyTweetId: "direct", selectionReason: "test" }],
			},
		];
		await expect(
			importBookmarkReplySelections({
				preview: preview({ ...candidate, tweet: { ...base, id: "other" } }),
				selections: select(),
				selector: "test",
			}),
		).rejects.toThrow(/malformed/);
		await expect(
			importBookmarkReplySelections({
				preview: preview(candidate, "unknown"),
				selections: select("unknown"),
				selector: "test",
			}),
		).rejects.toThrow(/not a current bookmark/);
		await expect(
			importBookmarkReplySelections({
				preview: preview({
					...candidate,
					tweet: {
						...base,
						referenced_tweets: [{ type: "replied_to", id: "someone_else" }],
					},
				}),
				selections: select(),
				selector: "test",
			}),
		).rejects.toThrow(/not a direct reply/);
		const db = getNativeDb({ seedDemoData: false });
		const transaction = vi.spyOn(db, "transaction");
		const before = db.prepare("select count(*) as count from tweets").get();
		const selectionsBefore = db
			.prepare("select count(*) as count from bookmark_reply_selections")
			.get();
		await expect(
			importBookmarkReplySelections({
				preview: preview({ ...candidate, media: [{}] as never[] }),
				selections: select(),
				selector: "test",
			}),
		).rejects.toThrow(/malformed reply or media/);
		await expect(
			importBookmarkReplySelections({
				preview: preview({
					...candidate,
					author: { ...candidate.author, handle: 7 as never },
				}),
				selections: select(),
				selector: "test",
			}),
		).rejects.toThrow(/malformed candidate/);
		expect(transaction).not.toHaveBeenCalled();
		expect(db.prepare("select count(*) as count from tweets").get()).toEqual(
			before,
		);
		expect(
			db
				.prepare("select count(*) as count from bookmark_reply_selections")
				.get(),
		).toEqual(selectionsBefore);
	});

	it("requires an explicit provider and model before automated enrichment", async () => {
		setupTempHome();
		const { enrichBookmarkReplies } =
			await import("./bookmark-reply-enrichment");

		await expect(enrichBookmarkReplies({ model: "qwen/test" })).rejects.toThrow(
			"--provider is required",
		);
		await expect(
			enrichBookmarkReplies({ provider: "openrouter" }),
		).rejects.toThrow("--model is required");
		expect(mocks.selectHighSignalBookmarkReplies).not.toHaveBeenCalled();
	});
});
