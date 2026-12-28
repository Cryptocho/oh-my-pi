import { describe, expect, it } from "bun:test";
import { linkFullExcerpts } from "@oh-my-pi/pi-coding-agent/web/search/excerpts";
import type { SearchResultDetails } from "@oh-my-pi/pi-coding-agent/web/search/types";

const SECRET = "sk-live-0123456789";
const LONG = `Pricing is measured per request.\n${"A useful limit detail. ".repeat(15)}`;

function result(sources: SearchResultDetails["response"]["sources"]): {
	content: Array<{ type: "text"; text: string }>;
	details: SearchResultDetails;
} {
	return {
		content: [{ type: "text", text: "Search results" }],
		details: { response: { provider: "brave", sources } },
	};
}

describe("web_search full excerpts", () => {
	it("links each shortened snippet to a raw range of the exact sanitized provider text", async () => {
		const input = result([
			{ title: `Key ${SECRET}`, url: `https://example.com/${SECRET}`, snippet: `${SECRET}\n${LONG}` },
			{ title: "At the cap", url: "https://example.com/cap", snippet: "x".repeat(240) },
			{ title: "Second long source", url: "https://example.com/second", snippet: LONG },
		]);
		let saved = "";
		const linked = await linkFullExcerpts(
			input,
			async text => ((saved = text), "search-spill"),
			text => text.replaceAll(SECRET, "#SECRET#\nredacted detail"),
		);

		expect(linked.content[0]?.text).toContain("[1] local://search-spill.log:2-5:raw");
		expect(linked.content[0]?.text).toContain("[3] local://search-spill.log:8-9:raw");
		expect(saved).toContain("[1] Key #SECRET# redacted detail https://example.com/#SECRET# redacted detail");
		expect(saved).not.toContain(SECRET);
		expect(saved.split("\n").slice(1, 5).join("\n")).toBe(`#SECRET#\nredacted detail\n${LONG}`);
		expect(saved.split("\n").slice(7, 9).join("\n")).toBe(LONG);
	});

	it("leaves short snippets and failed searches unchanged without creating a spill", async () => {
		let saves = 0;
		const save = async () => {
			saves++;
			return "unused";
		};
		const short = result([{ title: "Short", url: "https://example.com", snippet: "Fits whole." }]);
		const failed = result([{ title: "Long", url: "https://example.com", snippet: LONG }]);
		failed.details.error = "provider failed";

		expect(await linkFullExcerpts(short, save)).toBe(short);
		expect(await linkFullExcerpts(failed, save)).toBe(failed);
		expect(saves).toBe(0);
	});

	it("leaves search text unchanged when saving the full excerpts fails", async () => {
		const input = result([{ title: "Long", url: "https://example.com", snippet: LONG }]);
		const linked = await linkFullExcerpts(input, async () => {
			throw new Error("ENOSPC");
		});

		expect(linked).toBe(input);
	});

	it("propagates cancellation that arrives while the full excerpt spill is being written", async () => {
		const input = result([{ title: "Long", url: "https://example.com", snippet: LONG }]);
		const controller = new AbortController();
		const save = async () => {
			controller.abort(new Error("cancel while saving excerpt"));
			return "search-spill";
		};

		await expect(linkFullExcerpts(input, save, undefined, controller.signal)).rejects.toThrow("Operation aborted");
	});
});
