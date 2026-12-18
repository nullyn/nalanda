import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

type JsonValue =
	| null
	| boolean
	| number
	| string
	| JsonValue[]
	| { [key: string]: JsonValue };

export interface ChromeDevToolsCli {
	assertReady(): Promise<void>;
	status(): Promise<JsonValue>;
	newPage(url: string): Promise<{ pageId: number }>;
	selectPage(pageId: number): Promise<JsonValue>;
	evaluateScript(functionDeclaration: string): Promise<JsonValue>;
	closePage(pageId: number): Promise<JsonValue>;
}

export interface ChromeDevToolsCliOptions {
	command?: string;
}

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ChromePage {
	id: number;
	url: string;
	selected: boolean;
}

function parsePages(result: JsonValue): ChromePage[] {
	const rawPages = isRecord(result) ? result.pages : null;
	if (!Array.isArray(rawPages)) {
		throw new Error("Chrome DevTools list_pages returned invalid pages");
	}

	return rawPages.flatMap((page) => {
		if (!isRecord(page)) return [];
		const { id, url, selected } = page;
		if (
			typeof id !== "number" ||
			!Number.isSafeInteger(id) ||
			typeof url !== "string" ||
			typeof selected !== "boolean"
		) {
			return [];
		}
		return [{ id, url, selected }];
	});
}

function booleanAt(value: JsonValue, keys: string[]) {
	if (!isRecord(value)) return false;
	return keys.some((key) => value[key] === true);
}

function daemonIsRunning(status: JsonValue) {
	return (
		booleanAt(status, ["daemonRunning", "running"]) ||
		(isRecord(status) && booleanAt(status.daemon ?? null, ["running"]))
	);
}

function commandError(command: string, cause: unknown) {
	const failure = cause as { code?: unknown } | undefined;
	if (failure?.code === "ENOENT" || failure?.code === "EACCES") {
		return new Error(`Chrome DevTools command unavailable: ${command}`);
	}
	return new Error(`Chrome DevTools command failed: ${command}`);
}

export function createChromeDevToolsCli(
	options: ChromeDevToolsCliOptions = {},
): ChromeDevToolsCli {
	const executable = options.command ?? "chrome-devtools";

	async function run(command: string, args: string[]): Promise<JsonValue> {
		let output: { stdout?: unknown };
		try {
			output = (await execFileAsync(executable, [
				command,
				...args,
				"--output-format=json",
			])) as { stdout?: unknown };
		} catch (cause) {
			throw commandError(command, cause);
		}

		if (typeof output.stdout !== "string") {
			throw new Error(
				`Chrome DevTools command returned invalid JSON: ${command}`,
			);
		}
		try {
			return JSON.parse(output.stdout) as JsonValue;
		} catch {
			throw new Error(
				`Chrome DevTools command returned invalid JSON: ${command}`,
			);
		}
	}

	async function status(): Promise<JsonValue> {
		let output: { stdout?: unknown };
		try {
			output = (await execFileAsync(executable, ["status"])) as {
				stdout?: unknown;
			};
		} catch (cause) {
			throw commandError("status", cause);
		}

		const stdout = typeof output.stdout === "string" ? output.stdout : "";
		return {
			daemonRunning: /^pid=\d+[ \t]+socket=\S+(?:[ \t]+[^\r\n]+)?[ \t]*$/m.test(
				stdout,
			),
		};
	}

	async function listPages() {
		return parsePages(await run("list_pages", []));
	}

	return {
		async assertReady() {
			const daemonStatus = await status();
			if (!daemonIsRunning(daemonStatus)) {
				throw new Error("Chrome DevTools daemon is not running");
			}
		},
		status,
		async newPage(url) {
			const beforeIds = new Set((await listPages()).map((page) => page.id));
			const pages = parsePages(await run("new_page", [url]));
			const candidates = pages.filter(
				(page) => !beforeIds.has(page.id) && page.url === url && page.selected,
			);
			if (candidates.length !== 1) {
				// Without an unambiguous ID, closing a page would risk a user-owned tab.
				throw new Error(
					"Chrome DevTools could not safely identify the new page; refusing unsafe cleanup",
				);
			}
			return { pageId: candidates[0].id };
		},
		selectPage: (pageId) => run("select_page", [String(pageId)]),
		evaluateScript: (functionDeclaration) =>
			run("evaluate_script", [functionDeclaration]),
		closePage: (pageId) => run("close_page", [String(pageId)]),
	};
}
