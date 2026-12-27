import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter, sessionResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { shouldRouteWriteThroughBridge } from "@oh-my-pi/pi-coding-agent/tools/acp-bridge";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resolveWritePath } from "../../src/tools/write-path";

let tempDir: TempDir | undefined;

function session(): ToolSession {
	const cwd = tempDir!.path();
	const artifactsDir = path.join(cwd, "artifacts");
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionId: () => "write-path-session",
		getSessionSpawns: () => "*",
		getArtifactsDir: () => artifactsDir,
	} as ToolSession;
}

afterEach(() => {
	InternalUrlRouter.resetForTests();
	tempDir?.removeSync();
	tempDir = undefined;
});

describe("resolveWritePath", () => {
	it("resolves filesystem paths against the session working directory", async () => {
		tempDir = TempDir.createSync("omp-write-path-");
		const target = await resolveWritePath(session(), "src/new.md");

		expect(target).toBe(path.join(tempDir.path(), "src/new.md"));
	});

	it("locates writable internal URLs without imposing a mode-specific path gate", async () => {
		tempDir = TempDir.createSync("omp-write-path-");
		const target = await resolveWritePath(session(), "[local://scratch/note.md#AB12]");

		expect(target).toBe(path.join(tempDir.path(), "artifacts", "local", "scratch", "note.md"));
	});

	it("keeps hashline recovery roots limited to local session artifacts", () => {
		tempDir = TempDir.createSync("omp-write-path-");
		const current = session();
		const roots = InternalUrlRouter.instance().recoveryRoots(sessionResolveContext(current));

		expect(roots).toEqual([path.join(tempDir.path(), "artifacts", "local")]);
	});

	it("keeps local artifact paths off the ACP bridge without blocking ordinary files", async () => {
		tempDir = TempDir.createSync("omp-write-path-");
		const current = session();
		const artifactRoot = path.join(tempDir.path(), "artifacts", "local");
		fs.mkdirSync(artifactRoot, { recursive: true });
		const artifact = path.join(artifactRoot, "note.md");
		const workspaceFile = path.join(tempDir.path(), "src", "note.md");

		expect(await shouldRouteWriteThroughBridge(current, artifact, artifact)).toBe(false);
		expect(await shouldRouteWriteThroughBridge(current, workspaceFile, workspaceFile)).toBe(true);
		expect(await shouldRouteWriteThroughBridge(current, "local://note.md", artifact)).toBe(false);
	});
});
