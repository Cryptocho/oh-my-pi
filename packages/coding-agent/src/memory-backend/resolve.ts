import type { Settings } from "../config/settings";
import { offBackend } from "./off-backend";
import type { MemoryBackend } from "./types";

import { cfgMemoryBackend } from "./settings";

/**
 * Pick the active memory backend for a Settings instance.
 *
 * `memory.backend === "local"` selects Markdown documents with a background
 * editor; `off` selects the no-op backend.
 *
 * `memories.enabled` remains accepted only as a legacy migration input. Once
 * a config is loaded, `memory.backend` is the sole runtime selector.
 */
export async function resolveMemoryBackend(settings: Settings): Promise<MemoryBackend> {
	if (cfgMemoryBackend.get(settings) === "local") {
		return (await import("./local-backend")).localBackend;
	}
	return offBackend;
}
