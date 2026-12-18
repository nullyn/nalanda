import type { XurlMentionsResponse } from "../../src/lib/types";
import type { Document } from "./library";

// One mapping for the Worker and the local Chrome script, so both store posts alike.
export function xDocuments(
	parsed: XurlMentionsResponse,
	account: string,
): Document[] {
	const users = new Map(parsed.includes?.users?.map((u) => [u.id, u]));
	const context = new Map(parsed.includes?.tweets?.map((t) => [t.id, t]));
	const now = new Date().toISOString();
	return parsed.data.map((t) => {
		const user = users.get(t.author_id);
		const quote = context.get(
			t.referenced_tweets?.find((r) => r.type === "quoted")?.id ?? "",
		)?.text;
		const urls =
			(
				t.entities as {
					urls?: Array<{
						expanded_url?: string;
						title?: string;
						description?: string;
					}>;
				}
			)?.urls ?? [];
		const text = [
			t.text,
			quote ? `Quoted post: ${quote}` : "",
			...urls.map((u) =>
				[u.title, u.description, u.expanded_url].filter(Boolean).join("\n"),
			),
		]
			.filter(Boolean)
			.join("\n\n");
		return {
			id: JSON.stringify(["x", account, t.id]),
			source: "x",
			account,
			externalId: t.id,
			url: `https://x.com/${user?.username ?? "i/web"}/status/${t.id}`,
			title: t.text.slice(0, 180),
			author: user?.name ?? "",
			text,
			publishedAt: t.created_at,
			publishedAtSource: "tweet.created_at",
			savedAt: null,
			savedAtSource: null,
			fetchedAt: now,
		};
	});
}
