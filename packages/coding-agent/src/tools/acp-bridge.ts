/** Routes file writes through an ACP client's `fs.writeTextFile` so open editor buffers update; OMP artifacts stay on disk. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { InternalUrlRouter } from "../internal-urls";
import { sessionResolveContext } from "../internal-urls/context";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

/** Canonicalize an existing path or a missing tail under its deepest existing ancestor. */
async function canonicalWritePath(absolutePath: string): Promise<string | undefined> {
	const tail: string[] = [];
	for (let current = absolutePath; ; current = path.dirname(current)) {
		try {
			return path.join(await fs.realpath(current), ...tail);
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return undefined;
		}
		try {
			await fs.lstat(current);
			return undefined;
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return undefined;
		}
		if (path.dirname(current) === current) return undefined;
		tail.unshift(path.basename(current));
	}
}

/** Keep session-local artifact paths on disk; route ordinary editor files through the ACP bridge. */
export async function shouldRouteWriteThroughBridge(
	session: ToolSession,
	requestedPath: string,
	absolutePath: string,
): Promise<boolean> {
	const router = InternalUrlRouter.instance();
	if (router.canHandle(requestedPath)) return false;
	const target = await canonicalWritePath(path.resolve(absolutePath));
	if (target === undefined) return true;
	for (const root of router.recoveryRoots(sessionResolveContext(session))) {
		const canonicalRoot = await canonicalWritePath(path.resolve(root));
		if (
			canonicalRoot !== undefined &&
			(target === canonicalRoot || target.startsWith(`${canonicalRoot}${path.sep}`))
		) {
			return false;
		}
	}
	return true;
}

/** A bridge write's content read back from disk: clients may reformat it, so derive tags from `text`. */
export interface BridgeWriteResult {
	/** Content actually present on disk immediately after the bridge write. */
	text: string;
	/** `true` when `text` differs from the content the tool asked to write. */
	driftedFromRequest: boolean;
}

/**
 * Route a file write through the ACP client bridge and bump the session's mutation version.
 * `undefined` when the bridge is unavailable or the path must not
 * use it: the caller falls back to writing directly.
 */
export async function routeWriteThroughBridge(
	session: ToolSession,
	requestedPath: string,
	absolutePath: string,
	content: string,
	signal?: AbortSignal,
): Promise<BridgeWriteResult | undefined> {
	const bridge = session.getClientBridge?.();
	if (!bridge?.capabilities.writeTextFile || !bridge.writeTextFile) return undefined;
	if (!(await shouldRouteWriteThroughBridge(session, requestedPath, absolutePath))) return undefined;

	// The pre-image tells a client that never persisted the write apart from a client-side reformat.
	const file = Bun.file(absolutePath);
	const existed = await file.exists();
	const preImage = existed ? await file.text().catch(() => undefined) : undefined;
	// ACP has no cancellation for fs writes: refuse to start after abort, never race a started one.
	signal?.throwIfAborted();
	try {
		await bridge.writeTextFile({ path: absolutePath, content });
	} catch (error) {
		throw new ToolError(error instanceof Error ? error.message : String(error));
	}
	// Best effort: a client may ack before its async formatter settles, and an unreadable file
	// falls back to trusting `content` rather than failing a reported-successful write.
	const actualText = await Bun.file(absolutePath)
		.text()
		.catch(() => content);
	if (preImage !== undefined && actualText === preImage && actualText !== content) {
		throw new ToolError(
			`write through the editor appeared successful but file content did not change on disk: ${requestedPath}`,
		);
	}
	return { text: actualText, driftedFromRequest: actualText !== content };
}
