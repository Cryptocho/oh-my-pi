import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { subsequenceMatch } from "../../../packages/coding-agent/src/autocomplete/tokens";
import { isOsJunkName } from "../../../packages/coding-agent/src/autocomplete/os-junk";
import type {
	ImportedDesktopFile,
	ProjectFilePreview,
	ProjectFileSearchPage,
	ProjectFileSearchResult,
	ProjectFileTarget,
} from "../bridge";

const MAX_PATH_LENGTH = 4096;
const MAX_PREVIEW_BYTES = 1024 * 1024;
const MAX_TARGET_SCAN_BYTES = 64 * 1024 * 1024;
const FILE_READ_CHUNK_BYTES = 64 * 1024;
const MAX_IMPORT_FILES = 12;
const MAX_IMPORT_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 50;
const MAX_SEARCH_ENTRIES = 6000;
const MAX_SEARCH_DEPTH = 12;
const MAX_SEARCH_TIME_MS = 150;
const MAX_DIRECTORY_SUGGESTIONS = 1000;
const SEARCH_INDEX_TTL_MS = 10_000;
const MAX_SEARCH_INDEXES = 32;

const IGNORED_SEARCH_DIRECTORIES = new Set([
	".git",
	".hg",
	".svn",
	"node_modules",
	"dist",
	"build",
	".next",
	".cache",
	"coverage",
	"target",
	"vendor",
]);

const fsConstants = nodeFs.constants;
const searchIndexes = new Map<string, { index?: ProjectFileSearchIndex; pending?: Promise<ProjectFileSearchIndex> }>();

interface ProjectFileSearchIndex {
	entries: ProjectFileSearchResult[];
	truncated: boolean;
	createdAt: number;
}

interface SearchDirectoryEntries {
	entries: ProjectFileSearchResult[];
	truncated: boolean;
}

interface RankedSearchResult {
	result: ProjectFileSearchResult;
	rank: number;
}

export async function resolveProjectTarget(
	projectId: string,
	projectRoot: string,
	rawPath: string,
	line?: number,
	column?: number,
	endLine?: number,
): Promise<ProjectFileTarget> {
	const targetLine = normalizePosition(line, "行号");
	const targetColumn = normalizePosition(column, "列号");
	const targetEndLine = normalizePosition(endLine, "结束行号");
	if (targetEndLine !== undefined && targetLine === undefined) throw new Error("文件链接包含结束行，但没有起始行。");
	if (targetEndLine !== undefined && targetLine !== undefined && targetEndLine < targetLine) {
		throw new Error("文件链接的结束行不能早于起始行。");
	}

	const candidate = resolveCandidatePath(projectRoot, rawPath);
	const filePath = await resolveProjectFileWithoutSymlinks(projectRoot, candidate);

	return {
		projectId,
		relativePath: toProjectRelativePath(projectRoot, filePath),
		...(targetLine === undefined ? {} : { line: targetLine }),
		...(targetColumn === undefined ? {} : { column: targetColumn }),
		...(targetEndLine === undefined ? {} : { endLine: targetEndLine }),
	};
}

export async function readProjectFile(
	projectId: string,
	projectRoot: string,
	rawPath: string,
	targetLine?: number,
): Promise<ProjectFilePreview> {
	const target = await resolveProjectTarget(projectId, projectRoot, rawPath, targetLine);
	const filePath = path.resolve(projectRoot, ...target.relativePath.split("/"));
	let file: fs.FileHandle;
	try {
		file = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
	} catch {
		throw new Error("无法安全打开该项目文件，请确认文件仍可访问。");
	}
	try {
		const stats = await file.stat();
		const start = targetLine === undefined ? 0 : await findLineStart(file, stats.size, targetLine);
		const excerpt = targetLine === undefined
			? await readHead(file, stats.size)
			: await readTargetExcerpt(file, stats.size, start, targetLine);
		if (excerpt.bytes.includes(0)) throw new Error("该文件包含二进制数据，无法作为文本预览。");
		return {
			name: path.posix.basename(target.relativePath),
			content: excerpt.bytes.toString("utf8"),
			truncated: excerpt.startOffset > 0 || excerpt.endOffset < stats.size,
			sizeBytes: stats.size,
			...(targetLine === undefined ? {} : { startLine: excerpt.startLine, targetLine }),
		};
	} finally {
		await file.close();
	}
}

export async function searchProjectFiles(
	projectRoot: string,
	rawQuery: string,
	rawLimit?: number,
): Promise<ProjectFileSearchPage> {
	const query = rawQuery;
	if (query.length > 256) throw new Error("文件搜索最多支持 256 个字符，请缩短关键词。");
	const limit = normalizeSearchLimit(rawLimit);
	if (!query.trim()) return listDirectorySuggestions(projectRoot, "", "", limit);

	const exact = query.endsWith("/") || query.endsWith("\\")
		? undefined
		: await findExactProjectEntry(projectRoot, query);
	if (exact) return { results: [exact], truncated: false };

	const directPrefix = await findDirectPathPrefix(projectRoot, query, limit);
	if (query.includes("/") || query.includes(path.sep)) {
		if (directPrefix.results.length > 0 || directPrefix.truncated) {
			return { results: directPrefix.results, truncated: directPrefix.truncated };
		}
	}

	const index = await getProjectSearchIndex(projectRoot);
	const candidates = new Map<string, ProjectFileSearchResult>();
	for (const result of [...directPrefix.results, ...index.entries]) {
		candidates.set(result.relativePath, result);
	}
	const ranked = rankSearchResults(query, candidates.values());
	const truncated = directPrefix.truncated || index.truncated || ranked.length > limit;
	return { results: ranked.slice(0, limit).map(item => item.result), truncated };
}

async function findExactProjectEntry(
	projectRoot: string,
	query: string,
): Promise<ProjectFileSearchResult | undefined> {
	let candidate: string;
	try {
		candidate = resolveCandidatePath(projectRoot, query);
	} catch {
		return undefined;
	}
	if (!isPathInside(projectRoot, candidate)) return undefined;
	const relativePath = toProjectRelativePath(projectRoot, candidate);
	if (hasIgnoredParentDirectory(relativePath)) return undefined;
	try {
		await resolveProjectFileWithoutSymlinks(projectRoot, candidate);
		return { name: path.posix.basename(relativePath), relativePath, kind: "file" };
	} catch {
		try {
			await resolveProjectDirectoryWithoutSymlinks(projectRoot, candidate);
			if (!relativePath || isIgnoredSearchPath(relativePath, "directory")) return undefined;
			return { name: path.posix.basename(relativePath), relativePath, kind: "directory" };
		} catch {
			return undefined;
		}
	}
}

async function findDirectPathPrefix(
	projectRoot: string,
	query: string,
	limit: number,
): Promise<ProjectFileSearchPage> {
	const separatorIndex = Math.max(query.lastIndexOf("/"), query.lastIndexOf(path.sep));
	const directoryQuery = separatorIndex < 0 ? "" : query.slice(0, separatorIndex);
	const prefix = separatorIndex < 0 ? query : query.slice(separatorIndex + 1);
	return listDirectorySuggestions(projectRoot, directoryQuery, prefix, limit);
}

async function listDirectorySuggestions(
	projectRoot: string,
	directoryQuery: string,
	prefix: string,
	limit: number,
): Promise<ProjectFileSearchPage> {
	let candidate: string;
	try {
		candidate = resolveCandidatePath(projectRoot, directoryQuery || ".");
	} catch {
		return { results: [], truncated: false };
	}
	if (!isPathInside(projectRoot, candidate)) return { results: [], truncated: false };
	const relativeDirectory = toProjectRelativePath(projectRoot, candidate);
	if (isIgnoredSearchPath(relativeDirectory, "directory")) return { results: [], truncated: false };

	let directoryPath: string;
	try {
		directoryPath = await resolveProjectDirectoryWithoutSymlinks(projectRoot, candidate);
	} catch {
		return { results: [], truncated: false };
	}
	const directory = await readSearchDirectory(directoryPath, projectRoot);
	const needle = prefix.toLowerCase();
	const matches = directory.entries.filter(entry => entry.name.toLowerCase().startsWith(needle));
	return {
		results: matches.slice(0, limit),
		truncated: directory.truncated || matches.length > limit,
	};
}

async function readSearchDirectory(directoryPath: string, projectRoot: string): Promise<SearchDirectoryEntries> {
	let handle: nodeFs.Dir;
	try {
		handle = await fs.opendir(directoryPath);
	} catch {
		return { entries: [], truncated: false };
	}

	const entries: ProjectFileSearchResult[] = [];
	let visited = 0;
	let truncated = false;
	try {
		for await (const entry of handle) {
			visited += 1;
			if (visited > MAX_DIRECTORY_SUGGESTIONS) {
				truncated = true;
				break;
			}
			if (isOsJunkName(entry.name)) continue;
			if (entry.isSymbolicLink()) continue;
			if (!entry.isFile() && !entry.isDirectory()) continue;
			if (entry.isDirectory() && IGNORED_SEARCH_DIRECTORIES.has(entry.name.toLowerCase())) continue;
			const absolutePath = path.join(directoryPath, entry.name);
			const relativePath = toProjectRelativePath(projectRoot, absolutePath);
			entries.push({
				name: entry.name,
				relativePath,
				kind: entry.isDirectory() ? "directory" : "file",
			});
		}
	} finally {
		await handle.close().catch(() => {});
	}
	entries.sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN", { numeric: true }));
	return { entries, truncated };
}

async function getProjectSearchIndex(projectRoot: string): Promise<ProjectFileSearchIndex> {
	const cached = searchIndexes.get(projectRoot);
	if (cached?.pending) return cached.pending;
	if (cached?.index && Date.now() - cached.index.createdAt < SEARCH_INDEX_TTL_MS) return cached.index;

	const pending = buildProjectSearchIndex(projectRoot);
	const entry: { index?: ProjectFileSearchIndex; pending?: Promise<ProjectFileSearchIndex> } = {
		index: cached?.index,
		pending,
	};
	searchIndexes.delete(projectRoot);
	searchIndexes.set(projectRoot, entry);
	while (searchIndexes.size > MAX_SEARCH_INDEXES) {
		const oldest = searchIndexes.keys().next().value;
		if (oldest === undefined) break;
		searchIndexes.delete(oldest);
	}

	try {
		const index = await pending;
		if (searchIndexes.get(projectRoot) === entry) searchIndexes.set(projectRoot, { index });
		return index;
	} catch {
		if (searchIndexes.get(projectRoot) === entry) searchIndexes.delete(projectRoot);
		return { entries: [], truncated: true, createdAt: Date.now() };
	}
}

async function buildProjectSearchIndex(projectRoot: string): Promise<ProjectFileSearchIndex> {
	const queue: Array<{ absolutePath: string; relativePath: string; depth: number }> = [
		{ absolutePath: projectRoot, relativePath: "", depth: 0 },
	];
	const entries: ProjectFileSearchResult[] = [];
	const startedAt = Date.now();
	let nextDirectory = 0;
	let visited = 0;
	let truncated = false;

	while (nextDirectory < queue.length) {
		if (visited >= MAX_SEARCH_ENTRIES || Date.now() - startedAt >= MAX_SEARCH_TIME_MS) {
			truncated = true;
			break;
		}
		const directory = queue[nextDirectory];
		nextDirectory += 1;
		if (!directory) break;

		let directoryPath: string;
		try {
			directoryPath = await resolveProjectDirectoryWithoutSymlinks(projectRoot, directory.absolutePath);
		} catch {
			truncated = true;
			continue;
		}
		let handle: nodeFs.Dir;
		try {
			handle = await fs.opendir(directoryPath);
		} catch {
			truncated = true;
			continue;
		}

		try {
			for await (const entry of handle) {
				visited += 1;
				if (isOsJunkName(entry.name)) continue;
				if (entry.isSymbolicLink()) continue;
				const relativePath = directory.relativePath ? `${directory.relativePath}/${entry.name}` : entry.name;
				if (entry.isDirectory()) {
					if (IGNORED_SEARCH_DIRECTORIES.has(entry.name.toLowerCase())) continue;
					entries.push({ name: entry.name, relativePath, kind: "directory" });
					if (directory.depth >= MAX_SEARCH_DEPTH) {
						truncated = true;
						continue;
					}
					queue.push({
						absolutePath: path.join(directoryPath, entry.name),
						relativePath,
						depth: directory.depth + 1,
					});
				} else if (entry.isFile()) {
					entries.push({ name: entry.name, relativePath, kind: "file" });
				}
				if (visited >= MAX_SEARCH_ENTRIES || Date.now() - startedAt >= MAX_SEARCH_TIME_MS) {
					truncated = true;
					break;
				}
			}
		} finally {
			await handle.close().catch(() => {});
		}
	}
	entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath, "zh-Hans-CN", { numeric: true }));
	return { entries, truncated, createdAt: Date.now() };
}

function rankSearchResults(
	query: string,
	results: Iterable<ProjectFileSearchResult>,
): RankedSearchResult[] {
	const needle = query.toLowerCase();
	const ranked: RankedSearchResult[] = [];
	for (const result of results) {
		if (isIgnoredSearchPath(result.relativePath, result.kind)) continue;
		const relativePath = result.relativePath.toLowerCase();
		const name = result.name.toLowerCase();
		let rank: number | undefined;
		if (relativePath === needle) rank = 0;
		else if (name === needle) rank = 1;
		else if (relativePath.startsWith(needle)) rank = 2;
		else if (name.startsWith(needle)) rank = 3;
		else if (relativePath.includes(needle)) rank = 4;
		else if (name.includes(needle)) rank = 5;
		else if (subsequenceMatch(needle, name)) rank = 6;
		else if (subsequenceMatch(needle, relativePath)) rank = 7;
		if (rank !== undefined) ranked.push({ result, rank });
	}
	ranked.sort(
		(left, right) =>
			left.rank - right.rank ||
			left.result.relativePath.localeCompare(right.result.relativePath, "zh-Hans-CN", { numeric: true }),
	);
	return ranked;
}

function hasIgnoredParentDirectory(relativePath: string): boolean {
	return relativePath
		.split("/")
		.filter(Boolean)
		.slice(0, -1)
		.some(part => IGNORED_SEARCH_DIRECTORIES.has(part.toLowerCase()));
}

function isIgnoredSearchPath(relativePath: string, kind: ProjectFileSearchResult["kind"]): boolean {
	const parts = relativePath.split("/").filter(Boolean);
	const directories = kind === "directory" ? parts : parts.slice(0, -1);
	return directories
		.some(part => IGNORED_SEARCH_DIRECTORIES.has(part.toLowerCase()));
}

export async function importSelectedFiles(
	projectId: string | undefined,
	projectRoot: string | undefined,
	selectedPaths: readonly string[],
): Promise<ImportedDesktopFile[]> {
	if (selectedPaths.length > MAX_IMPORT_FILES) {
		throw new Error(`一次最多导入 ${MAX_IMPORT_FILES} 个文件，请减少选择后重试。`);
	}
	if (!projectId && projectRoot) throw new Error("项目导入权限无效，请重新选择项目。");
	if (projectId && !projectRoot) throw new Error("项目导入权限无效，请重新选择项目。");

	const imported: ImportedDesktopFile[] = [];
	let importedBytes = 0;
	for (const rawPath of selectedPaths) {
		const filePath = requireSelectedPath(rawPath);
		const isLexicallyInProject = projectRoot !== undefined && isPathInside(projectRoot, filePath);
		const projectFilePath = isLexicallyInProject && projectRoot
			? await resolveProjectFileWithoutSymlinks(projectRoot, filePath)
			: undefined;
		const importPath = projectFilePath ?? filePath;
		let stats: nodeFs.Stats;
		try {
			stats = await fs.lstat(importPath);
		} catch {
			throw new Error(`所选文件已不存在或无法访问：${path.basename(filePath)}。`);
		}
		if (stats.isSymbolicLink()) throw new Error(`不支持符号链接：${path.basename(filePath)}。请直接选择目标文件。`);
		if (!stats.isFile()) throw new Error(`只能导入普通文件：${path.basename(filePath)}。`);
		const relativePath = projectFilePath && projectRoot
			? toProjectRelativePath(projectRoot, projectFilePath)
			: undefined;
		if (projectFilePath && relativePath && projectId) {
			const header = await readBytes(projectFilePath, 0, Math.min(stats.size, 16));
			const imageMimeType = detectImageMimeType(header);
			if (!imageMimeType) {
				imported.push({
					kind: "reference",
					target: { projectId, relativePath },
					name: path.posix.basename(relativePath),
					sizeBytes: stats.size,
				});
				continue;
			}
		}

		const header = await readBytes(importPath, 0, Math.min(stats.size, 16));
		const imageMimeType = detectImageMimeType(header);
		const maximumBytes = imageMimeType ? MAX_IMAGE_FILE_BYTES : MAX_TEXT_FILE_BYTES;
		if (stats.size > maximumBytes) {
			throw new Error(
				imageMimeType
					? `${path.basename(filePath)} 超过图片上限 8 MiB，请压缩图片后重试。`
					: `${path.basename(filePath)} 超过文本上限 4 MiB，无法作为文件引用导入。`,
			);
		}
		importedBytes += stats.size;
		if (importedBytes > MAX_IMPORT_TOTAL_BYTES) {
			throw new Error("本次导入内容总量超过 24 MiB，请减少文件或压缩图片后重试。");
		}

		const bytes = await readBytes(importPath, 0, stats.size);
		if (imageMimeType) {
			imported.push({
				kind: "image",
				name: path.basename(filePath),
				mimeType: imageMimeType,
				bytes: Uint8Array.from(bytes),
				sizeBytes: bytes.byteLength,
			});
			continue;
		}
		imported.push({
			kind: "text",
			name: path.basename(filePath),
			content: decodeUtf8Text(bytes, path.basename(filePath)),
			sizeBytes: bytes.byteLength,
		});
	}
	return imported;
}

export async function importClipboardImage(blob: Blob): Promise<ImportedDesktopFile | null> {
	if (blob.size === 0) return null;
	if (blob.size > MAX_IMAGE_FILE_BYTES) throw new Error("剪贴板图片超过 8 MiB，请缩小截图后重试。");
	const bytes = new Uint8Array(await blob.arrayBuffer());
	const mimeType = detectImageMimeType(bytes.subarray(0, 16));
	if (!mimeType) throw new Error("剪贴板中没有受支持的图片，请复制截图或图片后重试。");
	return {
		kind: "image",
		name: "clipboard.png",
		mimeType,
		bytes: Uint8Array.from(bytes),
		sizeBytes: bytes.byteLength,
	};
}

function resolveCandidatePath(projectRoot: string, rawPath: string): string {
	if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > MAX_PATH_LENGTH || rawPath.includes("\0")) {
		throw new Error("文件路径无效或过长。");
	}
	return path.resolve(path.isAbsolute(rawPath) ? rawPath : path.join(projectRoot, rawPath));
}

function requireSelectedPath(value: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_LENGTH || value.includes("\0")) {
		throw new Error("所选文件路径无效或过长，请重新选择文件。");
	}
	if (!path.isAbsolute(value)) throw new Error("只能导入由系统文件选择器或拖放提供的文件。");
	return path.resolve(value);
}

function normalizePosition(value: number | undefined, label: string): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isSafeInteger(value) || value < 1) throw new Error(`文件链接${label}无效。`);
	return value;
}

function normalizeSearchLimit(value: number | undefined): number {
	if (value === undefined) return 30;
	if (!Number.isSafeInteger(value) || value < 1) throw new Error("文件搜索结果数量无效。");
	return Math.min(value, MAX_SEARCH_RESULTS);
}

function isPathInside(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function resolveProjectFileWithoutSymlinks(projectRoot: string, candidate: string): Promise<string> {
	if (!isPathInside(projectRoot, candidate)) throw new Error("文件链接必须指向当前项目内的文件。");
	const relativePath = path.relative(projectRoot, candidate);
	if (!relativePath) throw new Error("文件链接目标不是普通文件。");

	let currentPath = projectRoot;
	const parts = relativePath.split(path.sep).filter(Boolean);
	for (const [index, part] of parts.entries()) {
		currentPath = path.join(currentPath, part);
		let stats: nodeFs.Stats;
		try {
			stats = await fs.lstat(currentPath);
		} catch {
			throw new Error("文件链接目标不存在或无法访问，请重新选择项目内的文件。");
		}
		if (stats.isSymbolicLink()) throw new Error("文件链接不能通过符号链接访问文件。");
		const isFinalComponent = index === parts.length - 1;
		if (isFinalComponent ? !stats.isFile() : !stats.isDirectory()) {
			throw new Error(isFinalComponent ? "文件链接目标不是普通文件。" : "文件链接经过非目录路径。");
		}
	}
	return currentPath;
}

async function resolveProjectDirectoryWithoutSymlinks(projectRoot: string, candidate: string): Promise<string> {
	if (!isPathInside(projectRoot, candidate)) throw new Error("目录必须位于当前项目内。");
	let currentPath = projectRoot;
	const parts = path.relative(projectRoot, candidate).split(path.sep).filter(Boolean);
	for (const part of parts) {
		currentPath = path.join(currentPath, part);
		let stats: nodeFs.Stats;
		try {
			stats = await fs.lstat(currentPath);
		} catch {
			throw new Error("项目目录不存在或无法访问。");
		}
		if (stats.isSymbolicLink()) throw new Error("目录不能通过符号链接访问。");
		if (!stats.isDirectory()) throw new Error("所选路径不是普通目录。");
	}
	return currentPath;
}

function toProjectRelativePath(projectRoot: string, absolutePath: string): string {
	return path.relative(projectRoot, absolutePath).split(path.sep).join("/");
}

async function findLineStart(file: fs.FileHandle, sizeBytes: number, targetLine: number): Promise<number> {
	if (targetLine === 1) return 0;
	const scanLimit = Math.min(sizeBytes, MAX_TARGET_SCAN_BYTES);
	const buffer = Buffer.alloc(FILE_READ_CHUNK_BYTES);
	let offset = 0;
	let currentLine = 1;
	while (offset < scanLimit) {
		const length = Math.min(buffer.byteLength, scanLimit - offset);
		const { bytesRead } = await file.read(buffer, 0, length, offset);
		if (bytesRead === 0) break;
		for (let index = 0; index < bytesRead; index += 1) {
			if (buffer[index] !== 0x0a) continue;
			currentLine += 1;
			if (currentLine === targetLine) return offset + index + 1;
		}
		offset += bytesRead;
	}
	if (scanLimit === sizeBytes && currentLine === targetLine) return sizeBytes;
	if (scanLimit < sizeBytes) {
		throw new Error("目标行超过 64 MiB 安全扫描范围，无法定位预览；请在编辑器中打开大文件后定位。");
	}
	throw new Error(`文件没有第 ${targetLine} 行。`);
}

async function readHead(
	file: fs.FileHandle,
	sizeBytes: number,
): Promise<{ bytes: Buffer; startOffset: number; endOffset: number; startLine: number }> {
	const bytes = await readBytes(file, 0, Math.min(sizeBytes, MAX_PREVIEW_BYTES));
	const preview = bytes.byteLength < sizeBytes ? completeUtf8Prefix(bytes) : bytes;
	return { bytes: preview, startOffset: 0, endOffset: preview.byteLength, startLine: 1 };
}

async function readTargetExcerpt(
	file: fs.FileHandle,
	sizeBytes: number,
	targetStart: number,
	targetLine: number,
): Promise<{ bytes: Buffer; startOffset: number; endOffset: number; startLine: number }> {
	const lookBehindStart = Math.max(0, targetStart - Math.floor(MAX_PREVIEW_BYTES / 2));
	let startOffset = 0;
	let startLine = 1;
	if (lookBehindStart > 0) {
		const prefix = await readBytes(file, lookBehindStart, targetStart - lookBehindStart);
		const firstBreak = prefix.indexOf(0x0a);
		if (firstBreak < 0) {
			startOffset = targetStart;
			startLine = targetLine;
		} else {
			startOffset = lookBehindStart + firstBreak + 1;
			let precedingBreaks = 0;
			for (let index = firstBreak + 1; index < prefix.byteLength; index += 1) {
				if (prefix[index] === 0x0a) precedingBreaks += 1;
			}
			startLine = targetLine - precedingBreaks;
		}
	}

	const bytes = await readBytes(file, startOffset, Math.min(sizeBytes - startOffset, MAX_PREVIEW_BYTES));
	const lastBreak = bytes.lastIndexOf(0x0a);
	const targetOffset = targetStart - startOffset;
	const reachesEndOfFile = startOffset + bytes.byteLength >= sizeBytes;
	const trimmed = !reachesEndOfFile && lastBreak >= targetOffset ? bytes.subarray(0, lastBreak + 1) : bytes;
	const safeBytes = reachesEndOfFile ? trimmed : completeUtf8Prefix(trimmed);
	return {
		bytes: Buffer.from(safeBytes),
		startOffset,
		endOffset: startOffset + safeBytes.byteLength,
		startLine,
	};
}

function completeUtf8Prefix(bytes: Buffer): Buffer {
	let suffixStart = bytes.byteLength;
	while (suffixStart > 0 && (bytes[suffixStart - 1]! & 0xc0) === 0x80) suffixStart -= 1;

	const continuationCount = bytes.byteLength - suffixStart;
	const leadIndex = suffixStart === bytes.byteLength ? bytes.byteLength - 1 : suffixStart - 1;
	if (leadIndex < 0) return bytes;
	const lead = bytes[leadIndex]!;
	const expectedBytes =
		lead <= 0x7f ? 1 : lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
	if (expectedBytes < 2) return bytes;

	const availableContinuationBytes = suffixStart === bytes.byteLength ? 0 : continuationCount;
	if (availableContinuationBytes >= expectedBytes - 1) return bytes;
	if (!hasValidUtf8ContinuationPrefix(lead, bytes.subarray(leadIndex + 1))) return bytes;
	return bytes.subarray(0, leadIndex);
}

function hasValidUtf8ContinuationPrefix(lead: number, continuationBytes: Uint8Array): boolean {
	if (continuationBytes.length === 0) return true;
	const second = continuationBytes[0]!;
	if ((second & 0xc0) !== 0x80) return false;
	if (lead === 0xe0 && second < 0xa0) return false;
	if (lead === 0xed && second > 0x9f) return false;
	if (lead === 0xf0 && second < 0x90) return false;
	if (lead === 0xf4 && second > 0x8f) return false;
	return true;
}

async function readBytes(file: fs.FileHandle | string, position: number, length: number): Promise<Buffer> {
	if (length <= 0) return Buffer.alloc(0);
	const handle = typeof file === "string"
		? await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => {
				throw new Error("无法读取所选文件，请确认文件仍可访问。");
			})
		: file;
	const shouldClose = typeof file === "string";
	try {
		const bytes = Buffer.alloc(length);
		const { bytesRead } = await handle.read(bytes, 0, length, position);
		return bytes.subarray(0, bytesRead);
	} finally {
		if (shouldClose) await handle.close();
	}
}

function detectImageMimeType(bytes: Uint8Array): string | undefined {
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length >= 6 && Buffer.from(bytes.subarray(0, 6)).toString("ascii").startsWith("GIF8")) return "image/gif";
	if (
		bytes.length >= 12 &&
		Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" &&
		Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
	return undefined;
}

function decodeUtf8Text(bytes: Buffer, name: string): string {
	for (const byte of bytes) {
		if ((byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d) || byte === 0x7f) {
			throw new Error(`${name} 看起来是二进制文件，无法作为文本导入。`);
		}
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new Error(`${name} 不是 UTF-8 文本，无法安全导入。`);
	}
}
