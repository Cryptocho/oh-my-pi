import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "../src/session/agent-session";
import { createRemoteDesktopHost, type RemoteSessionUi } from "../src/remote/session-host";
import type { RemoteActionAuthorization, RemoteActor, RemoteFile } from "../src/remote/protocol";

const actor: RemoteActor = {
	connectionId: "phone-connection",
	identityId: "phone-identity",
	deviceId: "phone-device",
	name: "Owner",
};

const authorization: RemoteActionAuthorization = {
	isOwner: true,
	isAuthorized: () => true,
	onRevoke: () => () => undefined,
};

interface CapturedPromptOptions {
	onPromptAccepted?: () => void;
	prependMessages?: AgentMessage[];
}

interface CapturedPrompt {
	kind: "send" | "steer" | "queue";
	content: unknown;
	options: CapturedPromptOptions;
}

function fakeSession(
	deliver: (kind: CapturedPrompt["kind"], content: unknown, options: CapturedPromptOptions) => Promise<void>,
	artifactsDir?: string,
): AgentSession {
	return {
		sessionManager: {
			getSessionId: () => "session-1",
			getCwd: () => process.cwd(),
			getArtifactsDir: () => {
				if (artifactsDir === undefined) throw new Error("session artifacts are unavailable");
				return artifactsDir;
			},
			branchNavigationRevision: 0,
		},
		messages: [],
		promptPresetAgentDir: "/missing-prompt-presets",
		sendUserMessage: async (content: unknown, options: CapturedPromptOptions) =>
			await deliver("send", content, options),
		steer: async (content: string, _images: unknown, options: CapturedPromptOptions) =>
			await deliver("steer", content, options),
		followUp: async (content: string, _images: unknown, options: CapturedPromptOptions) =>
			await deliver("queue", content, options),
	} as unknown as AgentSession;
}

function baseUi(overrides: Partial<RemoteSessionUi> = {}): RemoteSessionUi {
	return {
		getAsk: () => undefined,
		answerAsk: () => false,
		getAgents: () => [],
		getTodos: () => [],
		...overrides,
	};
}

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-host-home-"));
	const homedir = spyOn(os, "homedir").mockReturnValue(home);
	try {
		await run(home);
	} finally {
		homedir.mockRestore();
		await fs.rm(home, { recursive: true, force: true });
	}
}

function fileMentionInput(prompt: CapturedPrompt): string {
	return JSON.stringify(prompt.options.prependMessages ?? []);
}

describe("remote session host", () => {
	test("reports send acceptance only after the prompt is admitted", async () => {
		let admitted = false;
		const session = fakeSession(async (_kind, _content, options) => {
			expect(admitted).toBe(false);
			options.onPromptAccepted?.();
		});
		const host = createRemoteDesktopHost(session, baseUi());
		const onAccepted = () => {
			admitted = true;
		};

		await host.applyAction({ kind: "send", text: "Hello" }, actor, authorization, onAccepted);

		expect(admitted).toBe(true);
	});

	test("does not advertise saved-session resume when the UI cannot perform it", async () => {
		const host = createRemoteDesktopHost(
			fakeSession(async () => undefined),
			baseUi(),
		);

		expect(await host.listResumeSessions?.("session-1")).toBeUndefined();
	});

	test("saves owner ZIP uploads in Downloads with an exclusive collision-safe name and references the final path", async () => {
		await withTempHome(async home => {
			const downloads = path.join(home, "Downloads");
			await fs.mkdir(downloads);
			const original = Buffer.from("existing download");
			await fs.writeFile(path.join(downloads, "资料包.zip"), original);
			const symlinkTarget = path.join(home, "keep-this-file");
			await fs.writeFile(symlinkTarget, "untouched");
			await fs.symlink(symlinkTarget, path.join(downloads, "资料包 (1).zip"));

			const zipBytes = Buffer.from("UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==", "base64");
			let prompt: CapturedPrompt | undefined;
			const session = fakeSession(async (kind, content, options) => {
				prompt = { kind, content, options };
			});
			const host = createRemoteDesktopHost(session, baseUi());
			const upload: RemoteFile = {
				mime: "application/zip",
				name: "../资料包.zip",
				bytes: new Uint8Array(zipBytes),
			};

			await host.applyAction({ kind: "send", text: "Inspect this archive", files: [upload] }, actor, authorization);

			const finalPath = path.join(downloads, "资料包 (2).zip");
			expect(prompt?.kind).toBe("send");
			expect(await fs.readFile(finalPath)).toEqual(zipBytes);
			expect(await fs.readFile(path.join(downloads, "资料包.zip"))).toEqual(original);
			expect(await fs.readFile(symlinkTarget, "utf8")).toBe("untouched");
			expect(await fs.readlink(path.join(downloads, "资料包 (1).zip"))).toBe(symlinkTarget);
			expect(fileMentionInput(prompt!)).toContain(finalPath);
			expect(fileMentionInput(prompt!)).toContain("binary");
		});
	});

	test("saves owner steer attachments in Downloads without requiring session artifacts", async () => {
		await withTempHome(async home => {
			let prompt: CapturedPrompt | undefined;
			const session = fakeSession(async (kind, content, options) => {
				prompt = { kind, content, options };
			});
			const host = createRemoteDesktopHost(session, baseUi());
			const upload: RemoteFile = {
				mime: "text/plain",
				name: "notes?.txt",
				bytes: new TextEncoder().encode("steer attachment"),
			};

			await host.applyAction({ kind: "steer", text: "Use this note", files: [upload] }, actor, authorization);

			const finalPath = path.join(home, "Downloads", "notes_.txt");
			expect(prompt?.kind).toBe("steer");
			expect(prompt?.content).toContain("Use this note");
			expect(await fs.readFile(finalPath, "utf8")).toBe("steer attachment");
			expect(fileMentionInput(prompt!)).toContain(finalPath);
		});
	});

	test("keeps collaborator uploads inside session artifacts instead of the owner's Downloads", async () => {
		await withTempHome(async home => {
			const artifactsDir = path.join(home, "session-artifacts");
			let prompt: CapturedPrompt | undefined;
			const session = fakeSession(async (kind, content, options) => {
				prompt = { kind, content, options };
			}, artifactsDir);
			const host = createRemoteDesktopHost(session, baseUi());
			const collaboratorAuthorization = { ...authorization, isOwner: false };
			const expectedBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]);
			const upload: RemoteFile = {
				mime: "application/zip",
				name: "shared.zip",
				bytes: new Uint8Array(expectedBytes),
			};

			await host.applyAction(
				{ kind: "send", text: "Review", files: [upload] },
				{ ...actor, name: "Collaborator" },
				collaboratorAuthorization,
			);

			const uploadDirectory = path.join(artifactsDir, "local", "remote-uploads");
			const [savedName] = await fs.readdir(uploadDirectory);
			expect(savedName).toBeDefined();
			expect(await fs.readFile(path.join(uploadDirectory, savedName!))).toEqual(expectedBytes);
			await expect(fs.stat(path.join(home, "Downloads"))).rejects.toThrow();
			expect(fileMentionInput(prompt!)).toContain(path.join(uploadDirectory, savedName!));
		});
	});

	test("rejects revoked control before writing a file", async () => {
		await withTempHome(async home => {
			const host = createRemoteDesktopHost(
				fakeSession(async () => undefined),
				baseUi(),
			);
			const revokedAuthorization = { ...authorization, isAuthorized: () => false };
			const upload: RemoteFile = {
				mime: "application/zip",
				name: "rejected.zip",
				bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
			};

			await expect(
				host.applyAction({ kind: "send", text: "No", files: [upload] }, actor, revokedAuthorization),
			).rejects.toThrow("Remote control is no longer active");
			await expect(fs.stat(path.join(home, "Downloads"))).rejects.toThrow();
		});
	});

	test("keeps image-only attachment handling independent from generic file saving", async () => {
		await withTempHome(async home => {
			let prompt: CapturedPrompt | undefined;
			const host = createRemoteDesktopHost(
				fakeSession(async (kind, content, options) => {
					prompt = { kind, content, options };
				}),
				baseUi(),
			);

			await host.applyAction(
				{ kind: "send", text: "What is this?", images: [{ mime: "image/png", bytes: new Uint8Array([1, 2, 3]) }] },
				actor,
				authorization,
			);

			expect(prompt?.kind).toBe("send");
			expect(prompt?.content).toEqual([
				{ type: "text", text: "What is this?" },
				{ type: "image", mimeType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") },
			]);
			expect(prompt?.options.prependMessages).toBeUndefined();
			await expect(fs.stat(path.join(home, "Downloads"))).rejects.toThrow();
		});
	});
});
