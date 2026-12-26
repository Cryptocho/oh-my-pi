/**
 * Package-boundary containment for managed skill directories.
 *
 * A managed skill resource may only be read when its filesystem-resolved path
 * stays within the filesystem-resolved package root. These helpers resolve
 * paths WITHOUT reading them, so callers can prove containment before any
 * read touches content outside the package.
 */
import * as fs from "node:fs";
import { pathIsWithinLexical } from "@oh-my-pi/pi-utils";

/** Resolve symlinks and equivalents; `null` when the path is missing or unresolvable. */
export async function realpathIfExists(p: string): Promise<string | null> {
	try {
		return await fs.promises.realpath(p);
	} catch {
		return null;
	}
}

export type ContainedPathResolution =
	| { status: "missing" }
	| { status: "outside" }
	| { status: "ok"; realPath: string };

/**
 * Resolve a fixed package path WITHOUT reading it: symlinks are resolved
 * first, and a path escaping the package root is rejected before any I/O
 * could consume outside content.
 */
export async function resolveContainedPath(realBase: string, target: string): Promise<ContainedPathResolution> {
	if (!pathIsWithinLexical(realBase, target)) return { status: "outside" };
	const real = await realpathIfExists(target);
	if (real === null) return { status: "missing" };
	return pathIsWithinLexical(realBase, real) ? { status: "ok", realPath: real } : { status: "outside" };
}

/**
 * Sync variant of {@link resolveContainedPath} for synchronous callsites
 * (bash `skill://` expansion).
 */
export function resolveContainedPathSync(realBase: string, target: string): ContainedPathResolution {
	if (!pathIsWithinLexical(realBase, target)) return { status: "outside" };
	let real: string | null;
	try {
		real = fs.realpathSync(target);
	} catch {
		real = null;
	}
	if (real === null) return { status: "missing" };
	return pathIsWithinLexical(realBase, real) ? { status: "ok", realPath: real } : { status: "outside" };
}
