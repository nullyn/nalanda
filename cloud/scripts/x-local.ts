// Refresh X bookmarks on this Mac, in Chrome with no window (local-browser.ts).
// X refuses the Worker's automated browser.
//
//   NALANDA_MCP_URL=... NALANDA_MCP_TOKEN_FILE=... \
//     pnpm exec tsx scripts/x-local.ts <handle>
//
// Needs the local-browser.ts profile signed in to X as <handle>.
import { readFileSync } from "node:fs";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { parseBrowserBookmarks } from "../../src/lib/bookmarks-parser";
import type { Document } from "../src/library";
import { xDocuments } from "../src/x-documents";
import { openBrowser } from "./local-browser";

const handle = process.argv[2]?.toLowerCase();
const endpoint = process.env.NALANDA_MCP_URL;
const token =
	process.env.NALANDA_MCP_TOKEN ??
	(process.env.NALANDA_MCP_TOKEN_FILE
		? readFileSync(process.env.NALANDA_MCP_TOKEN_FILE, "utf8").trim()
		: undefined);
if (!handle || !endpoint || !token)
	throw new Error(
		"Usage: x-local.ts <handle>, with NALANDA_MCP_URL and NALANDA_MCP_TOKEN_FILE set",
	);
if (!/^[a-z0-9_]{1,15}$/.test(handle)) throw new Error("Invalid X handle");
if (new URL(endpoint).protocol !== "https:")
	throw new Error("The MCP endpoint must use HTTPS");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const client = new Client({ name: "nalanda-x-local", version: "1" });
await client.connect(
	new StreamableHTTPClientTransport(new URL(endpoint), {
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
	}),
);
async function call(name: string, args: Record<string, unknown>) {
	const response = await client.callTool({ name, arguments: args });
	const block = (response.content as Array<{ text?: string }>)[0];
	if (response.isError) throw new Error(`${name} failed: ${block?.text}`);
	return JSON.parse(block?.text ?? "null");
}

const { context, page } = await openBrowser();
const responses: Array<Promise<{ status: number; body: string }>> = [];
page.on("response", (response) => {
	if (
		!/\/BookmarkTimeline(\?|$)/.test(response.url()) ||
		response.request().method() === "OPTIONS"
	)
		return;
	const status = response.status();
	responses.push(
		response.text().then(
			(body) => ({ status, body }),
			() => ({ status, body: "" }),
		),
	);
});

function checkPage() {
	const path = new URL(page.url()).pathname;
	if (/\/(login|account\/access|i\/flow|i\/jf\/onboarding)/.test(path))
		throw new Error(`X asked for login or a challenge at ${path}`);
}

async function nextResponse(seen: number) {
	for (let attempt = 0; attempt < 20; attempt++) {
		// Scrolling the last post into view asks X for the next page.
		if (seen)
			await page.evaluate(
				"[...document.querySelectorAll('article')].at(-1)?.scrollIntoView({ block: 'end' })",
			);
		await sleep(1500);
		if (seen < responses.length) return responses[seen];
	}
	checkPage();
	throw new Error(`X sent no bookmark page ${seen + 1}; nothing was imported`);
}

try {
	await page.goto("https://x.com/home", { waitUntil: "domcontentloaded" });
	await sleep(8000);
	checkPage();
	const signedIn = await page.evaluate(
		`[...document.querySelectorAll('a[href="/${handle}" i]')].some(a => (a.getAttribute('aria-label') || a.textContent || '').trim() === 'Profile')`,
	);
	if (!signedIn)
		throw new Error("Chrome is not signed in to X as the expected account");
	// A direct load of the bookmarks page arrives with its first posts already in
	// it. Moving there from inside the app makes X request them.
	await page.evaluate(`document.querySelector('a[href="/i/history"]')?.click()`);

	// Newest bookmarks come first: read until a whole page is already stored.
	const fresh = new Map<string, Document>();
	let complete = false;
	for (let page = 0; page < 60 && !complete; page++) {
		const { status, body } = await nextResponse(page);
		if (status !== 200) throw new Error(`X answered ${status}; stopping`);
		const parsed = parseBrowserBookmarks(JSON.parse(body));
		const documents = xDocuments(parsed, `acct_${handle}`);
		let added = 0;
		for (const doc of documents) {
			const stored = await call("nalanda_read", {
				documentId: doc.id,
				length: 1,
			});
			if (stored.found !== false) continue;
			fresh.set(doc.id, doc);
			added++;
		}
		console.log(`page ${page + 1}: ${documents.length} posts, ${added} new`);
		complete = !added || !parsed.meta?.next_token;
	}
	if (!complete)
		throw new Error(
			"Reached the page limit before stored posts; nothing imported",
		);

	// Oldest first: if this stops halfway, the next run still finds the rest on top.
	const queue = [...fresh.values()].reverse();
	for (let offset = 0; offset < queue.length; offset += 5)
		await call("nalanda_import", {
			documents: queue.slice(offset, offset + 5),
		});
	console.log(
		`done: ${queue.length} imported; check pendingImports and pendingPassages with nalanda_status`,
	);
} finally {
	try {
		await context.close();
	} finally {
		await client.close();
	}
}
