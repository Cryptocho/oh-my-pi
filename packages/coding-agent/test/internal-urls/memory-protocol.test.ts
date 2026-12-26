import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getMemoryRoot, memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getAgentDir, getMemoriesDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

function reset(): void {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
}

beforeEach(reset);
afterEach(reset);

function registerLocal(cwd: string, id: string): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "main",
		sessionFile: null,
		session: {
			sessionManager: { getCwd: () => cwd, getSessionId: () => id },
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
