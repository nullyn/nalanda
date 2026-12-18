// Refresh X bookmarks from the owner's own Chrome, on this Mac.
// X refuses the Worker's automated browser.
//
//   NALANDA_MCP_URL=... NALANDA_MCP_TOKEN_FILE=... \
//     pnpm exec tsx scripts/x-local.ts <handle>
//
// Needs Chrome open and signed in to X as <handle>, with
// View > Developer > Allow JavaScript from Apple Events turned on.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { parseBrowserBookmarks } from "../../src/lib/bookmarks-parser";
import type { Document } from "../src/library";
import { xDocuments } from "../src/x-documents";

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
const osa = (script: string) =>
	execFileSync("osascript", ["-e", script], {
		encoding: "utf8",
		maxBuffer: 50 * 1024 * 1024,
	}).trim();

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

// A separate window behind the owner's own, so their work is not interrupted.
const windowId = osa(`tell application "Google Chrome"
  set previous to id of front window
  set added to make new window
  set index of window id previous to 1
  return id of added as text
end tell`);
const tabId = osa(
	`tell application "Google Chrome" to return id of active tab of window id ${windowId} as text`,
);
// X's content policy blocks eval, so the code goes over as a string literal.
const run = (code: string) =>
	osa(`tell application "Google Chrome"
  repeat with w in windows
    repeat with t in tabs of w
      if (id of t as text) is "${tabId}" then return execute t javascript ${JSON.stringify(code)}
    end repeat
  end repeat
end tell`);

// Runs inside the page. AppleScript JavaScript cannot see the page's own fetch,
// so this is added as a script tag and hands responses back through the DOM.
const pageHook = `(() => {
	const original = window.fetch;
	window.fetch = async function (...args) {
		const response = await original.apply(this, args);
		if (/\\/BookmarkTimeline(\\?|$)/.test(String(args[0]?.url ?? args[0]))) {
			const status = response.status;
			response.clone().text().then((body) => {
				const box = document.createElement('template');
				box.className = 'nalanda-page';
				box.textContent = JSON.stringify({ status, body });
				document.documentElement.append(box);
			});
		}
		return response;
	};
	document.querySelector('a[href="/i/history"]')?.click();
})()`;

function checkPage() {
	const path = run("location.pathname");
	if (/\/(login|account\/access|i\/flow|i\/jf\/onboarding)/.test(path))
		throw new Error(`X asked for login or a challenge at ${path}`);
}

async function nextResponse(seen: number) {
	for (let attempt = 0; attempt < 20; attempt++) {
		// Scrolling the last post into view asks X for the next page.
		if (seen)
			run(
				`[...document.querySelectorAll('article')].at(-1)?.scrollIntoView({ block: 'end' }); 1`,
			);
		await sleep(1500);
		const next = run(
			`document.querySelectorAll('template.nalanda-page')[${seen}]?.textContent ?? ''`,
		);
		if (next) return JSON.parse(next) as { status: number; body: string };
	}
	checkPage();
	throw new Error(`X sent no bookmark page ${seen + 1}; nothing was imported`);
}

try {
	run(`location.assign("https://x.com/home"); 1`);
	await sleep(8000);
	checkPage();
	const signedIn = run(
		`String([...document.querySelectorAll('a[href="/${handle}" i]')].some(a => (a.getAttribute('aria-label') || a.textContent || '').trim() === 'Profile'))`,
	);
	if (signedIn !== "true")
		throw new Error("Chrome is not signed in to X as the expected account");
	run(`(() => {
		const script = document.createElement('script');
		script.nonce = document.querySelector('script[nonce]')?.nonce ?? '';
		script.textContent = ${JSON.stringify(pageHook)};
		document.documentElement.append(script);
		script.remove();
	})()`);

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
		osa(`tell application "Google Chrome" to close window id ${windowId}`);
	} finally {
		await client.close();
	}
}
