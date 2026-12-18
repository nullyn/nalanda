// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetBirdclawPathsForTests } from "./config";
import { openReadOnlyNativeDb } from "./db";
import { listBookmarkReplySources } from "./bookmark-reply-sources";
import NativeSqliteDatabase from "./sqlite";

const roots: string[] = [];
function root() {
	const value = mkdtempSync(path.join(os.tmpdir(), "birdclaw-readonly-"));
	roots.push(value);
	process.env.BIRDCLAW_HOME = value;
	resetBirdclawPathsForTests();
	return value;
}
afterEach(() => {
	delete process.env.BIRDCLAW_HOME;
	resetBirdclawPathsForTests();
	for (const value of roots.splice(0))
		rmSync(value, { recursive: true, force: true });
});

describe("read-only bookmark reply sources", () => {
	it("does not create an absent database", () => {
		const value = root();
		const dbPath = path.join(value, "birdclaw.sqlite");
		expect(() => openReadOnlyNativeDb()).toThrow(/initialize it first/);
		expect(existsSync(dbPath)).toBe(false);
	});

	it("does not migrate or backfill an old database and closes after query failure", () => {
		const value = root();
		mkdirSync(value, { recursive: true });
		const dbPath = path.join(value, "birdclaw.sqlite");
		const legacy = new NativeSqliteDatabase(dbPath);
		legacy.exec("create table legacy_only (id text primary key)");
		legacy.close();
		const close = vi.spyOn(NativeSqliteDatabase.prototype, "close");
		expect(() => listBookmarkReplySources(5)).toThrow(
			"no such table: tweet_collections",
		);
		expect(close).toHaveBeenCalled();
		const inspect = new NativeSqliteDatabase(dbPath);
		expect(
			inspect
				.prepare(
					"select name from sqlite_master where type = 'table' order by name",
				)
				.all(),
		).toEqual([{ name: "legacy_only" }]);
		inspect.close();
	});
});
