import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { assertBunCanImport } from "@oh-my-pi/pi-coding-agent/extensibility/module-path";
import { useFixtureDirs } from "../helpers/tcodingagen27";

const LIMIT =
	'Bun cannot load a module from a path that contains "?". Move the files to a directory whose path has no "?".';
const DEFAULT_MODULE = "export default function () {}\n";
const mkdtemp = useFixtureDirs("omp-module-path-q-");

/** A real root holding a `q?x` directory and a `?`-free link to it. */
async function makeRoot(files: Record<string, string> = {}) {
	const root = await fs.realpath(await mkdtemp());
	const questionDir = path.join(root, "q?x");
	await fs.mkdir(questionDir);
	for (const rel in files) {
		const file = path.join(questionDir, rel);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, files[rel]);
	}
	const link = path.join(root, "plain-link");
	await fs.symlink(questionDir, link);
	return { root, questionDir, link };
}

function message(modulePath: string, realPath = modulePath): string {
	const via = realPath === modulePath ? "" : ` (its real path ${realPath})`;
	return `Cannot load ${modulePath}${via}: ${LIMIT}`;
}

/** Runs `source` in a fresh Bun process from the package dir; returns its trimmed stdout. */
async function runProbe(source: string, env: Record<string, string>): Promise<string> {
	const child = Bun.spawn([process.execPath, "-e", source], {
		cwd: path.join(import.meta.dir, "../.."),
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(code, stderr).toBe(0);
	return stdout.trim();
}

// Windows file names cannot hold `?`.
describe.skipIf(process.platform === "win32")("a module under a path that contains ?", () => {
	it("refuses a direct path and a ?-free symbolic link", async () => {
		const { questionDir, link } = await makeRoot({ "index.ts": DEFAULT_MODULE });
		const entry = path.join(questionDir, "index.ts");
		await expect(assertBunCanImport(entry)).rejects.toThrow(message(entry));
		await expect(assertBunCanImport(path.join(link, "index.ts"))).rejects.toThrow(
			message(path.join(link, "index.ts"), entry),
		);
	});

	it("is reported when loading the retained custom share script", async () => {
		const { questionDir } = await makeRoot({ "agent/share.ts": DEFAULT_MODULE });
		const probe = [
			'import { loadCustomShare } from "@oh-my-pi/pi-coding-agent/export/custom-share";',
			"try { await loadCustomShare(); console.log('loaded'); }",
			"catch (error) { console.log(error instanceof Error ? error.message : String(error)); }",
		].join("\n");
		expect(await runProbe(probe, { PI_CODING_AGENT_DIR: path.join(questionDir, "agent") })).toBe(
			`Failed to load share script: ${message(path.join(questionDir, "agent/share.ts"))}`,
		);
	}, 60_000);
});

describe("a module under a path with no ?", () => {
	it("passes the check, also for a path that does not exist", async () => {
		const root = await fs.realpath(await mkdtemp({ "#%' x/index.ts": DEFAULT_MODULE }));
		await assertBunCanImport(path.join(root, "#%' x/index.ts"));
		await assertBunCanImport(path.join(root, "missing/index.ts"));
	});

	// The `?` of the `\\?\` prefix is not part of the path Bun reads.
	it.skipIf(process.platform !== "win32")("passes a Windows extended-length path", async () => {
		const root = await fs.realpath(await mkdtemp({ "ext/index.ts": DEFAULT_MODULE }));
		await assertBunCanImport(`\\\\?\\${path.join(root, "ext", "index.ts")}`);
	});
});
