#!/bin/sh
# Scheduled wrapper for instagram-local.ts, run by launchd on the owner's Mac.
#   instagram-daily.sh <account> <collectionUrl>
# Needs NALANDA_MCP_URL, NALANDA_MCP_TOKEN_FILE and node on PATH.
# NALANDA_STATE_DIR holds the stop flag.
cd "$(dirname "$0")/.." || exit 1
flag="${NALANDA_STATE_DIR:?}/instagram-stopped"
echo "--- $(date '+%Y-%m-%d %H:%M')"

if [ -e "$flag" ]; then
	echo "Stopped after a login problem. Sign in to Instagram, then delete $flag"
	exit 0
fi
# Never start Chrome: a scheduled run must not pop it up over other work.
if ! pgrep -qx "Google Chrome"; then
	echo "Chrome is not running; skipped"
	exit 0
fi

output=$(node_modules/.bin/tsx scripts/instagram-local.ts "$@" 2>&1)
status=$?
echo "$output"
[ "$status" -eq 0 ] && exit 0

message="Instagram refresh failed. See the log."
# Do not keep knocking on a login or challenge page every day.
case "$output" in
*"login or a challenge"* | *"not signed in as"*)
	touch "$flag"
	message="Instagram asked you to sign in. Daily refresh is paused."
	;;
esac
osascript -e "display notification \"$message\" with title \"Nalanda\""
exit "$status"
