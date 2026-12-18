import type { BookmarkReplySource } from "./bookmark-reply-sources";
import type { XurlMediaItem, XurlMentionData } from "./types";

export interface BookmarkReplyCandidate {
	id: string;
	text: string;
	createdAt: string;
	conversationId: string | null;
	replyToId: string;
	likeCount: number;
	author: { id: string; handle: string; displayName: string };
	tweet: XurlMentionData;
	media: XurlMediaItem[];
}
export interface BookmarkReplyPreviewSource {
	source: BookmarkReplySource;
	status: "bird" | "xurl" | "local" | "browser" | "unavailable";
	candidates: BookmarkReplyCandidate[];
	error?: string;
}
export interface BookmarkReplyPreview {
	sources: BookmarkReplyPreviewSource[];
	summary: {
		scanned: number;
		bird: number;
		xurl: number;
		browser: number;
		unavailable: number;
		candidates: number;
	};
}
