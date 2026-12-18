import { listThreadViaBird } from "./bird";
import type {
	BookmarkReplyCandidate,
	BookmarkReplyPreview,
	BookmarkReplyPreviewSource,
} from "./bookmark-reply-contracts";
import {
	listBookmarkReplySources,
	type BookmarkReplySource,
} from "./bookmark-reply-sources";
import { getNativeDb } from "./db";
import { buildMediaJsonFromIncludes, countTweetMedia } from "./media-includes";
import { selectHighSignalBookmarkReplies, type AIProvider } from "./openai";
import { lookupTweetsByIds } from "./tweet-lookup";
import type { XurlMediaItem, XurlMentionData, XurlMentionUser } from "./types";
import { searchRecentByConversationId } from "./xurl";
import { upsertProfileFromXUser } from "./x-profile";

const REPLY_CANDIDATE_LIMIT = 25;
const SELECTED_REPLY_LIMIT = 5;

export {
	listBookmarkReplySources,
	type BookmarkReplySource,
} from "./bookmark-reply-sources";

export type {
	BookmarkReplyCandidate,
	BookmarkReplyPreview,
	BookmarkReplyPreviewSource,
} from "./bookmark-reply-contracts";

export interface BookmarkReplySelectionInput {
	sourceTweetId: string;
	replies: Array<{
		replyTweetId: string;
		selectionReason: string;
	}>;
}

function getReferencedTweetId(tweet: XurlMentionData, type: string) {
	return tweet.referenced_tweets?.find((reference) => reference.type === type)
		?.id;
}

function directReplyCandidates(
	sourceTweetId: string,
	tweets: XurlMentionData[],
	users: XurlMentionUser[] = [],
	media: XurlMediaItem[] = [],
) {
	const usersById = new Map(users.map((user) => [user.id, user]));
	const candidates = new Map<string, BookmarkReplyCandidate>();
	for (const tweet of tweets) {
		const replyToId = getReferencedTweetId(tweet, "replied_to");
		if (replyToId !== sourceTweetId || candidates.has(tweet.id)) continue;
		const author = usersById.get(tweet.author_id);
		candidates.set(tweet.id, {
			id: tweet.id,
			text: tweet.text,
			createdAt: tweet.created_at,
			conversationId: tweet.conversation_id ?? null,
			replyToId,
			likeCount: Number(tweet.public_metrics?.like_count ?? 0),
			author: {
				id: tweet.author_id,
				handle: author?.username ?? `user_${tweet.author_id}`,
				displayName:
					author?.name ?? author?.username ?? `user_${tweet.author_id}`,
			},
			tweet,
			media,
		});
	}
	return Array.from(candidates.values())
		.sort(
			(left, right) =>
				left.createdAt.localeCompare(right.createdAt) ||
				left.id.localeCompare(right.id),
		)
		.slice(0, REPLY_CANDIDATE_LIMIT);
}

function localReplyCandidates(sourceTweetId: string) {
	const db = getNativeDb({ seedDemoData: false });
	const rows = db
		.prepare(
			`
      select
        tweets.id,
        tweets.text,
        tweets.created_at,
        tweets.conversation_id,
        tweets.reply_to_id,
        tweets.like_count,
        tweets.entities_json,
        tweets.media_json,
        tweets.author_profile_id,
        profiles.handle,
        profiles.display_name
      from tweets
      join profiles on profiles.id = tweets.author_profile_id
      where tweets.reply_to_id = ?
      order by tweets.created_at asc, tweets.id asc
      limit ?
      `,
		)
		.all(sourceTweetId, REPLY_CANDIDATE_LIMIT) as Array<{
		id: string;
		text: string;
		created_at: string;
		conversation_id: string | null;
		reply_to_id: string | null;
		like_count: number;
		entities_json: string;
		media_json: string;
		author_profile_id: string;
		handle: string;
		display_name: string;
	}>;
	return rows.map((row) => ({
		id: row.id,
		text: row.text,
		createdAt: row.created_at,
		conversationId: row.conversation_id,
		replyToId: row.reply_to_id ?? sourceTweetId,
		likeCount: Number(row.like_count ?? 0),
		author: {
			id: row.author_profile_id,
			handle: row.handle,
			displayName: row.display_name,
		},
		tweet: {
			id: row.id,
			author_id: row.author_profile_id,
			text: row.text,
			created_at: row.created_at,
			conversation_id: row.conversation_id ?? undefined,
			referenced_tweets: [
				{ type: "replied_to", id: row.reply_to_id ?? sourceTweetId },
			],
			public_metrics: { like_count: Number(row.like_count ?? 0) },
			entities: JSON.parse(row.entities_json || "{}") as Record<
				string,
				unknown
			>,
		} satisfies XurlMentionData,
		media: JSON.parse(row.media_json || "[]") as XurlMediaItem[],
	}));
}

async function resolveConversationId(source: BookmarkReplySource) {
	if (source.conversationId) {
		return source.conversationId;
	}

	try {
		const payload = await lookupTweetsByIds([source.id]);
		const conversationId = payload.data[0]?.conversation_id ?? null;
		return conversationId;
	} catch {
		return null;
	}
}

async function previewSource(
	source: BookmarkReplySource,
): Promise<BookmarkReplyPreviewSource> {
	try {
		const payload = await listThreadViaBird({
			tweetId: source.id,
			maxPages: 1,
		});
		return {
			source,
			status: "bird",
			candidates: directReplyCandidates(
				source.id,
				payload.data,
				payload.includes?.users,
				payload.includes?.media,
			),
		};
	} catch (birdError) {
		const conversationId = await resolveConversationId(source);
		if (!conversationId) {
			const localCandidates = localReplyCandidates(source.id);
			if (localCandidates.length > 0) {
				return {
					source,
					status: "local",
					candidates: localCandidates,
					error: `bird failed and no conversation_id could be resolved: ${String(birdError)}`,
				};
			}
			return {
				source,
				status: "unavailable",
				candidates: [],
				error: `bird failed and no conversation_id could be resolved: ${String(birdError)}`,
			};
		}
		try {
			const payload = await searchRecentByConversationId(conversationId, {
				maxResults: REPLY_CANDIDATE_LIMIT,
			});
			const candidates = directReplyCandidates(
				source.id,
				payload.data,
				payload.includes?.users,
				payload.includes?.media,
			);
			if (candidates.length > 0) {
				return {
					source,
					status: "xurl",
					candidates,
				};
			}
			const localCandidates = localReplyCandidates(source.id);
			if (localCandidates.length > 0) {
				return {
					source,
					status: "local",
					candidates: localCandidates,
				};
			}
			return {
				source,
				status: "unavailable",
				candidates: [],
				error: `bird failed and xurl found no direct replies for conversation_id ${conversationId}`,
			};
		} catch (xurlError) {
			const localCandidates = localReplyCandidates(source.id);
			if (localCandidates.length > 0) {
				return {
					source,
					status: "local",
					candidates: localCandidates,
				};
			}
			return {
				source,
				status: "unavailable",
				candidates: [],
				error: `bird failed: ${String(birdError)}; xurl failed: ${String(xurlError)}`,
			};
		}
	}
}

export async function previewBookmarkReplyCandidates(
	options: {
		limit?: number;
		sourceTweetIds?: string[];
	} = {},
): Promise<BookmarkReplyPreview> {
	const limit = options.limit ?? 25;
	if (!Number.isInteger(limit) || limit < 1) {
		throw new Error("--limit must be a positive integer");
	}
	const sources = listBookmarkReplySources(limit, options.sourceTweetIds);
	const previewSources: BookmarkReplyPreviewSource[] = [];
	for (const source of sources) {
		previewSources.push(await previewSource(source));
	}
	return {
		sources: previewSources,
		summary: {
			scanned: previewSources.length,
			bird: previewSources.filter((source) => source.status === "bird").length,
			xurl: previewSources.filter((source) => source.status === "xurl").length,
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

function validateSelections(
	preview: BookmarkReplyPreview,
	selections: BookmarkReplySelectionInput[],
	allowedSourceIds: Set<string>,
) {
	if (!Array.isArray(preview.sources) || !Array.isArray(selections)) {
		throw new Error("preview sources and selections must be arrays");
	}
	for (const previewSource of preview.sources) {
		if (
			!previewSource ||
			typeof previewSource !== "object" ||
			!Array.isArray(previewSource.candidates)
		) {
			throw new Error("preview contains malformed source candidates");
		}
	}
	const candidatesBySource = new Map(
		preview.sources.map((source) => [
			source.source.id,
			new Map(source.candidates.map((candidate) => [candidate.id, candidate])),
		]),
	);
	const normalized: Array<{
		sourceTweetId: string;
		candidate: BookmarkReplyCandidate;
		selectionReason: string;
	}> = [];
	const sourceIds = new Set<string>();
	for (const selection of selections) {
		if (
			!selection ||
			typeof selection !== "object" ||
			typeof selection.sourceTweetId !== "string" ||
			!Array.isArray(selection.replies)
		) {
			throw new Error("selection has malformed source or replies");
		}
		if (!allowedSourceIds.has(selection.sourceTweetId)) {
			throw new Error(
				`source ${selection.sourceTweetId} is not a current bookmark or indexed parent`,
			);
		}
		if (sourceIds.has(selection.sourceTweetId)) {
			throw new Error(
				`source ${selection.sourceTweetId} appears more than once`,
			);
		}
		sourceIds.add(selection.sourceTweetId);
		if (selection.replies.length > SELECTED_REPLY_LIMIT) {
			throw new Error(
				`source ${selection.sourceTweetId} may select at most ${SELECTED_REPLY_LIMIT} replies`,
			);
		}
		const candidates = candidatesBySource.get(selection.sourceTweetId);
		if (!candidates) {
			throw new Error(
				`source ${selection.sourceTweetId} was not present in the preview`,
			);
		}
		const replyIds = new Set<string>();
		for (const reply of selection.replies) {
			if (
				!reply ||
				typeof reply !== "object" ||
				typeof reply.replyTweetId !== "string" ||
				typeof reply.selectionReason !== "string"
			) {
				throw new Error("selection has malformed reply");
			}
			if (replyIds.has(reply.replyTweetId)) {
				throw new Error(
					`reply ${reply.replyTweetId} appears more than once for ${selection.sourceTweetId}`,
				);
			}
			replyIds.add(reply.replyTweetId);
			const candidate = candidates.get(reply.replyTweetId);
			if (!candidate) {
				throw new Error(
					`reply ${reply.replyTweetId} was not present in the preview for ${selection.sourceTweetId}`,
				);
			}
			validateCandidateForSource(candidate, selection.sourceTweetId);
			const selectionReason = reply.selectionReason.trim();
			if (!selectionReason) {
				throw new Error(
					`reply ${reply.replyTweetId} requires a selection reason`,
				);
			}
			normalized.push({
				sourceTweetId: selection.sourceTweetId,
				candidate,
				selectionReason,
			});
		}
	}
	return normalized;
}

function validateCandidateForSource(
	candidate: BookmarkReplyCandidate,
	sourceTweetId: string,
) {
	if (!candidate || typeof candidate !== "object")
		throw new Error("reply has malformed candidate data");
	const tweet = candidate.tweet;
	if (
		!candidate.id ||
		typeof candidate.id !== "string" ||
		!candidate.text ||
		typeof candidate.text !== "string" ||
		!candidate.createdAt ||
		typeof candidate.createdAt !== "string" ||
		!candidate.author ||
		typeof candidate.author.id !== "string" ||
		typeof candidate.author.handle !== "string" ||
		typeof candidate.author.displayName !== "string" ||
		!candidate.author.id ||
		!candidate.author.handle ||
		!candidate.author.displayName ||
		!tweet ||
		tweet.id !== candidate.id ||
		!tweet.id ||
		!tweet.text ||
		!tweet.created_at ||
		!tweet.author_id
	) {
		throw new Error(
			`reply ${candidate.id || "(missing id)"} has malformed candidate data`,
		);
	}
	if (
		!tweet.referenced_tweets?.some(
			(reference) =>
				reference.type === "replied_to" && reference.id === sourceTweetId,
		)
	) {
		throw new Error(
			`reply ${candidate.id} is not a direct reply to ${sourceTweetId}`,
		);
	}
	if (
		candidate.replyToId !== sourceTweetId ||
		!Array.isArray(candidate.media) ||
		candidate.media.some(
			(media) =>
				!media ||
				typeof media !== "object" ||
				typeof media.media_key !== "string" ||
				typeof media.type !== "string",
		)
	) {
		throw new Error(`reply ${candidate.id} has malformed reply or media data`);
	}
}

function persistSelectedReply(
	db: ReturnType<typeof getNativeDb>,
	candidate: BookmarkReplyCandidate,
) {
	const profile = upsertProfileFromXUser(db, {
		id: candidate.author.id,
		username: candidate.author.handle,
		name: candidate.author.displayName,
	});
	const tweet = candidate.tweet;
	const replyToId = getReferencedTweetId(tweet, "replied_to") ?? null;
	const quotedTweetId = getReferencedTweetId(tweet, "quoted") ?? null;
	db.prepare(
		`
    insert into tweets (
      id, account_id, author_profile_id, kind, text, created_at,
      is_replied, reply_to_id, like_count, media_count, bookmarked, liked,
      entities_json, media_json, quoted_tweet_id, conversation_id
    ) values (?, ?, ?, 'reference', ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
    on conflict(id) do update set
      author_profile_id = excluded.author_profile_id,
      text = excluded.text,
      created_at = excluded.created_at,
      is_replied = max(tweets.is_replied, excluded.is_replied),
      reply_to_id = coalesce(excluded.reply_to_id, tweets.reply_to_id),
      like_count = max(tweets.like_count, excluded.like_count),
      media_count = max(tweets.media_count, excluded.media_count),
      entities_json = excluded.entities_json,
      media_json = case
        when excluded.media_json not in ('', '[]', 'null') then excluded.media_json
        else tweets.media_json
      end,
      quoted_tweet_id = coalesce(excluded.quoted_tweet_id, tweets.quoted_tweet_id),
      conversation_id = coalesce(excluded.conversation_id, tweets.conversation_id),
      kind = tweets.kind,
      bookmarked = tweets.bookmarked,
      liked = tweets.liked
    `,
	).run(
		tweet.id,
		"acct_reply_enrichment",
		profile.profile.id,
		tweet.text,
		tweet.created_at,
		replyToId ? 1 : 0,
		replyToId,
		Number(tweet.public_metrics?.like_count ?? 0),
		countTweetMedia(tweet),
		JSON.stringify(tweet.entities ?? {}),
		buildMediaJsonFromIncludes(tweet, candidate.media),
		quotedTweetId,
		tweet.conversation_id ?? null,
	);
	db.prepare("delete from tweets_fts where tweet_id = ?").run(tweet.id);
	db.prepare("insert into tweets_fts (tweet_id, text) values (?, ?)").run(
		tweet.id,
		tweet.text,
	);
}

export async function importBookmarkReplySelections(options: {
	preview: BookmarkReplyPreview;
	selections: BookmarkReplySelectionInput[];
	selector: string;
}) {
	const selector = options.selector.trim();
	if (!selector) {
		throw new Error("selector is required");
	}
	const allowedSourceIds = new Set(
		listBookmarkReplySources(Number.MAX_SAFE_INTEGER).map(
			(source) => source.id,
		),
	);
	const selected = validateSelections(
		options.preview,
		options.selections,
		allowedSourceIds,
	);
	const db = getNativeDb({ seedDemoData: false });
	db.transaction(() => {
		const selectedAt = new Date().toISOString();
		const upsertSelection = db.prepare(`
      insert into bookmark_reply_selections (
        source_tweet_id, reply_tweet_id, selection_reason, selector, selected_at
      ) values (?, ?, ?, ?, ?)
      on conflict(source_tweet_id, reply_tweet_id) do update set
        selection_reason = excluded.selection_reason,
        selector = excluded.selector,
        selected_at = excluded.selected_at
    `);
		for (const selection of selected) {
			persistSelectedReply(db, selection.candidate);
			upsertSelection.run(
				selection.sourceTweetId,
				selection.candidate.id,
				selection.selectionReason,
				selector,
				selectedAt,
			);
		}
	})();
	return {
		sources: new Set(selected.map((selection) => selection.sourceTweetId)).size,
		selected: selected.length,
	};
}

export async function enrichBookmarkReplies(options: {
	provider?: AIProvider;
	model?: string;
	limit?: number;
	sourceTweetIds?: string[];
}) {
	if (!options.provider) {
		throw new Error("--provider is required for automated reply enrichment");
	}
	if (!options.model?.trim()) {
		throw new Error("--model is required for automated reply enrichment");
	}
	const preview = await previewBookmarkReplyCandidates({
		limit: options.limit,
		sourceTweetIds: options.sourceTweetIds,
	});
	let selected = 0;
	let failed = 0;
	const errors: Array<{ sourceTweetId: string; message: string }> = [];
	for (const source of preview.sources) {
		if (source.status === "unavailable" || source.candidates.length === 0) {
			continue;
		}
		try {
			const result = await selectHighSignalBookmarkReplies(
				{
					source: source.source,
					candidates: source.candidates.map((candidate) => ({
						id: candidate.id,
						text: candidate.text,
						authorHandle: candidate.author.handle,
						likeCount: candidate.likeCount,
					})),
				},
				{ provider: options.provider, model: options.model },
			);
			const imported = await importBookmarkReplySelections({
				preview,
				selector: `${options.provider}:${result.model}`,
				selections: [
					{
						sourceTweetId: source.source.id,
						replies: result.selections,
					},
				],
			});
			selected += imported.selected;
		} catch (error) {
			failed += 1;
			errors.push({
				sourceTweetId: source.source.id,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return {
		...preview.summary,
		selected,
		failed,
		...(errors.length > 0 ? { errors } : {}),
	};
}

export { REPLY_CANDIDATE_LIMIT, SELECTED_REPLY_LIMIT };
