import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	importClipboardImage,
	importSelectedFiles,
	readProjectFile,
	resolveProjectTarget,
	searchProjectFiles,
} from "./project-files";

const temporaryRoots: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-project-files-"));
	temporaryRoots.push(root);
	return root;
}

describe("native project file bridge", () => {
	it("normalizes absolute and relative file links to project-owned Unicode paths", async () => {
		const root = await makeRoot();
		const filePath = path.join(root, "中文 空格.ts");
		await fs.writeFile(filePath, "第一行\n第二行\n");

		await expect(resolveProjectTarget("project-1", root, "中文 空格.ts", 2, 4, 2)).resolves.toEqual({
			projectId: "project-1",
			relativePath: "中文 空格.ts",
			line: 2,
			column: 4,
			endLine: 2,
		});
		await expect(resolveProjectTarget("project-1", root, filePath)).resolves.toEqual({
			projectId: "project-1",
			relativePath: "中文 空格.ts",
		});
	});

	it("rejects a project file symlink that resolves outside the selected root", async () => {
		const root = await makeRoot();
		const outside = await makeRoot();
		const secretPath = path.join(outside, "private.txt");
		await fs.writeFile(secretPath, "private");
		await fs.symlink(secretPath, path.join(root, "linked.txt"));

		await expect(resolveProjectTarget("project-1", root, "linked.txt")).rejects.toThrow("符号链接");
	});

	it("rejects an absolute target outside the selected project", async () => {
		const root = await makeRoot();
		const outside = await makeRoot();
		const filePath = path.join(outside, "private.txt");
		await fs.writeFile(filePath, "private");

		await expect(resolveProjectTarget("project-1", root, filePath)).rejects.toThrow("当前项目");
	});

	it("reads a bounded excerpt at the requested line even when it is beyond the first MiB", async () => {
		const root = await makeRoot();
		const filePath = path.join(root, "large.log");
		await fs.writeFile(filePath, `${"x".repeat(1024 * 1024 + 128)}\n定位目标行\n尾行\n`);

		const preview = await readProjectFile("project-1", root, "large.log", 2);

		expect(preview.startLine).toBe(2);
		expect(preview.targetLine).toBe(2);
		expect(preview.content).toContain("定位目标行");
		expect(preview.content).not.toContain("x".repeat(4096));
		expect(preview.truncated).toBe(true);
	});

	it("keeps the rest of a short file when the requested line is in its head", async () => {
		const root = await makeRoot();
		await fs.writeFile(path.join(root, "short.txt"), "A\nB\n");

		const preview = await readProjectFile("project-1", root, "short.txt", 1);

		expect(preview.content).toBe("A\nB\n");
		expect(preview.startLine).toBe(1);
		expect(preview.truncated).toBe(false);
	});

	it("does not invent a replacement character when a multibyte character straddles either preview cap", async () => {
		const root = await makeRoot();
		const previewCap = 1024 * 1024;
		const firstLine = Buffer.from("first\n");
		const asciiLine = Buffer.alloc(previewCap - firstLine.byteLength - 1, 0x78);
		const filePath = path.join(root, "utf8-boundary.txt");
		await fs.writeFile(filePath, Buffer.concat([firstLine, asciiLine, Buffer.from("中\n")]));

		const head = await readProjectFile("project-1", root, "utf8-boundary.txt");
		const target = await readProjectFile("project-1", root, "utf8-boundary.txt", 2);

		expect(head.content.includes("\uFFFD")).toBe(false);
		expect(Buffer.byteLength(head.content)).toBe(previewCap - 1);
		expect(target.content.includes("\uFFFD")).toBe(false);
		expect(target.startLine).toBe(1);
		expect(target.targetLine).toBe(2);
		expect(target.content.startsWith("first\n")).toBe(true);
	});

	it("searches Unicode and spaced paths as literal text and reports the bounded result page", async () => {
		const root = await makeRoot();
		await fs.mkdir(path.join(root, "源码 文件"));
		await fs.writeFile(path.join(root, "源码 文件", "按钮.tsx"), "export const button = true;\n");
		await fs.writeFile(path.join(root, "源码 文件", "other.ts"), "export const other = true;\n");

		await expect(searchProjectFiles(root, "源码 文件/按钮")).resolves.toEqual({
			results: [{ name: "按钮.tsx", relativePath: "源码 文件/按钮.tsx", kind: "file" }],
			truncated: false,
		});
	});

	it("keeps bounded search results and reports an incomplete page when more matches exist", async () => {
		const root = await makeRoot();
		await Promise.all(
			Array.from({ length: 31 }, (_, index) => fs.writeFile(path.join(root, `source-${index}.ts`), "")),
		);

		const page = await searchProjectFiles(root, "source", 30);

		expect(page.results.length).toBeGreaterThan(0);
		expect(page.results.length).toBeLessThanOrEqual(30);
		expect(page.truncated).toBe(true);
	});

	it("shows deterministic root entries for a bare @ query and omits generated directories", async () => {
		const root = await makeRoot();
		await fs.mkdir(path.join(root, ".git"));
		await fs.mkdir(path.join(root, "node_modules"));
		await fs.mkdir(path.join(root, "src"));
		await fs.writeFile(path.join(root, "README.md"), "readme\n");
		await fs.writeFile(path.join(root, ".DS_Store"), "");

		const page = await searchProjectFiles(root, "");

		expect(page.results).toEqual([
			{ name: "README.md", relativePath: "README.md", kind: "file" },
			{ name: "src", relativePath: "src", kind: "directory" },
		]);
		expect(page.truncated).toBe(false);

		await fs.writeFile(path.join(root, "src", "Main.tsx"), "export {};\n");
		await expect(searchProjectFiles(root, "src/")).resolves.toMatchObject({
			results: [{ name: "Main.tsx", relativePath: "src/Main.tsx", kind: "file" }],
		});
	});

	it("ranks exact basenames before looser path fragments", async () => {
		const root = await makeRoot();
		await fs.mkdir(path.join(root, "src"));
		await fs.mkdir(path.join(root, "test"));
		await fs.writeFile(path.join(root, "src", "Composer.tsx"), "");
		await fs.writeFile(path.join(root, "test", "ComposerExample.tsx"), "");

		const page = await searchProjectFiles(root, "Composer.tsx");

		expect(page.results[0]).toEqual({
			name: "Composer.tsx",
			relativePath: "src/Composer.tsx",
			kind: "file",
		});
	});

	it("finds a deep ordinary source file without spending the search budget inside generated trees", async () => {
		const root = await makeRoot();
		const generated = path.join(root, "node_modules", "generated", "deep");
		const source = path.join(root, "src", "components", "workspace", "ComposerDeep.tsx");
		await fs.mkdir(generated, { recursive: true });
		await fs.mkdir(path.dirname(source), { recursive: true });
		await fs.writeFile(path.join(generated, "noise.txt"), "generated\n");
		await fs.writeFile(source, "export {};\n");

		const page = await searchProjectFiles(root, "CmpDeep");

		expect(page.results).toContainEqual({
			name: "ComposerDeep.tsx",
			relativePath: "src/components/workspace/ComposerDeep.tsx",
			kind: "file",
		});
		expect(page.results.some(result => result.relativePath.startsWith("node_modules/"))).toBe(false);
	});

	it("suggests the real Desktop Composer path from the repository root without surfacing .git entries", async () => {
		const root = path.resolve(import.meta.dir, "../../..");

		const directPage = await searchProjectFiles(root, "desktop/src/renderer/Com");
		const gitPage = await searchProjectFiles(root, "git");

		expect(directPage.results).toContainEqual({
			name: "Composer.tsx",
			relativePath: "desktop/src/renderer/Composer.tsx",
			kind: "file",
		});
		expect(gitPage.results.some(result => result.relativePath.split("/").includes(".git"))).toBe(false);
	});

	it("imports explicit external text and image files without creating project references", async () => {
		const root = await makeRoot();
		const textPath = path.join(root, "用户 说明.txt");
		const imagePath = path.join(root, "截图.png");
		const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
		await fs.writeFile(textPath, "请查看这个文件。\n");
		await fs.writeFile(imagePath, imageBytes);

		const imported = await importSelectedFiles(undefined, undefined, [textPath, imagePath]);

		expect(imported).toEqual([
			{
				kind: "text",
				name: "用户 说明.txt",
				content: "请查看这个文件。\n",
				sizeBytes: Buffer.byteLength("请查看这个文件。\n"),
			},
			{
				kind: "image",
				name: "截图.png",
				mimeType: "image/png",
				bytes: Uint8Array.from(imageBytes),
				sizeBytes: imageBytes.byteLength,
			},
		]);
	});

	it("returns project-local files as references but imports explicitly selected images as bytes", async () => {
		const root = await makeRoot();
		const textPath = path.join(root, "src", "main.ts");
		const imagePath = path.join(root, "src", "capture.png");
		await fs.mkdir(path.dirname(textPath));
		await fs.writeFile(textPath, "export {};\n");
		await fs.writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]));

		const imported = await importSelectedFiles("project-1", root, [textPath, imagePath]);

		expect(imported[0]).toEqual({
			kind: "reference",
			target: { projectId: "project-1", relativePath: "src/main.ts" },
			name: "main.ts",
			sizeBytes: Buffer.byteLength("export {};\n"),
		});
		expect(imported[1]).toMatchObject({ kind: "image", name: "capture.png", mimeType: "image/png" });
	});

	it("rejects oversized batches before reading any selected file", async () => {
		await expect(importSelectedFiles(undefined, undefined, Array.from({ length: 13 }, () => "/not/read.txt"))).rejects
			.toThrow("最多导入 12 个文件");
	});

	it("rejects external text files above the per-file import cap", async () => {
		const root = await makeRoot();
		const filePath = path.join(root, "large.txt");
		await fs.writeFile(filePath, Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));

		await expect(importSelectedFiles(undefined, undefined, [filePath])).rejects.toThrow("超过文本上限 4 MiB");
	});

	it("imports only supported clipboard image blobs and leaves empty clipboard images absent", async () => {
		expect(await importClipboardImage(new Blob())).toBeNull();
		expect(await importClipboardImage(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]))).toMatchObject({
			kind: "image",
			name: "clipboard.png",
			mimeType: "image/png",
			sizeBytes: 8,
		});
	});

	it("rejects oversized clipboard image blobs before reading their bytes", async () => {
		const image = new Blob([new Uint8Array(8 * 1024 * 1024 + 1)]);

		await expect(importClipboardImage(image)).rejects.toThrow("超过 8 MiB");
	});

	it("does not follow symlinked dropped paths", async () => {
		const root = await makeRoot();
		const outside = await makeRoot();
		const actual = path.join(outside, "selected.txt");
		const link = path.join(root, "drop.txt");
		await fs.writeFile(actual, "not read through a symlink");
		await fs.symlink(actual, link);

		await expect(importSelectedFiles(undefined, undefined, [link])).rejects.toThrow("不支持符号链接");
	});
});
