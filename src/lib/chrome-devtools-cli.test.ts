// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

const execFileAsyncMock = vi.hoisted(() => vi.fn());
const execFileMock = vi.hoisted(() => vi.fn());

Object.defineProperty(
	execFileMock,
	Symbol.for("nodejs.util.promisify.custom"),
	{
		value: execFileAsyncMock,
	},
);

vi.mock("node:child_process", () => ({ execFile: execFileMock }));

describe("Chrome DevTools CLI adapter", () => {
	afterEach(() => {
		execFileAsyncMock.mockReset();
	});

	it("discovers the new selected page from the full v1.6.0 pages payload", async () => {
		execFileAsyncMock.mockResolvedValueOnce({
			stdout:
				'{"pages":[{"id":1,"url":"https://x.com/home","selected":true},{"id":4,"url":"https://x.com/existing","selected":false}]}',
			stderr: "",
		});
		execFileAsyncMock.mockResolvedValueOnce({
			stdout:
				'{"pages":[{"id":1,"url":"https://x.com/home","selected":false},{"id":4,"url":"https://x.com/existing","selected":false},{"id":5,"url":"https://x.com/example/status/1","selected":true}]}',
			stderr: "",
		});
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		await expect(
			createChromeDevToolsCli({ command: "/tmp/chrome-devtools" }).newPage(
				"https://x.com/example/status/1",
			),
		).resolves.toEqual({ pageId: 5 });
		expect(execFileAsyncMock).toHaveBeenNthCalledWith(
			1,
			"/tmp/chrome-devtools",
			["list_pages", "--output-format=json"],
		);
		expect(execFileAsyncMock).toHaveBeenNthCalledWith(
			2,
			"/tmp/chrome-devtools",
			["new_page", "https://x.com/example/status/1", "--output-format=json"],
		);
	});

	it("selects an exact numeric page before evaluating a function", async () => {
		execFileAsyncMock.mockResolvedValueOnce({ stdout: "{}", stderr: "" });
		execFileAsyncMock.mockResolvedValueOnce({ stdout: "{}", stderr: "" });
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		const client = createChromeDevToolsCli();
		await client.selectPage(1);
		await client.evaluateScript("() => document.title");

		expect(execFileAsyncMock).toHaveBeenNthCalledWith(1, "chrome-devtools", [
			"select_page",
			"1",
			"--output-format=json",
		]);
		expect(execFileAsyncMock).toHaveBeenNthCalledWith(2, "chrome-devtools", [
			"evaluate_script",
			"() => document.title",
			"--output-format=json",
		]);
	});

	it("discovers a new selected ID even when the URL already existed", async () => {
		execFileAsyncMock.mockResolvedValueOnce({
			stdout:
				'{"pages":[{"id":2,"url":"https://x.com/a/status/1","selected":true}]}',
			stderr: "",
		});
		execFileAsyncMock.mockResolvedValueOnce({
			stdout:
				'{"pages":[{"id":2,"url":"https://x.com/a/status/1","selected":false},{"id":9,"url":"https://x.com/a/status/1","selected":true}]}',
			stderr: "",
		});
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		const client = createChromeDevToolsCli();
		await expect(client.newPage("https://x.com/a/status/1")).resolves.toEqual({
			pageId: 9,
		});
	});

	it("rejects an ambiguous or missing new page without guessing an ID", async () => {
		execFileAsyncMock.mockResolvedValueOnce({
			stdout: '{"pages":[{"id":1,"url":"https://x.com/home","selected":true}]}',
			stderr: "",
		});
		execFileAsyncMock.mockResolvedValueOnce({
			stdout:
				'{"pages":[{"id":1,"url":"https://x.com/home","selected":false},{"id":2,"url":"https://x.com/a/status/1","selected":true},{"id":3,"url":"https://x.com/a/status/1","selected":true}]}',
			stderr: "",
		});
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");
		await expect(
			createChromeDevToolsCli().newPage("https://x.com/a/status/1"),
		).rejects.toThrow(/could not safely identify the new page/);
	});

	it("rejects when new_page does not add a matching selected page", async () => {
		execFileAsyncMock.mockResolvedValueOnce({
			stdout: '{"pages":[{"id":1,"url":"https://x.com/home","selected":true}]}',
			stderr: "",
		});
		execFileAsyncMock.mockResolvedValueOnce({
			stdout: '{"pages":[{"id":1,"url":"https://x.com/home","selected":true}]}',
			stderr: "",
		});
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		await expect(
			createChromeDevToolsCli().newPage("https://x.com/a/status/1"),
		).rejects.toThrow(/could not safely identify the new page/);
	});

	it("reports a missing executable without command output", async () => {
		execFileAsyncMock.mockRejectedValueOnce(
			Object.assign(new Error("spawn chrome-devtools ENOENT"), {
				code: "ENOENT",
			}),
		);
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		await expect(createChromeDevToolsCli().status()).rejects.toThrow(
			/Chrome DevTools command unavailable: status/,
		);
	});

	it("reports a generic command error without process output", async () => {
		execFileAsyncMock.mockRejectedValueOnce(
			Object.assign(new Error("command failed"), {
				stderr: "daemon unavailable",
				stdout: "<html>private page</html>",
			}),
		);
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		const error = await createChromeDevToolsCli()
			.status()
			.catch((cause) => cause);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(
			"Chrome DevTools command failed: status",
		);
		expect((error as Error).message).not.toContain("daemon unavailable");
		expect((error as Error).message).not.toContain("<html>private page</html>");
	});

	it("redacts credentials from command stderr", async () => {
		execFileAsyncMock.mockRejectedValueOnce(
			Object.assign(new Error("command failed"), {
				stderr:
					"token=abc password=secret cookie=session authorization=Bearer secret",
			}),
		);
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		const error = await createChromeDevToolsCli()
			.status()
			.catch((cause) => cause);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(
			"Chrome DevTools command failed: status",
		);
		expect((error as Error).message).not.toContain("abc");
		expect((error as Error).message).not.toContain("secret");
	});

	it("parses management status text without requesting JSON output", async () => {
		execFileAsyncMock.mockResolvedValueOnce({
			stdout: "pid=123 socket=/tmp/chrome-devtools-mcp.sock\n",
			stderr: "",
		});
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		await expect(createChromeDevToolsCli().status()).resolves.toEqual({
			daemonRunning: true,
		});
		expect(execFileAsyncMock).toHaveBeenCalledWith("chrome-devtools", [
			"status",
		]);
	});

	it("recognizes a running daemon when status includes trailing metadata", async () => {
		execFileAsyncMock.mockResolvedValueOnce({
			stdout:
				"pid=34787 socket=/tmp/chrome-devtools-mcp.sock start-date=2026-07-26T12:00:00Z version=1.6.0\n",
			stderr: "",
		});
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		await expect(createChromeDevToolsCli().status()).resolves.toEqual({
			daemonRunning: true,
		});
	});

	it("rejects a status that is not ready and never starts a daemon", async () => {
		execFileAsyncMock.mockResolvedValueOnce({
			stdout: "chrome-devtools-mcp daemon is not running.\n",
			stderr: "",
		});
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		await expect(createChromeDevToolsCli().assertReady()).rejects.toThrow(
			/daemon is not running/,
		);
		expect(execFileAsyncMock).toHaveBeenCalledWith("chrome-devtools", [
			"status",
		]);
		expect(
			execFileAsyncMock.mock.calls.flatMap(([, args]) => args as string[]),
		).not.toEqual(
			expect.arrayContaining([
				"start",
				"navigate",
				"navigate_page",
				"network",
				"storage",
				"cookies",
			]),
		);
	});

	it("accepts a running management daemon", async () => {
		execFileAsyncMock.mockResolvedValueOnce({
			stdout: "pid=123 socket=/tmp/chrome-devtools-mcp.sock\n",
			stderr: "",
		});
		const { createChromeDevToolsCli } = await import("./chrome-devtools-cli");

		await expect(
			createChromeDevToolsCli().assertReady(),
		).resolves.toBeUndefined();
	});
});
