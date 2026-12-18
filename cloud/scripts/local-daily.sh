#!/bin/sh
# Daily X and Instagram refresh, run by launchd on the owner's Mac.
#   local-daily.sh <xHandle> <instagramAccount> <collectionUrl>
# Needs NALANDA_MCP_URL, NALANDA_MCP_TOKEN_FILE and node on PATH.
# NALANDA_STATE_DIR holds the stop flags.
cd "$(dirname "$0")/.." || exit 1
: "${NALANDA_STATE_DIR:?}"
echo "--- $(date '+%Y-%m-%d %H:%M')"

refresh() {
	site=$1 name=$2
	shift 2
	flag="$NALANDA_STATE_DIR/$name-stopped"
	if [ -e "$flag" ]; then
		echo "$site stopped after a login problem. Sign in again, then delete $flag"
		return 0
	fi
	output=$(node_modules/.bin/tsx "scripts/$name-local.ts" "$@" 2>&1)
	status=$?
	echo "$output"
	[ "$status" -eq 0 ] && return 0

	message="$site refresh failed. See the log."
	# Do not keep knocking on a login or challenge page every day.
	case "$output" in
	*"login or a challenge"* | *"not signed in"*)
		touch "$flag"
		message="$site asked you to sign in. Its daily refresh is paused."
		;;
	esac
	osascript -e "display notification \"$message\" with title \"Nalanda\""
	return "$status"
}

# One after the other: they share a browser profile.
failed=0
refresh X x "$1" || failed=1
refresh Instagram instagram "$2" "$3" || failed=1
exit "$failed"
