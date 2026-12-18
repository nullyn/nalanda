#!/bin/sh
# Daily copy of the Nalanda Cloudflare database to the owner's Mac, run by launchd.
# The full-text index and the vectors are left out; both rebuild from the text.
# Needs NALANDA_WRANGLER_CONFIG (absolute path to a Wrangler config that binds
# the D1 database) and node on PATH. Copies go to NALANDA_BACKUP_DIR, or
# ~/Backups/nalanda when it is unset.
set -eu
umask 077
cd "$(dirname "$0")/.."
: "${NALANDA_WRANGLER_CONFIG:?}"
out="${NALANDA_BACKUP_DIR:-$HOME/Backups/nalanda}"
echo "--- $(date '+%Y-%m-%d %H:%M')"
trap '[ $? -eq 0 ] || osascript -e "display notification \"Database backup failed. See the log.\" with title \"Nalanda\""' EXIT

# An export blocks the database, so let a running refresh finish first.
while pgrep -f local-daily.sh >/dev/null; do sleep 30; done

mkdir -p "$out"
work=$(mktemp -d "$out/.work.XXXXXX")
node_modules/.bin/wrangler d1 export nalanda --remote --config "$NALANDA_WRANGLER_CONFIG" \
	--output "$work/dump.sql" \
	--table documents --table passages --table import_staging --table jobs \
	--table browser_budget --table vector_tombstones --table d1_migrations >"$work/export.log" 2>&1 ||
	{ grep -v "https://" "$work/export.log"; exit 1; }
sqlite3 -bail "$work/copy.sqlite" <"$work/dump.sql"
documents=$(sqlite3 "$work/copy.sqlite" "select count(*) from documents")
[ "$documents" -gt 0 ] || { echo "The export holds no documents"; exit 1; }
gzip -c "$work/dump.sql" >"$out/nalanda-$(date +%F).sql.gz"
mv "$work/copy.sqlite" "$out/latest.sqlite"
rm -r "$work"
# Keep the newest 30 dated copies.
ls -1 "$out"/nalanda-*.sql.gz | sort -r | tail -n +31 | while read -r old; do rm "$old"; done
echo "saved $documents documents"
