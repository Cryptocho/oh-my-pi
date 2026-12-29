import { describe, expect, it } from "bun:test";
import { extractFileMentions } from "../../../packages/coding-agent/src/utils/file-mentions";
import {
	DraftStore,
	draftImagesToContent,
	fileReferenceToken,
	formatDraftMessage,
	safeCodeFence,
	sourceLanguageForPath,
	type DraftMessageContext,
} from "./draft-store";
import { sessionComposerKey, sessionDraftKey } from "./session";

const target = (relativePath: string, overrides: { line?: number; endLine?: number } = {}) => ({
	projectId: "project-a",
	relativePath,
	...overrides,
});

describe("DraftStore file and image references", () => {
	it("keeps each resumed session's text and attachments separate while reusing its composer identity", () => {
		const descriptor = {
			id: "local:project-a:new",
			kind: "local" as const,
			title: "Project",
			sessionId: "session-a",
			projectId: "project-a",
			connected: true,
		};
		const drafts = new DraftStore();
		const sessionA = sessionDraftKey(descriptor);
		const composerA = sessionComposerKey(descriptor);
		drafts.setText(sessionA, "A draft");
		drafts.addReference(sessionA, target("src/a.ts"));
		drafts.addImage(sessionA, { name: "a.png", mimeType: "image/png", bytes: new Uint8Array([1]) });
		drafts.addTextFile(sessionA, { name: "a.txt", content: "A attachment", sizeBytes: 12 });
		const savedA = drafts.getSnapshot(sessionA);

		drafts.setText(sessionDraftKey({ ...descriptor, sessionId: "session-b" }), "B editor text");
		expect(drafts.getSnapshot(sessionA)).toEqual(savedA);
		descriptor.sessionId = "session-b";
		const sessionB = sessionDraftKey(descriptor);
		const composerB = sessionComposerKey(descriptor);
		expect(sessionB).not.toBe(sessionA);
		expect(composerB).not.toBe(composerA);
		expect(descriptor.id).toBe("local:project-a:new");
		expect(drafts.getSnapshot(sessionB)).toEqual({
			text: "B editor text",
			references: [],
			images: [],
			textFiles: [],
		});
		drafts.setText(sessionB, "B draft");

		descriptor.sessionId = "session-a";
		expect(sessionDraftKey(descriptor)).toBe(sessionA);
		expect(sessionComposerKey(descriptor)).toBe(composerA);
		expect(drafts.getSnapshot(sessionA)).toEqual(savedA);
		expect(drafts.get(sessionB)).toBe("B draft");

		expect(sessionComposerKey({ ...descriptor, title: "Renamed session" })).toBe(composerA);
	});

	it("serializes Unicode and spaced whole-file paths using the CLI's quoted @path grammar", async () => {
		const drafts = new DraftStore();
		drafts.setText("local-1", "Please inspect these files.");
		drafts.addReference("local-1", target("src/My Folder/配置 文件.ts"));
		drafts.addReference("local-1", target("docs/指南.md"));
		const context: DraftMessageContext = {
			projectId: "project-a",
			mode: "prompt",
			readFile: async () => {
				throw new Error("direct prompts should use CLI @path");
			},
		};

		const message = await formatDraftMessage(drafts.getSnapshot("local-1"), context);
		expect(extractFileMentions(message)).toEqual(["src/My Folder/配置 文件.ts", "docs/指南.md"]);
		expect(drafts.get("local-1")).toBe("Please inspect these files.");
		const unscoped = await formatDraftMessage(drafts.getSnapshot("local-1")).then(
			() => "",
			error => (error instanceof Error ? error.message : String(error)),
		);
		expect(unscoped).toContain("本地会话");
		const mismatched = await formatDraftMessage(drafts.getSnapshot("local-1"), {
			...context,
			projectId: "project-b",
		}).then(
			() => "",
			error => (error instanceof Error ? error.message : String(error)),
		);
		expect(mismatched).toContain("不一致");
		// CLI autocomplete can produce this suffix, but fileMention extraction treats it as
		// part of the literal path; the desktop must resolve line context separately.
		expect(extractFileMentions('Inspect @"src/My Folder/配置 文件.ts:42"')).toEqual([
			"src/My Folder/配置 文件.ts:42",
		]);
		expect(fileReferenceToken("src/My Folder/配置 文件.ts")).toBe('@"src/My Folder/配置 文件.ts"');
		expect(fileReferenceToken("src/both'and\".ts")).toBeNull();
	});

	it("sends a selected excerpt without implicitly auto-reading its source file", async () => {
		const drafts = new DraftStore();
		drafts.setText("local-1", "Review this branch.");
		drafts.addReference("local-1", target("src/widget.tsx", { line: 12, endLine: 14 }), {
			selectedText: "export const Widget = () => <main>chosen</main>;",
		});

		const message = await formatDraftMessage(drafts.getSnapshot("local-1"), {
			projectId: "project-a",
			mode: "prompt",
			readFile: async () => {
				throw new Error("selected text should not read the source");
			},
		});
		expect(message).toContain("所选文件片段（src/widget.tsx:12-14）");
		expect(message).toContain("```tsx\nexport const Widget");
		expect(extractFileMentions(message)).toEqual([]);
		expect(message).not.toContain("@src/widget.tsx");
	});

	it("uses only the bounded line preview and labels it as an excerpt", async () => {
		const drafts = new DraftStore();
		drafts.addReference("local-1", target("src/large.ts", { line: 42 }));
		const calls: Array<{ projectId: string; path: string; line?: number }> = [];
		const message = await formatDraftMessage(drafts.getSnapshot("local-1"), {
			projectId: "project-a",
			mode: "prompt",
			readFile: async (projectId, path, line) => {
				calls.push({ projectId, path, line });
				return {
					name: "large.ts",
					content: "function aroundTarget() {}",
					truncated: true,
					sizeBytes: 900_000,
					startLine: 38,
					targetLine: 42,
				};
			},
		});

		expect(calls).toEqual([{ projectId: "project-a", path: "src/large.ts", line: 42 }]);
		expect(message).toContain("第 42 行附近，预览从第 38 行开始（这是受限预览，不是完整文件）");
		expect(message).toContain("function aroundTarget");
		expect(message).not.toContain("@src/large.ts");
	});

	it("materializes a small complete file into both queued message modes", async () => {
		const drafts = new DraftStore();
		drafts.addReference("local-1", target("src/tiny.ts"));
		for (const mode of ["steer", "followUp"] as const) {
			const message = await formatDraftMessage(drafts.getSnapshot("local-1"), {
				projectId: "project-a",
				mode,
				readFile: async () => ({
					name: "tiny.ts",
					content: "export const answer = 42;",
					truncated: false,
					sizeBytes: 25,
				}),
			});
			expect(message).toContain("项目文件 src/tiny.ts（完整文本）");
			expect(message).toContain("export const answer = 42;");
			expect(message).not.toContain("@src/tiny.ts");
		}
	});

	it("keeps large queued references compact and tells the model to read on demand", async () => {
		const drafts = new DraftStore();
		drafts.addReference("local-1", target("src/very-large.ts"));
		for (const mode of ["steer", "followUp"] as const) {
			const message = await formatDraftMessage(drafts.getSnapshot("local-1"), {
				projectId: "project-a",
				mode,
				readFile: async () => ({
					name: "very-large.ts",
					content: "partial beginning of file",
					truncated: true,
					sizeBytes: 2_000_000,
				}),
			});
			expect(message).toContain("未内联");
			expect(message).toContain("完整内容未附加");
			expect(message).not.toContain("partial beginning of file");
		}
	});

	it("rejects queued image path refs instead of silently sending an empty text preview", async () => {
		const drafts = new DraftStore();
		drafts.addReference("local-1", target("assets/截图.png"));
		const error = await formatDraftMessage(drafts.getSnapshot("local-1"), {
			projectId: "project-a",
			mode: "steer",
			readFile: async () => {
				throw new Error("must not try to read image bytes as text");
			},
		}).then(
			() => "",
			reason => (reason instanceof Error ? reason.message : String(reason)),
		);

		expect(error).toContain("请先移除该引用");
		expect(error).toContain("拖入添加图片附件");
	});

	it("replaces @query text with a removable chip and keeps later draft text intact", () => {
		const drafts = new DraftStore();
		drafts.setText("local-1", "请看 @src/wid 后面还有中文");
		const queryStart = drafts.get("local-1").indexOf("@src/wid");
		const first = drafts.addReference("local-1", target("src/组件.tsx"), {
			replaceRange: { start: queryStart, end: queryStart + "@src/wid".length },
		});
		const second = drafts.addReference("local-1", target("docs/说明.md"));
		drafts.removeReference("local-1", first);
		drafts.removeReference("local-1", second);

		expect(drafts.get("local-1")).toBe("请看 后面还有中文");
		expect(drafts.getSnapshot("local-1").references).toEqual([]);
	});

	it("keeps explicitly imported text as a removable source-labelled file attachment", async () => {
		const drafts = new DraftStore();
		drafts.setText("local-1", "Explain this snippet:");
		const [fileId] = drafts.addTextFiles("local-1", [
			{ name: "example.ts", content: "const 你好 = true;", sizeBytes: 20 },
		]);
		const snapshot = drafts.getSnapshot("local-1");
		expect(snapshot.text).toBe("Explain this snippet:");
		expect(snapshot.textFiles).toEqual([
			{ id: fileId, name: "example.ts", content: "const 你好 = true;", sizeBytes: 20 },
		]);
		const message = await formatDraftMessage(snapshot);
		expect(message).toContain("外部文本文件 example.ts（20 字节）");
		expect(message).toContain("```typescript\nconst 你好 = true;");
		expect(message).not.toContain("@example.ts");
		drafts.removeTextFile("local-1", fileId!);
		expect(drafts.getSnapshot("local-1").textFiles).toEqual([]);
	});

	it("rejects an oversized external-text batch atomically before storing any file", () => {
		const drafts = new DraftStore();
		expect(() =>
			drafts.addTextFiles("local-1", [
				{ name: "valid.md", content: "small", sizeBytes: 5 },
				{ name: "too-large.ts", content: "x".repeat(64 * 1024 + 1), sizeBytes: 64 * 1024 + 1 },
			]),
		).toThrow("64 KiB");
		expect(drafts.getSnapshot("local-1").textFiles).toEqual([]);

		expect(() =>
			drafts.addTextFiles("local-1", [
				{ name: "a.ts", content: "a".repeat(35 * 1024), sizeBytes: 35 * 1024 },
				{ name: "b.ts", content: "b".repeat(35 * 1024), sizeBytes: 35 * 1024 },
			]),
		).toThrow("总量超过 64 KiB");
		expect(drafts.getSnapshot("local-1").textFiles).toEqual([]);
	});

	it("counts image-only drafts as content for close/navigation guards", () => {
		const drafts = new DraftStore();
		const imageId = drafts.addImage("local-1", {
			name: "clipboard.png",
			mimeType: "image/png",
			bytes: new Uint8Array([1]),
		});
		expect(drafts.get("local-1")).toBe("");
		expect(drafts.hasContent("local-1")).toBe(true);
		drafts.removeImage("local-1", imageId);
		expect(drafts.hasContent("local-1")).toBe(false);
	});

	it("keeps edits while clearing the sent image after an earlier send succeeds", () => {
		const drafts = new DraftStore();
		const changes: string[] = [];
		const unsubscribe = drafts.subscribe("local-1", snapshot => changes.push(snapshot.text));
		drafts.setText("local-1", "first send");
		drafts.addImage("local-1", { name: "clip.png", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) });
		const sent = drafts.getSnapshot("local-1");
		drafts.setText("local-1", "new text typed while sending");
		drafts.clearSent("local-1", sent);
		expect(drafts.hasContent("local-1")).toBe(true);
		expect(drafts.getSnapshot("local-1").images).toHaveLength(0);
		expect(draftImagesToContent(sent.images)).toEqual([{ type: "image", mimeType: "image/png", data: "AQID" }]);
		drafts.clearSent("local-1", drafts.getSnapshot("local-1"));
		expect(drafts.hasContent("local-1")).toBe(false);
		expect(changes).toEqual([
			"first send",
			"first send",
			"new text typed while sending",
			"new text typed while sending",
			"",
		]);
		unsubscribe();
	});

	it("clears only successfully sent draft parts without erasing replacements", () => {
		const drafts = new DraftStore();
		drafts.setText("local-1", "sent text");
		const sentReference = drafts.addReference("local-1", target("src/old.ts"));
		const sentTextFile = drafts.addTextFile("local-1", {
			name: "external.md",
			content: "original text",
			sizeBytes: 13,
		});
		drafts.addImage("local-1", {
			id: "image-1",
			name: "first.png",
			mimeType: "image/png",
			bytes: new Uint8Array([1]),
		});
		const sent = drafts.getSnapshot("local-1");

		drafts.setText("local-1", "new text typed during send");
		drafts.removeReference("local-1", sentReference);
		const newReference = drafts.addReference("local-1", target("src/new.ts"));
		drafts.removeTextFile("local-1", sentTextFile);
		const newTextFile = drafts.addTextFile("local-1", {
			name: "replacement.md",
			content: "replacement text",
			sizeBytes: 16,
		});
		drafts.removeImage("local-1", "image-1");
		drafts.addImage("local-1", {
			id: "image-1",
			name: "replacement.png",
			mimeType: "image/png",
			bytes: new Uint8Array([2]),
		});
		drafts.clearSent("local-1", sent);

		expect(drafts.get("local-1")).toBe("new text typed during send");
		expect(drafts.getSnapshot("local-1").references.map(reference => reference.id)).toEqual([newReference]);
		expect(drafts.getSnapshot("local-1").images[0]?.name).toBe("replacement.png");
		expect(drafts.getSnapshot("local-1").textFiles.map(file => file.id)).toEqual([newTextFile]);
	});

	it("supports Markdown and code syntax labels with safe fences around embedded backticks", () => {
		expect(sourceLanguageForPath("README.markdown")).toBe("markdown");
		expect(sourceLanguageForPath("src/view.jsx")).toBe("jsx");
		expect(sourceLanguageForPath("src/view.tsx")).toBe("tsx");
		expect(sourceLanguageForPath("scripts/check.sh")).toBe("bash");
		expect(sourceLanguageForPath("build/CMakeLists.txt")).toBe("");
		expect(sourceLanguageForPath("src/parser.cpp")).toBe("cpp");
		expect(sourceLanguageForPath("src/Model.kt")).toBe("kotlin");
		expect(sourceLanguageForPath("constructor")).toBe("");
		expect(safeCodeFence("before ``` inside")).toBe("````");
	});
});
