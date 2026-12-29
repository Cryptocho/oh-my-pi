import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getMemoriesDir, hashPath, isEnoent } from "@oh-my-pi/pi-utils";
import { redactMemorySecrets } from "../memory-backend/redact";
import type { MemoryChange, MemoryScope } from "./queue";

export const COMPACT_MEMORY_DOCUMENT_CHARS = 24_000;
export const MAX_MEMORY_DOCUMENT_CHARS = 128_000;
export const MAX_MEMORY_OUTPUT_CHARS = 32_000;

const LEGACY_PROJECT_DOCUMENTS = ["MEMORY.md", "learned.md"] as const;
const MAX_LEARNED_MEMORY_CHARS = 2_000;
const MAX_LEARNED_CONTEXT_CHARS = 400;

export interface StoredProjectMemory {
	id: string;
	context: string;
	preview: string;
}

/**
 * Normalize and validate a preset memory name before using it as a document
 * identity. The accepted identifier is safe to place in a filename.
 */
export function normalizeMemoryName(value: string): string {
	const name = value.trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
		throw new TypeError("Memory name must be a safe identifier (letters, numbers, hyphens, or underscores)");
	}
	return name;
}

/** Legacy artifact root; canonical document filenames add a cwd hash to avoid encoded-path collisions. */
export function getMemoryRoot(agentDir: string, cwd: string): string {
	const scopeCwd = process.platform === "win32" ? cwd.toLowerCase() : cwd;
	const encodedCwd = `--${scopeCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return path.resolve(getMemoriesDir(agentDir), encodedCwd);
}

/** Absolute canonical file path; named global scopes use `global-<memoryName>.md`. */
export function memoryDocumentPath(agentDir: string, cwd: string, scope: MemoryScope, memoryName?: string): string {
	if (scope === "global") {
		const filename = memoryName === undefined ? "global.md" : `global-${normalizeMemoryName(memoryName)}.md`;
		return path.resolve(getMemoriesDir(agentDir), filename);
	}
	const absoluteCwd = path.resolve(cwd);
	const normalizedCwd = process.platform === "win32" ? absoluteCwd.toLowerCase() : absoluteCwd;
	return path.join(getMemoryRoot(agentDir, cwd), `project-memory-${hashPath(normalizedCwd)}.md`);
}

/** List stored project memories without visiting project checkouts. */
export async function listStoredProjectMemories(agentDir: string): Promise<StoredProjectMemory[]> {
	const memoriesRoot = await safeStoredDirectory(path.resolve(getMemoriesDir(agentDir)));
	if (!memoriesRoot) return [];

	let directories: string[];
	try {
		directories = await fs.readdir(memoriesRoot);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}

	const result: StoredProjectMemory[] = [];
	for (const directoryName of directories) {
		if (!isProjectDirectoryKey(directoryName)) continue;
		const projectRoot = await safeStoredDirectory(path.join(memoriesRoot, directoryName));
		if (!projectRoot) continue;

		let filenames: string[];
		try {
			filenames = await fs.readdir(projectRoot);
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		let hasCanonicalDocument = false;
		for (const name of filenames.filter(isCanonicalProjectDocument)) {
			const content = await readStoredFile(projectRoot, name, true);
			if (content === undefined) continue;
			hasCanonicalDocument = true;
			const location = directoryName.slice(2, -2);
			result.push({
				id: `${directoryName}/${name.slice("project-memory-".length, -".md".length).toLowerCase()}`,
				context: safeIndexText(location, 120),
				preview: memoryPreview(redactMemorySecrets(content)),
			});
		}
		if (hasCanonicalDocument) continue;
		const legacy = await readLegacyProjectMemory(projectRoot, true);
		if (!legacy) continue;
		const location = directoryName.slice(2, -2);
		result.push({
			id: `${directoryName}/legacy`,
			context: safeIndexText(location, 120),
			preview: memoryPreview(legacy),
		});
	}
	return result.sort((a, b) => a.context.localeCompare(b.context));
}

/** Read an indexed project memory by its directory key and whitelisted document name. */
export async function readStoredProjectMemory(agentDir: string, id: string): Promise<string | undefined> {
	const [directoryName, documentName, ...extra] = id.split("/");
	if (extra.length > 0 || !directoryName || !documentName || !isProjectDirectoryKey(directoryName)) return undefined;
	const memoriesRoot = await safeStoredDirectory(path.resolve(getMemoriesDir(agentDir)));
	if (!memoriesRoot) return undefined;
	const projectRoot = await safeStoredDirectory(path.join(memoriesRoot, directoryName));
	if (!projectRoot) return undefined;

	if (documentName === "legacy") {
		return readLegacyProjectMemory(projectRoot);
	}
	if (!/^[a-f0-9]{7}$/.test(documentName)) return undefined;
	const canonicalName = `project-memory-${documentName}.md`;
	const document = await readStoredFile(projectRoot, canonicalName);
	return document === undefined ? undefined : redactMemorySecrets(document);
}

function isProjectDirectoryKey(value: string): boolean {
	return value.startsWith("--") && value.endsWith("--") && !/[\\/]/.test(value);
}

function isCanonicalProjectDocument(value: string): boolean {
	return /^project-memory-[a-f0-9]{7}\.md$/i.test(value);
}

async function safeStoredDirectory(directoryPath: string): Promise<string | undefined> {
	try {
		const info = await fs.lstat(directoryPath);
		return info.isDirectory() ? directoryPath : undefined;
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

async function readStoredFile(root: string, name: string, preview = false): Promise<string | undefined> {
	try {
		const candidate = path.join(root, name);
		if (!(await fs.lstat(candidate)).isFile()) return undefined;
		return preview ? await Bun.file(candidate).slice(0, 4096).text() : await Bun.file(candidate).text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

async function readLegacyProjectMemory(projectRoot: string, preview = false): Promise<string | undefined> {
	const contents: string[] = [];
	for (const filename of LEGACY_PROJECT_DOCUMENTS) {
		const raw = await readStoredFile(projectRoot, filename, preview);
		if (raw === undefined) continue;
		const cleaned = cleanLegacyMemory(filename, raw);
		if (cleaned) contents.push(cleaned);
	}
	return contents.length > 0 ? contents.join("\n\n") : undefined;
}

function cleanLegacyMemory(filename: string, content: string): string | undefined {
	const text = content.trim();
	if (!text) return undefined;
	return filename === "learned.md"
		? text
				.split("\n")
				.map(line => redactMemorySecrets(neutralizeInjection(line)))
				.join("\n")
		: redactMemorySecrets(text);
}

function memoryPreview(content: string): string {
	const lines = content.split(/\r?\n/);
	const topics = lines
		.filter(line => /^#{1,3}\s+\S/.test(line))
		.map(line => line.replace(/^#{1,6}\s*/, "").trim())
		.filter(topic => !/^(?:长期记忆|项目记忆|project memory|global memory|memory)$/i.test(topic))
		.slice(0, 3);
	const representative = topics.join(" · ") || lines.find(line => line.trim());
	return representative ? safeIndexText(representative, 180) : "No readable text";
}

function safeIndexText(value: string, maxChars: number): string {
	return boundChars(neutralizeInjection(value), maxChars);
}

/**
 * Read one canonical document, falling back to preserved project-era files only
 * when the new project document does not exist. An empty new file is a valid
 * reset marker and therefore suppresses legacy fallback.
 */
export async function readMemoryDocument(
	agentDir: string,
	cwd: string,
	scope: MemoryScope,
	memoryName?: string,
): Promise<string> {
	const documentPath = memoryDocumentPath(agentDir, cwd, scope, memoryName);
	try {
		return redactMemorySecrets(await Bun.file(documentPath).text());
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}

	if (scope === "global") return "";

	const legacy: string[] = [];
	for (const filename of LEGACY_PROJECT_DOCUMENTS) {
		try {
			const text = await Bun.file(path.join(getMemoryRoot(agentDir, cwd), filename)).text();
			const cleaned = cleanLegacyMemory(filename, text);
			if (cleaned) legacy.push(cleaned);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	return legacy.join("\n\n");
}

/**
 * Sanitize one incoming learned change before it reaches the durable queue.
 * Delimiters are neutralized before secret redaction so stripping cannot
 * reassemble a credential that the redactor would otherwise recognize.
 */
export function sanitizeMemoryChange(change: MemoryChange): MemoryChange {
	const memory = normalizeLearnedText(change.memory, MAX_LEARNED_MEMORY_CHARS);
	const context = change.context ? normalizeLearnedText(change.context, MAX_LEARNED_CONTEXT_CHARS) : "";
	return { memory, ...(context ? { context } : {}) };
}

function normalizeLearnedText(text: string, maxChars: number): string {
	return boundChars(redactMemorySecrets(neutralizeInjection(text)).trim(), maxChars);
}

function neutralizeInjection(text: string): string {
	return text
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/[<>`]/g, "")
		.replace(/~{2,}/g, "~")
		.replace(/\s+/g, " ")
		.trim();
}

function boundChars(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const sliced = text.slice(0, maxChars);
	return /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
}
