import { describe, expect, it } from "bun:test";
import type { ProjectFileEntry, ProjectFilePage } from "../../bridge";
import { projectFileRows } from "./FilesPanel";

function entry(path: string, kind: ProjectFileEntry["kind"] = "directory"): ProjectFileEntry {
	return { relativePath: path, name: path.split("/").at(-1)!, kind, sizeBytes: null };
}

describe("project file tree", () => {
	it("hides a collapsed subtree from navigation and restores its open descendants without reloading", () => {
		const file = "packages/渲染组件/含有 空格的很长的项目文件名称.tsx";
		const folders = new Map<string, ProjectFilePage>([
			["", { entries: [entry("node_modules"), entry("packages"), entry("README.md", "file")], nextOffset: null }],
			["packages", { entries: [entry("packages/渲染组件")], nextOffset: null }],
			["packages/渲染组件", { entries: [entry(file, "file")], nextOffset: null }],
		]);
		const expanded = new Set(["", "packages/渲染组件"]);
		const collapsed = projectFileRows("项目", expanded, folders, file);
		expect(collapsed.rows.map(row => row.path)).toEqual(["", "node_modules", "packages", "README.md"]);
		expect(collapsed.requests).toEqual([]);

		expanded.add("packages");
		const opened = projectFileRows("项目", expanded, folders, file);
		expect(opened.rows.map(row => [row.depth, row.path])).toEqual([
			[0, ""],
			[1, "node_modules"],
			[1, "packages"],
			[2, "packages/渲染组件"],
			[3, file],
			[1, "README.md"],
		]);
		expect(opened.requests).toEqual([]);
	});

	it("follows only the active file through paged ancestors and stops once the file is visible", () => {
		const expanded = new Set(["", "src", "src/ui", "src-old"]);
		const folders = new Map<string, ProjectFilePage>([
			["", { entries: [entry("src"), entry("src-old")], nextOffset: 2 }],
			["src-old", { entries: [entry("src-old/cli")], nextOffset: 1 }],
			["src", { entries: [entry("src/cli")], nextOffset: 1 }],
		]);
		const tree = () => projectFileRows("项目", expanded, folders, "src/ui/view.ts");
		expect(tree().requests).toEqual(["src"]);
		folders.set("src", { entries: [entry("src/cli"), entry("src/ui")], nextOffset: 2 });
		expect(tree().requests).toEqual(["src/ui"]);
		folders.set("src/ui", { entries: [entry("src/ui/view.ts", "file")], nextOffset: 1 });
		expect(tree().requests).toEqual([]);
		expect(
			tree()
				.rows.filter(row => row.kind === "page")
				.map(row => row.parent),
		).toEqual(["src/ui", "src", "src-old", ""]);
	});

	it("keeps the previous page navigable after a failed load instead of retrying in a loop", () => {
		const folders = new Map([["", { entries: [entry("a.md", "file")], nextOffset: 1, error: "无法读取目录" }]]);
		const tree = projectFileRows("项目", new Set([""]), folders, "b.md");
		expect(tree.requests).toEqual([]);
		expect(tree.rows.map(row => row.kind)).toEqual(["directory", "file", "page"]);
		expect(tree.rows.at(-1)?.error).toBeDefined();
	});
});
