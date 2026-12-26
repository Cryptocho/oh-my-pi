import { parseLocation } from "@oh-my-pi/pi-tui/text/markdown/location";

export interface ThreadFileTarget {
	path: string;
	line?: number;
	column?: number;
	endLine?: number;
}

export function threadFileHref(target: ThreadFileTarget): string {
	const path = target.path.split("/").map(encodeURIComponent).join("/");
	if (target.line === undefined) return path;
	if (target.column !== undefined) return `${path}:${target.line}:${target.column}`;
	if (target.endLine !== undefined) return `${path}#L${target.line}-L${target.endLine}`;
	return `${path}:${target.line}`;
}

const FILE_EXTENSIONS = new Set([
	"bash",
	"c",
	"cc",
	"cfg",
	"conf",
	"cpp",
	"css",
	"csv",
	"dart",
	"gradle",
	"graphql",
	"gql",
	"go",
	"h",
	"html",
	"htm",
	"hpp",
	"ini",
	"java",
	"js",
	"json",
	"jsx",
	"kt",
	"kts",
	"log",
	"lock",
	"md",
	"markdown",
	"mjs",
	"cjs",
	"php",
	"pl",
	"pm",
	"properties",
	"proto",
	"py",
	"rb",
	"rs",
	"sh",
	"sql",
	"svelte",
	"swift",
	"toml",
	"ts",
	"tsx",
	"txt",
	"vue",
	"xml",
	"yaml",
	"yml",
	"zsh",
]);

function hasKnownExtension(path: string): boolean {
	const extension = /\.([a-z][a-z\d]{0,11})$/i.exec(path)?.[1];
	return extension !== undefined && FILE_EXTENSIONS.has(extension.toLowerCase());
}

function isExplicitExtensionlessFile(path: string): boolean {
	const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
	return name === "readme" || name === "makefile";
}

function decodePath(value: string): string | undefined {
	try {
		return decodeURIComponent(value);
	} catch {
		return undefined;
	}
}

function pathTarget(value: string, lineFragment?: string): ThreadFileTarget | undefined {
	let path = decodePath(value);
	if (!path || /[\u0000-\u001f\u007f]/u.test(path) || path.startsWith("//")) return undefined;
	let line: number | undefined;
	let column: number | undefined;
	let endLine: number | undefined;
	if (lineFragment) {
		const match = /^L(\d+)(?:-L?(\d+))?$/i.exec(lineFragment);
		if (!match) return undefined;
		line = Number(match[1]);
		endLine = match[2] ? Number(match[2]) : undefined;
	} else {
		const explicitRange = /^(.*):L(\d+)(?:-L?(\d+))?$/i.exec(path);
		if (explicitRange) {
			path = explicitRange[1]!;
			line = Number(explicitRange[2]);
			endLine = explicitRange[3] ? Number(explicitRange[3]) : undefined;
		}
		const location = line === undefined ? parseLocation(path) : undefined;
		if (location) {
			path = location.path;
			line = location.line;
			column = location.col;
			endLine = location.endLine;
		} else if (line === undefined) {
			const suffix = /^(.+?):(\d{1,7})(?::(\d{1,7})|[-–](\d{1,7}))?$/u.exec(path);
			if (suffix) {
				path = suffix[1]!;
				line = Number(suffix[2]);
				column = suffix[3] ? Number(suffix[3]) : undefined;
				endLine = suffix[4] ? Number(suffix[4]) : undefined;
			} else if (/:\d+(?::\d+|[-–]\d+)?$/u.test(path)) {
				return undefined;
			}
		}
	}
	if (!path || (!path.includes("/") && !hasKnownExtension(path) && !isExplicitExtensionlessFile(path)))
		return undefined;
	if (/^[a-z][a-z\d+.-]*:/i.test(path)) return undefined;
	if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) return undefined;
	if (column !== undefined && (!Number.isSafeInteger(column) || column < 1)) return undefined;
	if (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < (line ?? 1))) return undefined;
	return {
		path,
		...(line === undefined ? {} : { line }),
		...(column === undefined ? {} : { column }),
		...(endLine === undefined ? {} : { endLine }),
	};
}

/** Resolve only file-like hrefs; the native bridge still confines the target to its project. */
export function parseThreadFileTarget(href: string): ThreadFileTarget | undefined {
	const value = href.trim();
	const explicitLineRange = /:L\d+(?:-L?\d+)?$/i.test(value);
	if (
		!value ||
		/^https?:\/\//i.test(value) ||
		(!explicitLineRange && /^[a-z][a-z\d+.-]*:(?!\d)/i.test(value) && !/^file:/i.test(value))
	)
		return undefined;
	if (/^file:/i.test(value)) {
		try {
			const url = new URL(value);
			if (
				url.protocol !== "file:" ||
				(url.hostname !== "" && url.hostname !== "localhost") ||
				url.username ||
				url.password
			)
				return undefined;
			return pathTarget(url.pathname, url.hash ? url.hash.slice(1) : undefined);
		} catch {
			return undefined;
		}
	}
	const fragment = /^(.*)#(L\d+(?:-L?\d+)?)$/i.exec(value);
	if (fragment) return pathTarget(fragment[1]!, fragment[2]);
	return pathTarget(value);
}

export interface ThreadFileMatch {
	start: number;
	end: number;
	target: ThreadFileTarget;
}

export function isAutolinkableThreadFile(target: ThreadFileTarget): boolean {
	return target.line !== undefined || hasKnownExtension(target.path);
}

const PLAIN_FILE_PATH =
	/(?<![\p{L}\p{N}_.@+~/:])(?:file:\/\/\/[^\s<>"'`]+|\/(?:[\p{L}\p{N}._@+-]+\/)*[\p{L}\p{N}._@+-]+|(?:\.{1,2}\/)?(?:[\p{L}\p{N}._@+-]+\/)*[\p{L}\p{N}._@+-]+)(?:#L\d+(?:-L?\d+)?|:L\d+(?:-L?\d+)?|:\d+(?::\d+|[-–]\d+)?)?/giu;
const UNQUOTED_AT_PATH =
	/@((?:\/|(?:\.{1,2}\/))?[\p{L}\p{N}._@+-]+(?:\/[\p{L}\p{N}._@+-]+)*(?:#L\d+(?:-L?\d+)?|:L\d+(?:-L?\d+)?|:\d+(?::\d+|[-–]\d+)?)?)/gu;

function quotedAtPathMatches(text: string): ThreadFileMatch[] {
	const matches: ThreadFileMatch[] = [];
	const pattern = /@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`)/gu;
	for (const match of text.matchAll(pattern)) {
		const path = match[1] ?? match[2] ?? match[3];
		if (!path) continue;
		const target = parseThreadFileTarget(path);
		if (!target) continue;
		const name = target.path.slice(target.path.lastIndexOf("/") + 1).toLowerCase();
		if (!isAutolinkableThreadFile(target) && name !== "readme" && name !== "makefile") continue;
		matches.push({ start: match.index, end: match.index + match[0].length, target });
	}
	return matches;
}

function unquotedAtPathMatches(text: string): ThreadFileMatch[] {
	const matches: ThreadFileMatch[] = [];
	for (const match of text.matchAll(UNQUOTED_AT_PATH)) {
		const beforeAt = text[match.index - 1];
		if (beforeAt !== undefined && /[\p{L}\p{N}_.@+-]/u.test(beforeAt)) continue;
		const path = match[1]!;
		const target = parseThreadFileTarget(path);
		if (!target) continue;
		const name = target.path.slice(target.path.lastIndexOf("/") + 1).toLowerCase();
		if (!isAutolinkableThreadFile(target) && name !== "readme" && name !== "makefile") continue;
		matches.push({ start: match.index, end: match.index + match[0].length, target });
	}
	return matches;
}

/** File locations in ordinary prose, matching the CLI's `path:line[:column]` convention. */
export function findThreadFileLinks(text: string): ThreadFileMatch[] {
	const atPaths = [...quotedAtPathMatches(text), ...unquotedAtPathMatches(text)].sort(
		(left, right) => left.start - right.start,
	);
	const matches = [...atPaths];
	let quotedIndex = 0;
	for (const match of text.matchAll(PLAIN_FILE_PATH)) {
		const target = parseThreadFileTarget(match[0]);
		while (quotedIndex < atPaths.length && atPaths[quotedIndex]!.end <= match.index) quotedIndex++;
		const quotedPath = atPaths[quotedIndex];
		const overlapsQuotedPath =
			quotedPath !== undefined && match.index < quotedPath.end && match.index + match[0].length > quotedPath.start;
		if (target && isAutolinkableThreadFile(target) && !overlapsQuotedPath) {
			matches.push({ start: match.index, end: match.index + match[0].length, target });
		}
	}
	return matches.sort((left, right) => left.start - right.start);
}

export function isThreadFileHref(href: string): boolean {
	return parseThreadFileTarget(href) !== undefined;
}
