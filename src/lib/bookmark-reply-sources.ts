import { openReadOnlyNativeDb } from "./db";
import type { XurlMentionData } from "./types";

/** Read-only bookmark and indexed-parent source universe shared by preview modes. */
export interface BookmarkReplySource {
	id: string;
	text: string;
	conversationId: string | null;
	authorHandle: string | null;
}

function retweetedTweetId(rawJson: string) {
	try {
		const tweet = JSON.parse(rawJson) as XurlMentionData;
		return (
			tweet.referenced_tweets?.find(
				(reference) => reference.type === "retweeted",
			)?.id ?? null
		);
	} catch {
		return null;
	}
}

export function listBookmarkReplySources(
	limit: number,
	sourceTweetIds?: string[],
): BookmarkReplySource[] {
	const db = openReadOnlyNativeDb();
	try {
		const bookmarks = db
			.prepare(
				`select bookmark.id, bookmark.quoted_tweet_id, collection.raw_json from tweet_collections collection join tweets bookmark on bookmark.id = collection.tweet_id where collection.kind = 'bookmarks' order by bookmark.created_at desc, bookmark.id asc`,
			)
			.all() as Array<{
			id: string;
			quoted_tweet_id: string | null;
			raw_json: string;
		}>;
		const sources = new Map<string, BookmarkReplySource>();
		const add = (id: string) => {
			if (sources.has(id)) return;
			const row = db
				.prepare(
					"select tweets.id, tweets.text, tweets.conversation_id, profiles.handle from tweets left join profiles on profiles.id = tweets.author_profile_id where tweets.id = ?",
				)
				.get(id) as
				| {
						id: string;
						text: string;
						conversation_id: string | null;
						handle: string | null;
				  }
				| undefined;
			if (row)
				sources.set(row.id, {
					id: row.id,
					text: row.text,
					conversationId: row.conversation_id,
					authorHandle: row.handle,
				});
		};
		for (const bookmark of bookmarks) {
			add(bookmark.id);
			const parent =
				bookmark.quoted_tweet_id ?? retweetedTweetId(bookmark.raw_json);
			if (parent) add(parent);
		}
		const requested = sourceTweetIds?.map((id) => id.trim()).filter(Boolean);
		const selected = requested?.length
			? requested.map((id) => sources.get(id)).filter(Boolean)
			: [...sources.values()];
		return selected.slice(0, limit) as BookmarkReplySource[];
	} finally {
		db.close();
	}
}
