// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

// These factories would fail immediately if browser preview loaded the transport/AI module graph.
vi.mock("./bird", () => {
	throw new Error("bird must not load");
});
vi.mock("./xurl", () => {
	throw new Error("xurl must not load");
});
vi.mock("./tweet-lookup", () => {
	throw new Error("lookup must not load");
});
vi.mock("./openai", () => {
	throw new Error("openai must not load");
});

describe("browser reply preview isolation", () => {
	it("loads with only the read-only source listing dependency", async () => {
		const module = await import("./browser-bookmark-reply-preview");
		expect(module.previewBookmarkRepliesInBrowser).toBeTypeOf("function");
	});
});
