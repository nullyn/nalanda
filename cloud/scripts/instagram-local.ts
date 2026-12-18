// Refresh the Instagram collection from the owner's own Chrome, on this Mac.
// Never run Instagram from the cloud or with copied cookies: it gets the account locked.
//
//   NALANDA_MCP_URL=... NALANDA_MCP_TOKEN_FILE=... \
//     pnpm exec tsx scripts/instagram-local.ts <account> <collectionUrl>
//
// Needs Chrome open and signed in as <account>, with
// View > Developer > Allow JavaScript from Apple Events turned on.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import ts from "typescript";

const [account, collectionUrl] = process.argv.slice(2);
const endpoint = process.env.NALANDA_MCP_URL;
const token =
	process.env.NALANDA_MCP_TOKEN ??
	(process.env.NALANDA_MCP_TOKEN_FILE
		? readFileSync(process.env.NALANDA_MCP_TOKEN_FILE, "utf8").trim()
		: undefined);
if (!account || !collectionUrl || !endpoint || !token)
	throw new Error(
		"Usage: instagram-local.ts <account> <collectionUrl>, with NALANDA_MCP_URL and NALANDA_MCP_TOKEN_FILE set",
	);
if (!/^[A-Za-z0-9_.]+$/.test(account)) throw new Error("Invalid account name");
if (!collectionUrl.startsWith("https://www.instagram.com/"))
	throw new Error("Expected an instagram.com collection URL");
if (new URL(endpoint).protocol !== "https:")
	throw new Error("The MCP endpoint must use HTTPS");

// The same extractor the app uses, compiled so it can run inside the page.
const postDom = ts
	.transpileModule(
		readFileSync(
			new URL("../../src/lib/instagram-post-dom.ts", import.meta.url),
			"utf8",
		),
		{
			compilerOptions: {
				target: ts.ScriptTarget.ES2022,
				module: ts.ModuleKind.ESNext,
			},
		},
	)
	.outputText.replace(/^export /gm, "");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const osa = (script: string) =>
	execFileSync("osascript", ["-e", script], { encoding: "utf8" }).trim();

const client = new Client({ name: "nalanda-instagram-local", version: "1" });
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
const inTab = (body: string) => `tell application "Google Chrome"
  repeat with w in windows
    repeat with t in tabs of w
      if (id of t as text) is "${tabId}" then
        ${body}
      end if
    end repeat
  end repeat
end tell`;
// One base64 line, so AppleScript escaping cannot mangle the code.
const run = (code: string) =>
	osa(
		inTab(
			`return execute t javascript "eval(atob('${Buffer.from(code).toString("base64")}'))"`,
		),
	);

async function open(url: string) {
	// Navigate from inside the page: AppleScript "set URL" steals the foreground.
	run(`location.assign(${JSON.stringify(url)}); 1`);
	await sleep(1500);
	for (let i = 0; i < 30 && osa(inTab("return loading of t")) === "true"; i++)
		await sleep(500);
	await sleep(3000);
	const path = run("location.pathname");
	if (/\/(accounts\/login|challenge|checkpoint)/.test(path))
		throw new Error(`Instagram asked for login or a challenge at ${path}`);
}

const shortcode = (href: string) =>
	new URL(href, "https://www.instagram.com").pathname.match(
		/^\/(?:[A-Za-z0-9_.]+\/)?(p|reel)\/([A-Za-z0-9_-]+)\/?$/,
	);
const documentId = (externalId: string) =>
	JSON.stringify(["instagram", account, externalId]);
const postLinks = `[...document.querySelectorAll('a[href*="/p/"],a[href*="/reel/"]')]`;

try {
	await open(collectionUrl);
	const signedIn = run(
		`String([...document.querySelectorAll('a[href="/${account}/" i]')].some(a => !a.closest('main')))`,
	);
	if (signedIn !== "true")
		throw new Error("Chrome is not signed in as the expected account");

	// Instagram drops off-screen posts from the page, so collect while scrolling.
	const found = new Map<string, string>();
	let stable = 0;
	for (let pass = 0; pass < 60 && stable < 5; pass++) {
		const before = found.size;
		const hrefs: string[] = JSON.parse(
			run(`JSON.stringify(${postLinks}.map(a => a.getAttribute('href')))`),
		);
		for (const href of hrefs) {
			const match = shortcode(href);
			if (match)
				found.set(
					match[2],
					`https://www.instagram.com/${match[1]}/${match[2]}/`,
				);
		}
		stable = found.size === before ? stable + 1 : 0;
		run(`${postLinks}.at(-1)?.scrollIntoView({ block: 'end' }); 1`);
		await sleep(2000);
	}

	const fresh: Array<[string, string]> = [];
	for (const [externalId, url] of found) {
		const stored = await call("nalanda_read", {
			documentId: documentId(externalId),
			length: 1,
		});
		if (stored.found === false) fresh.push([externalId, url]);
	}
	// Newest saves come first, so without one stored post the list is not complete.
	if (!found.size || fresh.length === found.size)
		throw new Error(
			`Loaded ${found.size} posts, none already stored; check the collection URL and scrolling`,
		);
	console.log(`collection: ${found.size} posts, ${fresh.length} new`);

	let imported = 0;
	for (const [externalId, url] of fresh) {
		// The /p/ address shows reels in the post layout, which has the caption.
		await open(`https://www.instagram.com/p/${externalId}/`);
		const { metadata, author, extracted } = JSON.parse(
			run(`(() => {
				const metadata = document.querySelector('meta[property="og:description"]')?.getAttribute('content') ?? '';
				const author = [...document.querySelectorAll('main a[href^="/"]')].map(a => a.getAttribute('href')?.split('/').filter(Boolean)).find(p => p?.length === 1 && !['explore','accounts','reels'].includes(p[0]))?.[0] ?? '';
				${postDom}
				return JSON.stringify({ metadata, author, extracted: readStandalonePostDom({ author, origin: 'https://www.instagram.com' }) });
			})()`),
		);
		const caption: string =
			extracted.caption ||
			metadata.match(/:\s*["“]([\s\S]*)[”"]\s*$/u)?.[1] ||
			"";
		if (!caption) {
			console.log(`skipped, no caption: ${url}`);
			continue;
		}
		const now = new Date().toISOString();
		const links: string[] = extracted.links;
		const text = [
			caption,
			...extracted.comments,
			links.length ? `Author links: ${links.join("\n")}` : "",
		]
			.filter(Boolean)
			.join("\n\n");
		// One at a time: an interrupted run keeps everything already read.
		await call("nalanda_import", {
			documents: [
				{
					id: documentId(externalId),
					source: "instagram",
					account,
					externalId,
					url,
					title: text.slice(0, 180),
					author,
					text,
					publishedAt: extracted.publishedAt || null,
					publishedAtSource: extracted.publishedAt ? "time-element" : null,
					savedAt: now,
					savedAtSource: "first-seen",
					fetchedAt: now,
					metadata: {
						collection: "AI",
						caption,
						captionSource: extracted.caption
							? "visible-caption-span"
							: "metadata-caption",
						authorComments: extracted.comments,
						authorLinks: links,
						authorCommentsComplete: false,
					},
				},
			],
		});
		imported++;
		console.log(`imported ${url}`);
	}
	console.log(
		`done: ${imported} imported; check pendingImports and pendingPassages with nalanda_status`,
	);
} finally {
	try {
		osa(`tell application "Google Chrome" to close window id ${windowId}`);
	} finally {
		await client.close();
	}
}
