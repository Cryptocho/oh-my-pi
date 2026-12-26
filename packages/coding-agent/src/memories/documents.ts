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

/** Legacy artifact root; canonical document filenames add a cwd hash to avoid encoded-path collisions. */
export function getMemoryRoot(agentDir: string, cwd: string): string {
	const scopeCwd = process.platform === "win32" ? cwd.toLowerCase() : cwd;
	const encodedCwd = `--${scopeCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return path.resolve(getMemoriesDir(agentDir), encodedCwd);
}

/** Absolute canonical file path used for queue identity and prompt reads. */
export function memoryDocumentPath(agentDir: string, cwd: string, scope: MemoryScope): string {
	if (scope === "global") return path.resolve(getMemoriesDir(agentDir), "global.md");
	const absoluteCwd = path.resolve(cwd);
	const normalizedCwd = process.platform === "win32" ? absoluteCwd.toLowerCase() : absoluteCwd;
	return path.join(getMemoryRoot(agentDir, cwd), `project-memory-${hashPath(normalizedCwd)}.md`);
}

/**
 * Read one canonical document, falling back to preserved project-era files only
 * when the new project document does not exist. An empty new file is a valid
 * reset marker and therefore suppresses legacy fallback.
 */
export async function readMemoryDocument(agentDir: string, cwd: string, scope: MemoryScope): Promise<string> {
	const documentPath = memoryDocumentPath(agentDir, cwd, scope);
	try {
		return redactMemorySecrets(await Bun.file(documentPath).text());
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}

	if (scope === "global") return "";

	const legacy: string[] = [];
	for (const filename of LEGACY_PROJECT_DOCUMENTS) {
		try {
			const text = (await Bun.file(path.join(getMemoryRoot(agentDir, cwd), filename)).text()).trim();
			if (!text) continue;
			if (filename === "learned.md") {
				legacy.push(
					text
						.split("\n")
						.map(line => redactMemorySecrets(neutralizeInjection(line)))
						.join("\n"),
				);
			} else {
				legacy.push(redactMemorySecrets(text));
			}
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
