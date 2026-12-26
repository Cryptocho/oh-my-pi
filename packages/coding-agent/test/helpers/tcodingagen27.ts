import { afterAll } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

export type Files = Record<string, string>;

/** Returns a writer that materializes `files` into a fresh temp dir; every dir is removed after the file's tests. */
export function useFixtureDirs(prefix: string): (files?: Files) => Promise<string> {
	const dirs: string[] = [];
	afterAll(async () => {
		for (const dir of dirs.splice(0)) await removeWithRetries(dir);
	});
	return async (files = {}) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
		dirs.push(dir);
		for (const rel in files) await Bun.write(path.join(dir, rel), files[rel]);
		return dir;
	};
}
