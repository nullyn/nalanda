---
title: Jobs
description: "Scheduler-friendly bookmark sync with launchd integration, audit logs, and lock files."
---

# Jobs

`birdclaw jobs` is the scheduler-friendly subset of sync: short defaults, JSONL audit logs, lock files to prevent overlap, and launchd installers for macOS.

## `jobs sync-account`

```bash
birdclaw --json jobs sync-account --account acct_openclaw --limit 100 --max-pages 3 --refresh --allow-bird-account
```

What it does:

- refreshes home timeline, mentions, mention threads, likes, bookmarks, and DMs for one account
- uses `bird` for home and mentions; DMs can use `auto`/`xurl` for accepted-message imports, while message-request state still needs `bird`
- appends one JSONL audit entry per run to `~/.birdclaw/audit/account-sync.jsonl`
- records each step independently so one rate-limited surface does not hide the others
- runs backup auto-sync after the scheduled refresh when enabled

Install the LaunchAgent:

```bash
birdclaw --json jobs install-account-launchd --account acct_openclaw --program /opt/homebrew/bin/birdclaw --env-path ~/.config/bird/openclaw.env --allow-bird-account
```

The default interval is 1,800 seconds (30 minutes). Use `--steps timeline,mentions,dms` for a narrower job, or `--env-path ~/.config/bird/openclaw.env` when launchd needs account cookies. Pass `--allow-bird-account` only when the sourced cookies match `--account`; without it, Bird-backed timeline, mentions, and `--mode bird` DM steps refuse non-default account writes.

## `jobs sync-bookmarks`

```bash
birdclaw --json jobs sync-bookmarks --mode auto --limit 100 --max-pages 5 --refresh
```

What it does:

- runs a live bookmark refresh with scheduler-friendly defaults
- appends one JSONL audit entry per run
- exits non-zero when the sync failed, so a scheduler can detect and retry
- uses `~/.birdclaw/locks/bookmarks-sync.lock` to skip overlapping runs (records `already-running` instead of crashing)

Audit entries include:

- host
- start / end timestamps and duration
- before / after bookmark counts
- transport source (`xurl` / `bird`)
- fetched count
- backup-sync result (when `backup.autoSync` is enabled)
- error message on failure

The default audit log path:

```text
~/.birdclaw/audit/bookmarks-sync.jsonl
```

Inspect recent runs:

```bash
tail -n 5 ~/.birdclaw/audit/bookmarks-sync.jsonl | jq .
```

After a successful refresh, the job runs the normal backup auto-sync path. If `~/.birdclaw/config.json` has `backup.autoSync` enabled, the changed local data is merged into the configured Git backup repo, committed, and pushed. The audit entry records that backup result so scheduled runs are inspectable later.

## `jobs install-bookmarks-launchd`

macOS only. Writes a LaunchAgent plist that runs `jobs sync-bookmarks` every 3 hours.

```bash
birdclaw --json jobs install-bookmarks-launchd --program /opt/homebrew/bin/birdclaw
```

What it writes:

- `~/Library/LaunchAgents/com.steipete.birdclaw.bookmarks-sync.plist`
- runs at load, then every 10,800 seconds (3 hours)
- writes audit log to `~/.birdclaw/audit/bookmarks-sync.jsonl`
- writes stdout/stderr to `~/.birdclaw/logs/bookmarks-sync.*.log`
- uses `launchctl load -w` unless `--no-load` is passed

Flags:

- `--program <path>` — absolute path to the `birdclaw` executable on this machine (Homebrew, npm global, or source build)
- `--env-path <path>` — source an export-only shell env file inside the scheduled process
- `--no-load` — write the plist but do not load it; useful when you want to inspect first
- `--all` — pass `--all` to the underlying sync, fetching every retrievable page each run (default caps at 5 pages)

### Env files for launchd

When `bird` is the active transport for bookmarks, it usually needs `AUTH_TOKEN` and `CT0` cookies that come from a logged-in browser session. launchd does not see your interactive shell environment, so the scheduled process will fail unless you provide them.

The recommended pattern:

```bash
mkdir -p ~/.config/bird
chmod 700 ~/.config/bird
cat > ~/.config/bird/env.sh <<'SH'
export AUTH_TOKEN="..."
export CT0="..."
SH
chmod 600 ~/.config/bird/env.sh

birdclaw --json jobs install-bookmarks-launchd \
  --program /opt/homebrew/bin/birdclaw \
  --env-path ~/.config/bird/env.sh
```

The plist sources that file inside the scheduled process. The cookies stay on your machine, in your home directory, with mode `0600`. They are never written into the plist itself.

## `jobs preview-browser-bookmark-replies`

This is a deliberate, preview-only path for inspecting the replies initially visible on a bookmark or indexed-parent status page through an already signed-in local Chrome session. It requires an explicit, bounded source list; it never selects the whole corpus by default.

Before using it, an operator must set up the local browser connection:

- Chrome 144 or newer is installed and already signed in to X.
- In Chrome, enable remote debugging at [chrome://inspect/#remote-debugging](chrome://inspect/#remote-debugging) and grant Chrome the requested permission.
- Start the local connector yourself:

```bash
chrome-devtools start --autoConnect --no-usage-statistics
```

Then preview one or more known bookmark or indexed-parent IDs:

```bash
birdclaw jobs preview-browser-bookmark-replies \
  --source 1234567890123456789,9876543210987654321 \
  --limit 2
```

`--source <ids>` is required and must be a non-empty comma-separated list. `--limit <n>` defaults to `5` and cannot exceed `5`. Use `--browser-command /path/to/chrome-devtools` only when the connector is not on `PATH`.

The command attaches only to the already signed-in local Chrome session. It creates and closes only the tabs it owns. It is preview-only: it makes no database writes, has no API or provider fallback, does not scroll, and considers only the initially visible DOM. Results are JSON in the same preview shape accepted by the import workflow.

Review the JSON manually, write a separate selections JSON file, then import those choices in a separate step:

```bash
birdclaw jobs import-bookmark-replies \
  --preview /path/to/browser-preview.json \
  --selections /path/to/selections.json
```

## Useful checks

After install:

```bash
launchctl print gui/$(id -u)/com.steipete.birdclaw.bookmarks-sync
launchctl kickstart -k gui/$(id -u)/com.steipete.birdclaw.bookmarks-sync
tail -n 1 ~/.birdclaw/audit/bookmarks-sync.jsonl | jq .
```

`kickstart -k` re-runs the job immediately, which is the fastest way to confirm cookies and config work end-to-end.

## Uninstall

```bash
launchctl bootout gui/$(id -u)/com.steipete.birdclaw.bookmarks-sync
rm ~/Library/LaunchAgents/com.steipete.birdclaw.bookmarks-sync.plist
```

The audit log and lock file are kept by design — remove them by hand if you really want them gone.

## Linux scheduling

Linux is not yet a first-class target for `jobs install-*`. For now, run `jobs sync-bookmarks` from `cron` or a `systemd` user timer. The audit/lock semantics are platform-agnostic.

Example crontab:

```text
0 */3 * * * /usr/local/bin/birdclaw --json jobs sync-bookmarks --mode auto --max-pages 5 --refresh >> ~/.birdclaw/logs/cron.log 2>&1
```

## See also

- [Sync](sync.md) — manual sync flow with the same flags
- [Backup](backup.md) — the backup auto-sync path that runs after each scheduled bookmark refresh
- [Configuration](configuration.md) — `backup.autoSync` and `BIRDCLAW_BACKUP_AUTO_SYNC`
