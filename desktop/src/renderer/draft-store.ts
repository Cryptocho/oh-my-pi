import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { ProjectBridge, ProjectFilePreview, ProjectFileTarget } from "../bridge";

export interface DraftFileReference extends ProjectFileTarget {
	id: string;
	selectedText?: string;
}

export interface DraftImageAttachment {
	id: string;
	name: string;
	mimeType: string;
	bytes: Uint8Array;
}

export interface DraftTextAttachment {
	id: string;
	name: string;
	content: string;
	sizeBytes: number;
}

export type DraftTextFileInput = Omit<DraftTextAttachment, "id">;

export interface DraftSnapshot {
	text: string;
	references: readonly DraftFileReference[];
	images: readonly DraftImageAttachment[];
	textFiles: readonly DraftTextAttachment[];
}

export interface DraftReferenceOptions {
	/** UTF-16 textarea offsets replaced by this reference chip. */
	replaceRange?: { start: number; end: number };
	selectedText?: string;
}

export interface DraftMessageContext {
	projectId: string;
	mode: "prompt" | "steer" | "followUp";
	readFile: ProjectBridge["readFile"];
}

interface DraftState {
	text: string;
	references: DraftFileReference[];
	images: DraftImageAttachment[];
	textFiles: DraftTextAttachment[];
}

const MAX_INLINE_REFERENCE_BYTES = 64 * 1024;
const MAX_EXTERNAL_TEXT_BYTES = 64 * 1024;
const MAX_INLINE_MESSAGE_BYTES = 128 * 1024;
const IMAGE_EXTENSIONS = new Set(["avif", "bmp", "gif", "heic", "jpeg", "jpg", "png", "svg", "tif", "tiff", "webp"]);

export function fileReferenceToken(filePath: string): string | null {
	if (!filePath || /[\r\n]/u.test(filePath)) return null;
	if (!/[\s@'"`]/u.test(filePath)) return `@${filePath}`;
	const quote = filePath.includes('"') ? (filePath.includes("'") ? undefined : "'") : '"';
	return quote ? `@${quote}${filePath}${quote}` : null;
}

function displayPath(filePath: string): string {
	return filePath.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replace(/\r\n?|\n/gu, "\\n");
}

function byteLength(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

function isImagePath(filePath: string): boolean {
	const filename = filePath.split(/[\\/]/u).at(-1) ?? "";
	const dot = filename.lastIndexOf(".");
	const extension = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : undefined;
	return extension !== undefined && IMAGE_EXTENSIONS.has(extension);
}

export function safeCodeFence(text: string): string {
	let longest = 2;
	for (const run of text.matchAll(/`+/gu)) longest = Math.max(longest, run[0].length);
	return "`".repeat(longest + 1);
}

export function sourceLanguageForPath(filePath: string): string {
	const extension = filePath.split(".").at(-1)?.toLowerCase();
	const languages: Record<string, string> = {
		c: "c",
		cc: "cpp",
		cjs: "javascript",
		cpp: "cpp",
		css: "css",
		go: "go",
		h: "c",
		html: "html",
		hpp: "cpp",
		java: "java",
		js: "javascript",
		jsx: "jsx",
		json: "json",
		jsonc: "jsonc",
		kt: "kotlin",
		kts: "kotlin",
		md: "markdown",
		markdown: "markdown",
		mjs: "javascript",
		py: "python",
		rs: "rust",
		sh: "bash",
		sql: "sql",
		toml: "toml",
		ts: "typescript",
		tsx: "tsx",
		xml: "xml",
		yaml: "yaml",
		yml: "yaml",
	};
	return extension && Object.hasOwn(languages, extension) ? languages[extension]! : "";
}

export function formatSelectedExcerpt(filePath: string, line: number | undefined, endLine: number | undefined, text: string): string {
	const location = `${filePath}${line === undefined ? "" : `:${line}${endLine === undefined ? "" : `-${endLine}`}`}`;
	const fence = safeCodeFence(text);
	const language = sourceLanguageForPath(filePath);
	if (byteLength(text) > MAX_INLINE_REFERENCE_BYTES) {
		throw new Error("所选文件片段超过 64 KiB；请缩小选区后再引用。");
	}
	return `所选文件片段（${displayPath(location)}）：\n${fence}${language}\n${text}\n${fence}`;
}

function formatTextFile(file: Pick<DraftTextAttachment, "name" | "content" | "sizeBytes">): string {
	const fence = safeCodeFence(file.content);
	const language = sourceLanguageForPath(file.name);
	return `外部文本文件 ${displayPath(file.name)}（${file.sizeBytes.toLocaleString()} 字节）：\n${fence}${language}\n${file.content}\n${fence}`;
}

/** Serialize references for the actual delivery mode, respecting the CLI's direct @path behavior. */
export async function formatDraftMessage(
	snapshot: Pick<DraftSnapshot, "text" | "references" | "textFiles">,
	context?: DraftMessageContext,
): Promise<string> {
	if (snapshot.references.length === 0 && snapshot.textFiles.length === 0) return snapshot.text;
	if (snapshot.references.length > 0 && !context) {
		throw new Error("项目文件引用只能发送到对应的本地会话。");
	}
	const additions: string[] = [];
	let inlineBytes = 0;
	const addInline = (text: string): boolean => {
		const size = byteLength(text);
		if (inlineBytes + size > MAX_INLINE_MESSAGE_BYTES) return false;
		inlineBytes += size;
		additions.push(text);
		return true;
	};
	for (const file of snapshot.textFiles) {
		if (!addInline(formatTextFile(file))) {
			throw new Error("外部文本附件与引用内容合计超过 128 KiB；请移除部分附件或缩小选区。");
		}
	}
	for (const reference of snapshot.references) {
		if (!context) throw new Error("项目文件引用只能发送到对应的本地会话。");
		if (reference.projectId !== context.projectId) throw new Error("文件引用所属项目与当前会话不一致。");
		if (reference.selectedText !== undefined) {
			const excerpt = formatSelectedExcerpt(
				reference.relativePath,
				reference.line,
				reference.endLine,
				reference.selectedText,
			);
			if (!addInline(excerpt)) throw new Error("所选文件片段总计超过 64 KiB；请缩小选区后再引用。");
			continue;
		}
		// Only direct idle prompts run the CLI's @path auto-read stage. Keep this exact
		// syntax for full-file references so the CLI owns its normal conversion and limits.
		if (context.mode === "prompt" && reference.line === undefined) {
			const token = fileReferenceToken(reference.relativePath);
			if (!token) throw new Error("此文件名含无法安全引用的引号或换行符，未发送文件内容。");
			additions.push(token);
			continue;
		}
		if (isImagePath(reference.relativePath)) {
			throw new Error(
				`项目图片 ${reference.relativePath} 不能作为排队路径引用发送；请先移除该引用，再用「添加文件或图片」或拖入添加图片附件。`,
			);
		}

		let preview: ProjectFilePreview;
		try {
			preview = await context.readFile(reference.projectId, reference.relativePath, reference.line);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`无法读取项目文件 ${reference.relativePath}：${detail}`);
		}
		if (!preview.content && preview.sizeBytes > 0) {
			throw new Error(
				`项目文件 ${reference.relativePath} 没有可读取的文本预览；请先移除该引用，再用「添加文件或图片」或拖入添加图片附件。`,
			);
		}
		const contentBytes = byteLength(preview.content);
		const path = displayPath(reference.relativePath);
		const language = sourceLanguageForPath(reference.relativePath);
		const fence = safeCodeFence(preview.content);
		if (reference.line !== undefined) {
			const excerpt = `项目文件 ${path} 的第 ${preview.targetLine ?? reference.line} 行附近${
				preview.startLine === undefined ? "" : `，预览从第 ${preview.startLine} 行开始`
			}${preview.truncated ? "（这是受限预览，不是完整文件）" : "（这是局部预览，不是完整文件）"}：\n${fence}${language}\n${preview.content}\n${fence}`;
			if (contentBytes > MAX_INLINE_REFERENCE_BYTES || !addInline(excerpt)) {
				additions.push(
					`项目文件 ${path}：第 ${reference.line} 行附近的预览未内联（预览 ${contentBytes.toLocaleString()} 字节）。`,
				);
				continue;
			}
			continue;
		}
		if (preview.truncated || contentBytes > MAX_INLINE_REFERENCE_BYTES || preview.sizeBytes > MAX_INLINE_REFERENCE_BYTES) {
			additions.push(
				`项目文件 ${path} 未内联（${preview.sizeBytes.toLocaleString()} 字节；完整内容未附加）。`,
			);
			continue;
		}
		const fullText = `项目文件 ${path}（完整文本）：\n${fence}${language}\n${preview.content}\n${fence}`;
		if (!addInline(fullText)) {
			additions.push(`项目文件 ${path} 未内联（本条消息的紧凑上下文总量已达上限；完整内容未附加）。`);
		}
	}
	return [snapshot.text, ...additions].filter(Boolean).join("\n\n");
}

/** Convert imported image bytes only at the send boundary, retaining draft bytes on failure. */
export function draftImagesToContent(images: readonly DraftImageAttachment[]): ImageContent[] {
	return images.map(image => {
		let binary = "";
		for (let offset = 0; offset < image.bytes.length; offset += 0x8000) {
			const chunk = image.bytes.subarray(offset, Math.min(image.bytes.length, offset + 0x8000));
			binary += String.fromCharCode(...chunk);
		}
		return { type: "image", data: btoa(binary), mimeType: image.mimeType };
	});
}

export class DraftStore {
	#drafts = new Map<string, DraftState>();
	#listeners = new Map<string, Set<(snapshot: DraftSnapshot) => void>>();

	get(sessionId: string): string {
		return this.#drafts.get(sessionId)?.text ?? "";
	}

	set(sessionId: string, draft: string): void {
		this.setText(sessionId, draft);
	}

	getSnapshot(sessionId: string): DraftSnapshot {
		const draft = this.#state(sessionId);
		return {
			text: draft.text,
			references: draft.references.map(reference => ({ ...reference })),
			images: draft.images.map(image => ({ ...image })),
			textFiles: draft.textFiles.map(file => ({ ...file })),
		};
	}

	setText(sessionId: string, text: string): void {
		const draft = this.#state(sessionId);
		if (draft.text === text) return;
		draft.text = text;
		this.#changed(sessionId, draft);
	}

	addReference(sessionId: string, target: ProjectFileTarget, options: DraftReferenceOptions = {}): string {
		const draft = this.#state(sessionId);
		const range = options.replaceRange;
		if (
			range &&
			(!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start || range.end > draft.text.length)
		) {
			throw new Error("文件引用插入位置已失效，请重新选择文件。");
		}
		const reference: DraftFileReference = {
			...target,
			id: crypto.randomUUID(),
			...(options.selectedText !== undefined ? { selectedText: options.selectedText } : {}),
		};
		if (range) {
			const left = draft.text.slice(0, range.start);
			const right = draft.text.slice(range.end);
			draft.text = left.endsWith(" ") && right.startsWith(" ") ? `${left}${right.slice(1)}` : `${left}${right}`;
		}
		draft.references.push(reference);
		this.#changed(sessionId, draft);
		return reference.id;
	}

	addTextFile(sessionId: string, file: DraftTextFileInput): string {
		return this.addTextFiles(sessionId, [file])[0]!;
	}

	addTextFiles(sessionId: string, files: readonly DraftTextFileInput[]): string[] {
		if (files.length === 0) return [];
		const draft = this.#state(sessionId);
		const staged: DraftTextAttachment[] = [];
		for (const file of files) {
			if (!file.name || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0) {
				throw new Error("外部文本附件信息无效，未添加任何文件。");
			}
			const contentBytes = byteLength(file.content);
			if (file.sizeBytes > MAX_EXTERNAL_TEXT_BYTES || contentBytes > MAX_EXTERNAL_TEXT_BYTES) {
				throw new Error(`${file.name} 超过 64 KiB 外部文本附件上限；该批次未添加任何文件。`);
			}
			staged.push({ ...file, id: crypto.randomUUID() });
		}
		const totalBytes = [...draft.textFiles, ...staged].reduce((total, file) => total + byteLength(formatTextFile(file)), 0);
		if (totalBytes > MAX_EXTERNAL_TEXT_BYTES) {
			throw new Error("外部文本附件总量超过 64 KiB；该批次未添加任何文件。");
		}
		draft.textFiles.push(...staged);
		this.#changed(sessionId, draft);
		return staged.map(file => file.id);
	}

	removeTextFile(sessionId: string, fileId: string): void {
		const draft = this.#state(sessionId);
		const next = draft.textFiles.filter(file => file.id !== fileId);
		if (next.length === draft.textFiles.length) return;
		draft.textFiles = next;
		this.#changed(sessionId, draft);
	}

	removeReference(sessionId: string, referenceId: string): void {
		const draft = this.#state(sessionId);
		const references = draft.references.filter(reference => reference.id !== referenceId);
		if (references.length === draft.references.length) return;
		draft.references = references;
		this.#changed(sessionId, draft);
	}

	addImage(sessionId: string, image: Omit<DraftImageAttachment, "id"> & { id?: string }): string {
		const draft = this.#state(sessionId);
		const id = image.id ?? crypto.randomUUID();
		if (draft.images.some(item => item.id === id)) return id;
		draft.images.push({ ...image, id, bytes: image.bytes.slice() });
		this.#changed(sessionId, draft);
		return id;
	}

	removeImage(sessionId: string, imageId: string): void {
		const draft = this.#state(sessionId);
		const next = draft.images.filter(image => image.id !== imageId);
		if (next.length === draft.images.length) return;
		draft.images = next;
		this.#changed(sessionId, draft);
	}

	hasContent(sessionId: string): boolean {
		const draft = this.#drafts.get(sessionId);
		return (
			!!draft &&
			(draft.text.trim().length > 0 ||
				draft.references.length > 0 ||
				draft.images.length > 0 ||
				draft.textFiles.length > 0)
		);
	}

	subscribe(sessionId: string, listener: (snapshot: DraftSnapshot) => void): () => void {
		let listeners = this.#listeners.get(sessionId);
		if (!listeners) {
			listeners = new Set();
			this.#listeners.set(sessionId, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners?.delete(listener);
			if (listeners?.size === 0) this.#listeners.delete(sessionId);
		};
	}

	/** Clear only the parts that were successfully sent and have not since been replaced or edited. */
	clearSent(sessionId: string, sent: DraftSnapshot): void {
		const draft = this.#state(sessionId);
		let changed = false;
		if (draft.text === sent.text && draft.text.length > 0) {
			draft.text = "";
			changed = true;
		}
		const sentReferences = new Set(sent.references.map(reference => reference.id));
		const references = draft.references.filter(reference => !sentReferences.has(reference.id));
		if (references.length !== draft.references.length) {
			draft.references = references;
			changed = true;
		}
		const sentImages = new Map(sent.images.map(image => [image.id, image.bytes] as const));
		const images = draft.images.filter(image => sentImages.get(image.id) !== image.bytes);
		if (images.length !== draft.images.length) {
			draft.images = images;
			changed = true;
		}
		const sentTextFiles = new Map(sent.textFiles.map(file => [file.id, file] as const));
		const textFiles = draft.textFiles.filter(file => {
			const sentFile = sentTextFiles.get(file.id);
			return (
				!sentFile ||
				sentFile.name !== file.name ||
				sentFile.content !== file.content ||
				sentFile.sizeBytes !== file.sizeBytes
			);
		});
		if (textFiles.length !== draft.textFiles.length) {
			draft.textFiles = textFiles;
			changed = true;
		}
		if (changed) this.#changed(sessionId, draft);
	}

	clear(sessionId: string): void {
		const draft = this.#state(sessionId);
		if (!draft.text && draft.references.length === 0 && draft.images.length === 0 && draft.textFiles.length === 0) return;
		this.#empty(draft);
		this.#changed(sessionId, draft);
	}

	#state(sessionId: string): DraftState {
		let draft = this.#drafts.get(sessionId);
		if (!draft) {
			draft = { text: "", references: [], images: [], textFiles: [] };
			this.#drafts.set(sessionId, draft);
		}
		return draft;
	}

	#empty(draft: DraftState): void {
		draft.text = "";
		draft.references = [];
		draft.images = [];
		draft.textFiles = [];
	}

	#changed(sessionId: string, draft: DraftState): void {
		const snapshot = this.getSnapshot(sessionId);
		for (const listener of this.#listeners.get(sessionId) ?? []) listener(snapshot);
	}
}
