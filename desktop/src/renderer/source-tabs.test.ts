import { describe, expect, it } from "bun:test";
import type { PreviewTarget } from "./panels/FilePreview";
import {
	closeSourceTab,
	EMPTY_SOURCE_TABS,
	openSourceTab,
	resolveSourceTab,
	selectSourceTab,
} from "./source-tabs";

function target(openId: string, path: string): PreviewTarget {
	return { openId, path };
}

describe("source tabs", () => {
	it("reuses a matching path only within the same project and opens the new navigation", () => {
		const first = openSourceTab(EMPTY_SOURCE_TABS, target("one", "src/file.ts"), "project-a");
		const resolved = resolveSourceTab(first.tabs, "one", "src/file.ts");
		const sameProject = openSourceTab(resolved, target("two", "src/file.ts"), "project-a");
		const otherProject = openSourceTab(sameProject.tabs, target("three", "src/file.ts"), "project-b");

		expect(first.tabs.items).toHaveLength(1);
		expect(sameProject.replacedId).toBe("one");
		expect(sameProject.tabs.items).toHaveLength(1);
		expect(sameProject.tabs.activeId).toBe("two");
		expect(otherProject.tabs.items).toHaveLength(2);
		expect(otherProject.tabs.items[0]?.projectId).toBe("project-a");
		expect(otherProject.tabs.items[1]?.projectId).toBe("project-b");
	});

	it("closes the active tab to a neighbor or conversation without disturbing inactive tabs", () => {
		const one = openSourceTab(EMPTY_SOURCE_TABS, target("one", "a.ts"), "project").tabs;
		const two = openSourceTab(one, target("two", "b.ts"), "project").tabs;
		const three = openSourceTab(two, target("three", "c.ts"), "project").tabs;
		const closeMiddle = closeSourceTab(selectSourceTab(three, "two"), "two");
		const closeLast = closeSourceTab(closeMiddle.tabs, "three");
		const closeFinal = closeSourceTab(closeLast.tabs, "one");

		expect(closeMiddle.tabs.items.map(item => item.target.openId)).toEqual(["one", "three"]);
		expect(closeMiddle.tabs.activeId).toBe("three");
		expect(closeMiddle.returnsToChat).toBe(false);
		expect(closeLast.tabs.activeId).toBe("one");
		expect(closeFinal.tabs).toEqual({ items: [], activeId: null });
		expect(closeFinal.returnsToChat).toBe(true);
	});

	it("keeps state isolated when sessions own independent tab lists", () => {
		const firstSession = openSourceTab(EMPTY_SOURCE_TABS, target("one", "src/a.ts"), "project").tabs;
		const secondSession = openSourceTab(EMPTY_SOURCE_TABS, target("two", "src/b.ts"), "project").tabs;

		expect(firstSession.items.map(item => item.target.openId)).toEqual(["one"]);
		expect(secondSession.items.map(item => item.target.openId)).toEqual(["two"]);
	});
});
