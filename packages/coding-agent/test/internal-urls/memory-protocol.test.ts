import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter, type ResolveContext, sessionResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getMemoryRoot, memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getAgentDir, getMemoriesDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

function reset(): void {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
}

beforeEach(reset);
afterEach(reset);

function registerLocal(cwd: string, id: string, promptPresetMemory?: string): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "main",
		sessionFile: null,
		session: {
			sessionManager: { getCwd: () => cwd, getSessionId: () => id },
			promptPresetMemory,
			settings: Settings.isolated({ "memory.backend": "local" }),
		} as unknown as AgentSession,
	});
}

async function withAgentDir(fn: (root: string, agentDir: string) => Promise<void>): Promise<void> {
	const temp = TempDir.createSync("memory-protocol-");
	const previous = getAgentDir();
	const agentDir = temp.join("agent");
	setAgentDir(agentDir);
	try {
		await fn(temp.path(), agentDir);
	} finally {
		setAgentDir(previous);
		temp.removeSync();
	}
}

function memorySessionContext(cwd: string, memoryAgentDir?: string, promptPresetMemory?: string): ResolveContext {
	const session = {
		cwd,
		settings: Settings.isolated({ "memory.backend": "local" }),
		getSessionFile: () => null,
		getAgentSession: () =>
			({ imagineModeEnabled: true, memoryAgentDir, promptPresetMemory }) as unknown as AgentSessionHandle,
	} as unknown as ToolSession;
	return sessionResolveContext(session);
}

describe("MemoryProtocolHandler", () => {
	it("keeps memory URLs unavailable when the caller turns memory off", async () => {
		const settings = Settings.isolated({ "memory.backend": "off" });
		await expect(InternalUrlRouter.instance().resolve("memory://root", { settings })).rejects.toThrow(
			"Unknown protocol: memory://",
		);
	});

	it("reads the global and caller-scoped project Markdown documents", async () => {
		await withAgentDir(async (root, agentDir) => {
			const cwd = path.join(root, "project");
			const projectPath = memoryDocumentPath(agentDir, cwd, "project");
			await Bun.write(path.join(getMemoriesDir(agentDir), "global.md"), "Global note.");
			await Bun.write(projectPath, "Project note.");

			const router = InternalUrlRouter.instance();
			expect((await router.resolve("memory://global")).content).toBe("Global note.");
			expect((await router.resolve("memory://root", { cwd })).content).toBe("Project note.");
			expect((await router.resolve(`memory://root/${path.basename(projectPath)}`, { cwd })).content).toBe(
				"Project note.",
			);
		});
	});

	it("resolves memory://global against the caller's selected named global document", async () => {
		await withAgentDir(async (root, agentDir) => {
			const cwd = path.join(root, "project");
			const whalePath = memoryDocumentPath(agentDir, cwd, "global", "whale");
			const defaultPath = memoryDocumentPath(agentDir, cwd, "global");
			await Bun.write(whalePath, "Whale-only memory.");
			await Bun.write(defaultPath, "Default global memory.");
			const context = memorySessionContext(cwd, agentDir, "whale");
			const router = InternalUrlRouter.instance();
			expect(router.locateSync("memory://global", context)).toBe(whalePath);
			expect((await router.resolve("memory://global", context)).content).toBe("Whale-only memory.");
			expect((await router.resolve(`memory://global/${path.basename(whalePath)}`, context)).content).toBe(
				"Whale-only memory.",
			);
			await expect(router.resolve(`memory://global/${path.basename(defaultPath)}`, context)).rejects.toThrow(
				"only exposes",
			);
			expect((await router.resolve("memory://global")).content).toBe("Default global memory.");
		});
	});

	it("keeps legacy project files addressable without deleting them during the document redesign", async () => {
		await withAgentDir(async (root, agentDir) => {
			const cwd = path.join(root, "project");
			const projectRoot = getMemoryRoot(agentDir, cwd);
			await Bun.write(path.join(projectRoot, "MEMORY.md"), "Old memory.");
			await Bun.write(path.join(projectRoot, "learned.md"), "Old lesson.");
			registerLocal(cwd, "legacy-reader");

			const router = InternalUrlRouter.instance();
			expect((await router.resolve("memory://root/MEMORY.md", { cwd })).content).toBe("Old memory.");
			expect((await router.resolve("memory://root/learned.md", { cwd })).content).toBe("Old lesson.");
		});
	});

	it("uses the exact calling project rather than another registered session", async () => {
		await withAgentDir(async (root, agentDir) => {
			const first = path.join(root, "first");
			const second = path.join(root, "second");
			await Bun.write(memoryDocumentPath(agentDir, first, "project"), "first project");
			await Bun.write(memoryDocumentPath(agentDir, second, "project"), "second project");
			registerLocal(first, "first");
			registerLocal(second, "second");

			const resource = await InternalUrlRouter.instance().resolve("memory://root", { cwd: second });
			expect(resource.content).toBe("second project");
			expect(resource.sourcePath).toBe(await fs.realpath(memoryDocumentPath(agentDir, second, "project")));
		});
	});

	it("isolates colliding legacy root encodings with a cwd-hashed document path", async () => {
		await withAgentDir(async (root, agentDir) => {
			const first = path.join(root, "a-b", "c");
			const second = path.join(root, "a", "b-c");
			expect(getMemoryRoot(agentDir, first)).toBe(getMemoryRoot(agentDir, second));
			const firstDocument = memoryDocumentPath(agentDir, first, "project");
			const secondDocument = memoryDocumentPath(agentDir, second, "project");
			expect(firstDocument).not.toBe(secondDocument);
			expect(path.basename(firstDocument).toLowerCase()).not.toBe("memory.md");
			await Bun.write(firstDocument, "first colliding project");
			await Bun.write(secondDocument, "second colliding project");
			registerLocal(first, "first-collision");
			registerLocal(second, "second-collision");

			const resource = await InternalUrlRouter.instance().resolve("memory://root", { cwd: second });
			expect(resource.content).toBe("second colliding project");
			expect(resource.sourcePath).toBe(await fs.realpath(secondDocument));
		});
	});

	it("indexes stored project memories only while Imagine mode is active", async () => {
		await withAgentDir(async (root, agentDir) => {
			const first = path.join(root, "one", "shared");
			const second = path.join(root, "two", "shared");
			const firstDocument = memoryDocumentPath(agentDir, first, "project");
			const secondDocument = memoryDocumentPath(agentDir, second, "project");
			const credential = "ABcd1234EFgh5678";
			await Bun.write(
				firstDocument,
				`# Project memory\n\n## First topic\n\n### Stable preference\n\nRemember token_${credential} for later.`,
			);
			await Bun.write(secondDocument, "# Second topic\n\nSecond project private detail.");
			registerLocal(first, "first-shared");

			let imagine = false;
			let secondImagine = true;
			const router = InternalUrlRouter.instance();
			const context = {
				cwd: first,
				settings: Settings.isolated({ "memory.backend": "local" }),
				isImagineMode: () => imagine,
			};
			const secondContext = {
				cwd: second,
				settings: Settings.isolated({ "memory.backend": "local" }),
				isImagineMode: () => secondImagine,
			};
			const indexUrl = "memory://projects";
			await expect(router.resolve(indexUrl, context)).rejects.toThrow("only available in Imagine mode");
			expect((await router.resolve(indexUrl, secondContext)).content).toContain(
				path.basename(getMemoryRoot(agentDir, second)).slice(2, -2),
			);
			expect((await router.resolve("memory://root", context)).content).toBe(
				"# Project memory\n\n## First topic\n\n### Stable preference\n\nRemember token_ABcd1234EFgh5678 for later.",
			);

			imagine = true;
			const index = await router.resolve(indexUrl, context);
			const indexText = index.content.toString();
			expect(indexText).toContain(path.basename(getMemoryRoot(agentDir, first)).slice(2, -2));
			expect(indexText).toContain(path.basename(getMemoryRoot(agentDir, second)).slice(2, -2));
			expect(indexText).toContain("First topic");
			expect(indexText).toContain("Stable preference");
			expect(indexText).not.toContain("Project memory");
			expect(indexText).toContain("Second topic");
			expect(indexText).not.toContain("private detail");
			expect(indexText).not.toContain(credential);
			const uriFor = (topic: string) =>
				indexText
					.split("\n")
					.find(line => line.includes(topic))
					?.match(/memory:\/\/projects\/([^\s]+)/)?.[1];
			const firstId = uriFor("First topic");
			const secondId = uriFor("Second topic");
			expect(firstId).toBeDefined();
			expect(secondId).toBeDefined();
			expect(firstId).not.toBe(secondId);
			const firstMemory = await router.resolve(`memory://projects/${firstId}`, context);
			const secondMemory = await router.resolve(`memory://projects/${secondId}`, context);
			expect(firstMemory.content).toContain("First topic");
			expect(firstMemory.content).not.toContain(credential);
			expect(secondMemory.content).toContain("Second topic");
			expect(secondMemory.content).toContain("private detail");
			await expect(router.resolve("memory://projects/../global.md", context)).rejects.toThrow(
				"Invalid project memory id",
			);
			await expect(
				router.resolve(`memory://projects/${encodeURIComponent("--missing--/0000000")}`, context),
			).rejects.toThrow("Project memory not found");

			imagine = false;
			await expect(router.resolve(`memory://projects/${firstId}`, context)).rejects.toThrow(
				"only available in Imagine mode",
			);
			expect((await router.resolve(`memory://projects/${secondId}`, secondContext)).content).toContain(
				"Second topic",
			);
			secondImagine = false;
			await expect(router.resolve(indexUrl, secondContext)).rejects.toThrow("only available in Imagine mode");
			const offContext = {
				cwd: path.join(root, "off-reader"),
				settings: Settings.isolated({ "memory.backend": "off" }),
				isImagineMode: () => imagine,
			};
			imagine = true;
			await expect(router.resolve(indexUrl, offContext)).rejects.toThrow("Unknown protocol: memory://");
		});
	});

	it("does not index project-memory symlinks or allow an indexed read to escape storage", async () => {
		if (process.platform === "win32") return;
		await withAgentDir(async (root, agentDir) => {
			const cwd = path.join(root, "linked-project");
			const projectRoot = getMemoryRoot(agentDir, cwd);
			const outside = path.join(root, "outside.md");
			await fs.mkdir(projectRoot, { recursive: true });
			await Bun.write(outside, "Outside secret.");
			await fs.symlink(outside, path.join(projectRoot, path.basename(memoryDocumentPath(agentDir, cwd, "project"))));
			const outsideProject = path.join(root, "external-project");
			await fs.mkdir(outsideProject);
			await Bun.write(path.join(outsideProject, "project-memory-1234567.md"), "Outside directory secret.");
			await fs.symlink(outsideProject, path.join(getMemoriesDir(agentDir), "--linked-directory--"));
			registerLocal(cwd, "symlink-reader");

			const router = InternalUrlRouter.instance();
			const context = {
				cwd,
				settings: Settings.isolated({ "memory.backend": "local" }),
				isImagineMode: () => true,
			};
			const index = await router.resolve("memory://projects", context);
			expect(index.content).toBe("No stored local project memories.");
		});
	});

	it("keeps legacy files discoverable through the Imagine project index", async () => {
		await withAgentDir(async (root, agentDir) => {
			const cwd = path.join(root, "legacy-project");
			const projectRoot = getMemoryRoot(agentDir, cwd);
			await Bun.write(path.join(projectRoot, "MEMORY.md"), "Legacy memory.");
			await Bun.write(path.join(projectRoot, "learned.md"), "Legacy lesson.");
			registerLocal(cwd, "legacy-project-reader");
			const router = InternalUrlRouter.instance();
			const context = {
				cwd,
				settings: Settings.isolated({ "memory.backend": "local" }),
				isImagineMode: () => true,
			};

			const index = await router.resolve("memory://projects", context);
			const indexText = index.content.toString();
			expect(indexText).toContain(path.basename(projectRoot).slice(2, -2));
			const id = /memory:\/\/projects\/([^\s]+)/.exec(indexText)?.[1];
			expect(id).toBeDefined();
			const memory = await router.resolve(`memory://projects/${id}`, context);
			expect(memory.content.toString()).toBe("Legacy memory.\n\nLegacy lesson.");
		});
	});

	it("uses each session's configured memory store through the real router", async () => {
		await withAgentDir(async (root, defaultAgentDir) => {
			const privateAgentDir = path.join(root, "private-agent");
			const defaultCwd = path.join(root, "default-project");
			const privateCwd = path.join(root, "private-project");
			await Bun.write(memoryDocumentPath(defaultAgentDir, defaultCwd, "project"), "# Default store topic");
			await Bun.write(memoryDocumentPath(privateAgentDir, privateCwd, "project"), "# Private store topic");
			await Bun.write(path.join(getMemoriesDir(defaultAgentDir), "global.md"), "Default global note");
			await Bun.write(path.join(getMemoriesDir(privateAgentDir), "global.md"), "Private global note");

			const router = InternalUrlRouter.instance();
			const defaultContext = memorySessionContext(defaultCwd, defaultAgentDir);
			const privateContext = memorySessionContext(privateCwd, privateAgentDir);
			expect((await router.resolve("memory://root", defaultContext)).content.toString()).toContain(
				"Default store topic",
			);
			expect((await router.resolve("memory://root", privateContext)).content.toString()).toContain(
				"Private store topic",
			);
			expect((await router.resolve("memory://global", defaultContext)).content.toString()).toBe(
				"Default global note",
			);
			expect((await router.resolve("memory://global", privateContext)).content.toString()).toBe(
				"Private global note",
			);
			const fallbackContext = memorySessionContext(defaultCwd);
			expect((await router.resolve("memory://root", fallbackContext)).content.toString()).toContain(
				"Default store topic",
			);
			expect((await router.resolve("memory://global", fallbackContext)).content.toString()).toBe(
				"Default global note",
			);
			expect(await router.locate("memory://root", privateContext)).toBe(
				await fs.realpath(memoryDocumentPath(privateAgentDir, privateCwd, "project")),
			);
			expect(await router.locate("memory://global", privateContext)).toBe(
				await fs.realpath(path.join(getMemoriesDir(privateAgentDir), "global.md")),
			);
			const defaultIndex = await router.resolve("memory://projects", defaultContext);
			const privateIndex = await router.resolve("memory://projects", privateContext);
			const defaultIndexText = defaultIndex.content.toString();
			const privateIndexText = privateIndex.content.toString();
			expect(defaultIndexText).toContain("Default store topic");
			expect(defaultIndexText).not.toContain("Private store topic");
			expect(privateIndexText).toContain("Private store topic");
			expect(privateIndexText).not.toContain("Default store topic");

			const uriFor = (index: string) => index.match(/memory:\/\/projects\/([^\s]+)/)?.[0];
			const defaultUri = uriFor(defaultIndexText);
			const privateUri = uriFor(privateIndexText);
			expect(defaultUri).toBeDefined();
			expect(privateUri).toBeDefined();
			expect((await router.resolve(defaultUri!, defaultContext)).content.toString()).toContain(
				"Default store topic",
			);
			expect((await router.resolve(privateUri!, privateContext)).content.toString()).toContain(
				"Private store topic",
			);
			await expect(router.resolve(defaultUri!, privateContext)).rejects.toThrow("Project memory not found");
			await expect(router.resolve(privateUri!, defaultContext)).rejects.toThrow("Project memory not found");

			await expect(router.resolve("memory://projects", memorySessionContext(defaultCwd))).rejects.toThrow(
				"Project memory storage is not available for this session",
			);
		});
	});

	it("rejects unknown namespaces, traversal, and paths outside the global document", async () => {
		await withAgentDir(async (root, agentDir) => {
			const cwd = path.join(root, "project");
			await Bun.write(memoryDocumentPath(agentDir, cwd, "project"), "Project document.");
			await Bun.write(path.join(getMemoriesDir(agentDir), "global.md"), "Global document.");
			registerLocal(cwd, "guarded-reader");
			const router = InternalUrlRouter.instance();
			await expect(router.resolve("memory://unknown")).rejects.toThrow(/Unknown memory namespace/);
			await expect(router.resolve("memory://root/../secret.md", { cwd })).rejects.toThrow(
				"Path traversal (..) is not allowed",
			);
			await expect(router.resolve("memory://root/%2E%2E/secret.md", { cwd })).rejects.toThrow(
				"Path traversal (..) is not allowed",
			);
			await expect(router.resolve("memory://global/secret.md")).rejects.toThrow(
				"Global memory only exposes global.md",
			);
		});
	});
});
