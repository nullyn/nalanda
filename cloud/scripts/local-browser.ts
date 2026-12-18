// The installed Chrome with no window, on a profile of its own, for the local
// refreshes. Sign in to that profile once, in a normal window, then quit it:
//
//   open -na "Google Chrome" --args \
//     --user-data-dir="$HOME/.local/share/nalanda/browser" \
//     --no-first-run --no-default-browser-check https://x.com/login
//
// NALANDA_BROWSER_DIR moves the profile.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export async function openBrowser() {
	const profile =
		process.env.NALANDA_BROWSER_DIR ??
		join(homedir(), ".local/share/nalanda/browser");
	mkdirSync(profile, { recursive: true, mode: 0o700 });
	// Headless Chrome calls itself "HeadlessChrome", which X refuses.
	const major = execFileSync(chrome, ["--version"], { encoding: "utf8" }).match(
		/(\d+)\./,
	)?.[1];
	const context = await chromium.launchPersistentContext(profile, {
		channel: "chrome",
		headless: true,
		viewport: { width: 1440, height: 900 },
		args: [
			`--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
			"--disable-blink-features=AutomationControlled",
		],
		// Without the mock keychain it can read the cookies the sign-in saved.
		ignoreDefaultArgs: ["--enable-automation", "--use-mock-keychain"],
	});
	const page = context.pages()[0] ?? (await context.newPage());
	return { context, page };
}
