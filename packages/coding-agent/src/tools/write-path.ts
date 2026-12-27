import { InternalUrlRouter } from "../internal-urls";
import { sessionResolveContext } from "../internal-urls/context";
import type { ToolSession } from ".";
import { unwrapHashlineHeaderPath } from "./hashline-header-path";
import { resolveToCwd } from "./path-utils";

/**
 * Resolve a write/edit target (hashline header `[path#TAG]` unwrapped) to its absolute path:
 * internal URLs locate through their scheme handler (entry need not exist; non-local URLs throw),
 * plain paths resolve against the session cwd. `signal` aborts a vault root lookup.
 */
export async function resolveWritePath(
	session: ToolSession,
	targetPath: string,
	signal?: AbortSignal,
): Promise<string> {
	const router = InternalUrlRouter.instance();
	const normalized = router.normalize(unwrapHashlineHeaderPath(targetPath));
	if (router.canHandle(normalized)) {
		return router.requireLocal(normalized, "write", sessionResolveContext(session, { signal }), { create: true });
	}
	return resolveToCwd(normalized, session.cwd);
}
