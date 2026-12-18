# Browser reply collector

## Goal

Provide a local, no-credit fallback for collecting direct replies to bookmarked
posts when Bird is rate-limited and X API credits are unavailable.

## Scope

- Add a preview-only CLI command:
  `birdclaw jobs preview-browser-bookmark-replies --source <ids> --limit 5`.
- Attach only to an already-open, user-approved, signed-in local Chrome tab on
  `x.com`.
- Visit each supplied source status page, collect visible replies, retain only
  direct replies to that source, deduplicate deterministically, and cap the
  preview at 25 candidates per source.
- Return the existing `BookmarkReplyPreview` JSON contract with a new
  `browser` status.
- Reuse the existing `import-bookmark-replies` command unchanged for all DB
  writes and selection validation.

## Out of scope

- No X API, XURL, Bird, OpenRouter, Qwen, cookie extraction, or cloud browser.
- No automatic selection or import.
- No scrolling/pagination beyond the replies initially visible in the browser.
- No frontend changes.

## Safety and failure behavior

- Require an existing signed-in X Chrome tab; do not create a browser session
  or attempt login.
- If Chrome access, X login, or the expected source page is unavailable,
  return an `unavailable` preview entry with the reason and no candidates.
- The command performs no DB writes.
- Process no more than five sources by default and no more than 25 replies per
  source.

## Data flow

1. The CLI validates the requested source ids and limit.
2. The local browser adapter claims the approved X tab and navigates to each
   source status URL.
3. It reads visible reply articles, derives reply ids and authors from visible
   links/text, and keeps only direct replies to the requested source.
4. The adapter returns normal candidate objects and the preview command emits
   JSON.
5. Codex/manual review creates selections, then the existing import command
   validates candidate ids and persists selected replies.

## Tests

- Preview does not write tweets or selections.
- Only direct replies are emitted; roots, nested replies, duplicates, and the
  source post are excluded.
- Candidate and source limits are enforced.
- Missing/unauthenticated Chrome produces structured unavailable entries.
- The existing import validation accepts browser-preview candidates without
  weakening its id and five-reply caps.
