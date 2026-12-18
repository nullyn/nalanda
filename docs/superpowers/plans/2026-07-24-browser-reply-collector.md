# Browser reply collector implementation plan

> **For Codex:** Use subagent-driven development to implement this plan task by
> task. The repository is already dirty; do not reset, revert, or commit unrelated
> work.

**Goal:** Add a preview-only `birdclaw` job that uses an already-authorized local
Chrome DevTools CLI session to collect only the replies initially visible in the
X status-page UI for explicitly requested bookmark/parent sources. It must return
the existing manual-import preview schema, make no database writes, and never
fall back to Bird, xurl, X APIs, or an AI provider.

**Architecture:** A small browser adapter wraps the external
`chrome-devtools` command in its JSON-output mode. The new CLI job validates the
requested source IDs against the existing bookmark/parent source list, then asks
the adapter to open each status page in the already-connected browser, snapshot
only its initial rendered state, and extract the source plus visible candidate
articles. A pure transformer maps conservatively proven direct replies into the
existing `BookmarkReplyCandidate` shape. The existing import job remains the
only writer.

**Prerequisite and operator setup:** The operator installs Chrome DevTools CLI,
enables remote debugging in their running Chrome (`chrome://inspect/#remote-debugging`),
allows Chrome's permission prompt, and starts the CLI daemon attached to that
browser with auto-connect. The Birdclaw job itself must *not* start a Chrome
instance or a daemon: this guarantees it cannot silently create an unsigned-in
or isolated browser. It fails clearly if `chrome-devtools status` does not prove
that the pre-authorized daemon is running.

**Chrome DevTools CLI contract used:**

```sh
# one-time/operator-controlled, outside Birdclaw
npm install --global chrome-devtools-mcp@latest
chrome-devtools start --autoConnect --no-usage-statistics

# called by Birdclaw with --output-format=json
chrome-devtools status
chrome-devtools new_page <x-status-url>
chrome-devtools evaluate_script <extraction-script>
chrome-devtools close_page <page-id>
```

The CLI wraps a persistent DevTools-MCP daemon and accepts raw JSON output for
programmatic use. Auto-connect requires Chrome 144+, remote debugging, and an
interactive Chrome permission grant. The implementation does not read cookies,
local storage, network requests, hidden page state, or any account data beyond
the rendered X status page.

## Task 1: Add a narrow, testable Chrome DevTools CLI adapter

**Files:**

- Create: `src/lib/chrome-devtools-cli.ts`
- Create: `src/lib/chrome-devtools-cli.test.ts`

**Implementation:**

1. Define a small `ChromeDevToolsCli` interface and a factory whose only external
   dependency is the executable name (default `chrome-devtools`). Keep command
   execution in this module so the collector can be unit-tested without Chrome.
2. Run each tool with `--output-format=json`; validate process success and parse
   JSON defensively. Surface command name and stderr in errors, but never include
   browser credentials or page HTML in errors.
3. Implement only the operations required by this feature: verify daemon status,
   open a new page, evaluate the provided DOM-only extraction script, and close
   the new page in a `finally` path. Do not expose generic network, storage, or
   cookie tooling.
4. Make `assertReady()` reject if the CLI executable is absent, the daemon is not
   running, or its attached browser is unavailable. It must not invoke the
   DevTools `start` command.

**Tests:**

- A successful JSON command is parsed and returned.
- Missing executable, non-zero command, malformed JSON, and non-ready status
  have descriptive failures.
- The adapter never invokes `start`, `navigate_page`, network, storage, or cookie
  tools.

## Task 2: Build the conservative visible-reply extractor and preview service

**Files:**

- Create: `src/lib/browser-bookmark-reply-preview.ts`
- Create: `src/lib/browser-bookmark-reply-preview.test.ts`
- Modify: `src/lib/bookmark-reply-enrichment.ts`

**Implementation:**

1. Export the existing source-listing functionality through a narrow helper so
   the browser service can validate requested IDs using the same bookmark and
   indexed-parent universe as `preview-bookmark-replies`. Extend the source data
   with its persisted author handle solely to construct
   `https://x.com/<handle>/status/<tweet-id>`; sources without a usable handle
   report `unavailable` without a browser call.
2. Define a serializable DOM extraction payload and a pure transformer. The
   in-page script may inspect only rendered `article`, canonical status links,
   tweet text, visible author identity, rendered timestamp, and visible metrics.
   It must not scroll, click reply-expansion controls, wait for pagination,
   access cookies/storage, or inspect GraphQL/network traffic.
3. Mark a candidate as direct only when the rendered initial conversation view
   provides positive first-level reply evidence for this exact source. If the DOM
   cannot prove that relationship, omit the article rather than guess. Exclude
   the source article, self-thread/root articles, nested replies, duplicates, and
   entries lacking an ID, author, text, or timestamp.
4. Sort by `createdAt`, then ID, and cap candidates at the existing 25 limit.
   Construct the minimal `XurlMentionData` needed by the unchanged importer:
   `referenced_tweets: [{ type: "replied_to", id: source.id }]`, no media, and
   rendered-like count where available (otherwise zero).
5. For each requested source, create a *new* X status-page tab, extract only its
   initial state, then close that specific tab even when extraction fails. Never
   navigate or close the user's pre-existing tabs. Verify readiness once before
   processing; do not call Bird, xurl, `lookupTweetsByIds`, or selection/model
   code.
6. Return the existing `BookmarkReplyPreview` envelope with each source status
   set to `browser` or `unavailable`; extend its status union and summary with a
   `browser` count. Preserve the existing preview command's Bird/xurl/local
   behavior unchanged.

**Tests:**

- Given an extracted source plus direct, nested, duplicate, malformed, and 26th
  candidates, only the deterministic first 25 proven direct replies remain.
- The transformer produces candidates importable by the current selection writer.
- It reports missing source handle, inaccessible/not-signed-in page, and no
  provable visible replies as `unavailable` with no candidates.
- Browser preview invokes no Bird/xurl/AI modules, no database write methods, and
  closes its newly opened tab after both success and failure.
- Existing `bookmark-reply-enrichment` tests keep their old transport/status
  assertions, updated only for the additive `browser` status/summary field.

## Task 3: Expose the explicit preview-only CLI surface

**Files:**

- Modify: `src/cli.ts`
- Modify: `src/cli.test.ts`
- Modify: `docs/jobs.md`

**Implementation:**

1. Add `birdclaw jobs preview-browser-bookmark-replies` with required
   `--source <ids>` and optional `--browser-command <path>` (default
   `chrome-devtools`). Keep batch size bounded by the existing source selection
   rules; do not add a full-corpus default.
2. Reject an empty `--source`, unknown source IDs, invalid source list, or a
   non-positive limit before browser work begins. Print only structured JSON,
   matching the ordinary preview shape, so it can be passed to the existing
   `import-bookmark-replies --preview ...` workflow.
3. Document the operator-controlled setup, the no-write/no-fallback guarantee,
   the `--source` requirement, initial-visible-only limitation, and the two-step
   manual selection/import workflow. Do not mention or invoke Qwen/OpenRouter in
   this command.

**Tests:**

- CLI passes parsed source IDs and browser command to the browser preview service
  and prints JSON.
- Missing `--source` and invalid input fail before the service call.
- The command does not call import, automated enrichment, Bird, xurl, or metadata
  generation.

## Task 4: Verify the integrated safety boundary and handoff

**Files:**

- Modify only files above if a verification failure requires it.

**Verification:**

1. Run focused unit tests for the new adapter/service, the existing enrichment
   module, and CLI.
2. Run `pnpm run typecheck`, `pnpm run check`, and `pnpm test`.
3. With no daemon running, run the new command for one known source and verify it
   exits unavailable/error without modifying the SQLite DB (compare `tweets` and
   `bookmark_reply_selections` counts before/after).
4. After the operator explicitly starts an already-authorized DevTools daemon,
   run exactly one source and inspect JSON only. Confirm a second count comparison
   proves the preview still made no DB writes. Do not import anything in this
   verification step.
5. Report the exact command and result. Only after the user reviews a preview
   payload may a separate manual-selection/import action be proposed.

## Expected user workflow after implementation

```sh
# operator-controlled Chrome setup (requires the local signed-in profile)
chrome-devtools start --autoConnect --no-usage-statistics

# bounded, read-only browser preview
birdclaw jobs preview-browser-bookmark-replies \
  --source 1234567890123456789 \
  > /tmp/bookmark-replies-browser-preview.json

# after Codex/human has selected at most five replies per source
birdclaw jobs import-bookmark-replies \
  --preview /tmp/bookmark-replies-browser-preview.json \
  --selections /tmp/bookmark-replies-browser-selections.json \
  --selector codex:manual-browser
```

