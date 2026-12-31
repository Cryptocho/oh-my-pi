import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSession, AgentSessionEvent } from "../src/session/agent-session";
import type { SessionEntry } from "../src/session/session-entries";
import { createRemoteDesktopHost, type RemoteSessionUi } from "../src/remote/session-host";
import type {
	RemoteActionAuthorization,
	RemoteActor,
	RemoteBtwTopic,
	RemoteFile,
	RemoteSessionProjection,
} from "../src/remote/protocol";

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
		subscribe: () => () => undefined,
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
	test("does not append out-of-window live tool results after the current turn and keeps them in history", async () => {
		const readCall = {
			role: "assistant",
			content: [{ type: "toolCall", id: "old-read", name: "read", arguments: { path: "review.png" } }],
			timestamp: 1,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const readResult = {
			role: "toolResult",
			toolCallId: "old-read",
			toolName: "read",
			content: [{ type: "text", text: "Earlier image review result" }],
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage;
		const entries: SessionEntry[] = [];
		let parentId: string | null = null;
		const append = (id: string, message: AgentMessage) => {
			entries.push({
				type: "message",
				id,
				parentId,
				timestamp: new Date(entries.length + 1).toISOString(),
				message,
			});
			parentId = id;
		};
		append("old-read-call", readCall);
		append("old-read-result", readResult);
		for (let index = 0; index < 100; index++) {
			append(`recent-${index}`, {
				role: "user",
				content: `Recent transcript row ${index}`,
				timestamp: index + 3,
			} as unknown as AgentMessage);
		}

		const liveAssistant = {
			role: "assistant",
			content: [
				{ type: "text", text: "Current assistant update" },
				{ type: "toolCall", id: "live-wait", name: "wait", arguments: {} },
				{ type: "toolCall", id: "live-read", name: "read", arguments: { path: "current.png" } },
			],
			timestamp: 200,
			stopReason: "toolUse",
		} as unknown as AgentMessage;
		const liveReadResult = {
			role: "toolResult",
			toolCallId: "live-read",
			toolName: "read",
			content: [{ type: "text", text: "Current unpersisted read result" }],
			isError: false,
			timestamp: 201,
		} as unknown as AgentMessage;
		let emit: ((event: AgentSessionEvent) => void) | undefined;
		const session = {
			sessionManager: {
				getSessionId: () => "session-1",
				getCwd: () => "/project",
				getArtifactsDir: () => "/project/.omp/artifacts",
				getBranchView: () => entries,
				getResetStartIndex: () => 0,
				getLatestCompactionIndex: () => -1,
				getEntry: (id: string) => entries.find(entry => entry.id === id),
				branchNavigationRevision: 0,
			},
			messages: [],
			isStreaming: true,
			getGoalModeState: () => undefined,
			agent: {
				state: { messages: [] },
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				peekUndeliveredQueuedMessages: () => [],
			},
			getAvailableModels: () => [],
			getAvailableEffortSelectors: () => [],
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				emit = listener;
				return () => {
					emit = undefined;
				};
			},
		} as unknown as AgentSession;
		const host = createRemoteDesktopHost(session, baseUi());
		const unsubscribe = host.subscribe(() => undefined);
		try {
			emit?.({ type: "message_end", message: readResult } as AgentSessionEvent);
			emit?.({ type: "message_update", message: liveAssistant } as AgentSessionEvent);
			emit?.({
				type: "tool_execution_start",
				toolCallId: "live-wait",
				toolName: "wait",
			} as unknown as AgentSessionEvent);
			emit?.({ type: "message_end", message: liveReadResult } as AgentSessionEvent);

			const snapshot = host.getSnapshot();
			expect(snapshot.blocks.find(block => block.title === "wait")?.state).toBe("running");
			expect(snapshot.blocks.find(block => block.title === "read")?.text).toContain(
				"Current unpersisted read result",
			);
			expect(snapshot.blocks.map(block => JSON.stringify(block)).join("\n")).not.toContain(
				"Earlier image review result",
			);

			const historicalBlocks: RemoteSessionProjection["blocks"] = [];
			let cursor = snapshot.before;
			for (let pageNumber = 0; cursor && pageNumber < 5; pageNumber++) {
				const page = await host.getHistory!(cursor, 50);
				historicalBlocks.push(...page.blocks);
				cursor = page.before;
			}
			expect(historicalBlocks.map(block => block.text).join("\n")).toContain("Earlier image review result");
		} finally {
			unsubscribe();
		}
	});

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

	test("saves owner binary uploads in Downloads with an exclusive collision-safe name and references the final path", async () => {
		await withTempHome(async home => {
			const downloads = path.join(home, "Downloads");
			await fs.mkdir(downloads);
			const original = Buffer.from("existing download");
			await fs.writeFile(path.join(downloads, "资料包.unknown"), original);
			const symlinkTarget = path.join(home, "keep-this-file");
			await fs.writeFile(symlinkTarget, "untouched");
			await fs.symlink(symlinkTarget, path.join(downloads, "资料包 (1).unknown"));

			const binaryBytes = Buffer.from([0x00, 0xff, 0x81, 0x42, 0x10]);
			let prompt: CapturedPrompt | undefined;
			const session = fakeSession(async (kind, content, options) => {
				prompt = { kind, content, options };
			});
			const host = createRemoteDesktopHost(session, baseUi());
			const upload: RemoteFile = {
				mime: "application/octet-stream",
				name: "../资料包.unknown",
				bytes: new Uint8Array(binaryBytes),
			};

			await host.applyAction({ kind: "send", text: "Inspect this file", files: [upload] }, actor, authorization);

			const finalPath = path.join(downloads, "资料包 (2).unknown");
			expect(prompt?.kind).toBe("send");
			expect(await fs.readFile(finalPath)).toEqual(binaryBytes);
			expect(await fs.readFile(path.join(downloads, "资料包.unknown"))).toEqual(original);
			expect(await fs.readFile(symlinkTarget, "utf8")).toBe("untouched");
			expect(await fs.readlink(path.join(downloads, "资料包 (1).unknown"))).toBe(symlinkTarget);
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
			const expectedBytes = Buffer.from([0x00, 0xff, 0x7a, 0x00, 0x03]);
			const upload: RemoteFile = {
				mime: "application/octet-stream",
				name: "shared.unknown",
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
				mime: "application/octet-stream",
				name: "rejected.unknown",
				bytes: new Uint8Array([0x00, 0xff, 0x02, 0x9a]),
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

	test("routes remote BTW topics privately and cancels them when control is revoked", async () => {
		let authorized = true;
		const revocationListeners = new Set<() => void>();
		const scopedAuthorization: RemoteActionAuthorization = {
			isOwner: false,
			isAuthorized: () => authorized,
			onRevoke: listener => {
				revocationListeners.add(listener);
				return () => revocationListeners.delete(listener);
			},
		};
		const topics: RemoteBtwTopic[] = [];
		const startCalls: Array<{ question: string; topicId?: string; images?: unknown[] }> = [];
		const cancelledTopics: string[] = [];
		let topicListener: ((topic: RemoteBtwTopic) => void) | undefined;
		const host = createRemoteDesktopHost(
			fakeSession(async () => undefined),
			baseUi({
				getBtwTopics: topicIds => topics.filter(topic => topicIds.includes(topic.topicId)),
				startBtw: async (question, topicId, _signal, images) => {
					startCalls.push({ question, topicId, images });
					if (!topicId) {
						topics.push({
							topicId: "topic-1",
							title: "Side question",
							status: "running",
							turns: [{ question, answer: "Thinking", status: "running" }],
						});
					}
					return topicId ?? "topic-1";
				},
				cancelBtw: topicId => {
					cancelledTopics.push(topicId);
					return true;
				},
				subscribeBtw: listener => {
					topicListener = listener;
					return () => {
						topicListener = undefined;
					};
				},
			}),
		);
		const unsubscribe = host.subscribe(() => undefined);
		const otherActor = { ...actor, identityId: "other", deviceId: "other" };
		const imageBytes = new Uint8Array([4, 5, 6]);
		await host.applyAction(
			{
				kind: "btw",
				operation: "ask",
				operationId: "question-1",
				question: "What is happening?",
				images: [{ mime: "image/png", bytes: imageBytes }],
			},
			actor,
			scopedAuthorization,
		);
		await new Promise(resolve => setTimeout(resolve, 0));

		expect(startCalls).toEqual([
			{
				question: "What is happening?",
				images: [{ type: "image", mimeType: "image/png", data: Buffer.from([4, 5, 6]).toString("base64") }],
			},
		]);
		expect(host.getPrivateSnapshot?.(actor)).toMatchObject({
			btwTopics: [{ topicId: "topic-1", title: "Side question" }],
			operations: [{ operationId: "question-1", kind: "btw", state: "running", result: { topicId: "topic-1" } }],
		});
		expect(host.getPrivateSnapshot?.(otherActor)).toEqual({});
		await expect(
			host.applyAction(
				{
					kind: "btw",
					operation: "follow_up",
					operationId: "cross-device",
					topicId: "topic-1",
					question: "Another device?",
				},
				otherActor,
				{ ...scopedAuthorization, isAuthorized: () => true },
			),
		).rejects.toThrow("not available on this device");
		await host.applyAction(
			{ kind: "btw", operation: "cancel", operationId: "cross-device-cancel", topicId: "topic-1" },
			otherActor,
			{ ...scopedAuthorization, isAuthorized: () => true },
		);
		expect(cancelledTopics).toEqual([]);
		expect(host.getPrivateSnapshot?.(otherActor).operations).toMatchObject([
			{ operationId: "cross-device-cancel", state: "failed", code: "topic_not_running" },
		]);

		const topic = topics[0]!;
		topic.status = "complete";
		topic.turns[0]!.status = "complete";
		topic.turns[0]!.answer = "The run is waiting for input.";
		topicListener?.(topic);
		expect(host.getPrivateSnapshot?.(actor).operations).toMatchObject([
			{ operationId: "question-1", state: "complete", result: { topicId: "topic-1" } },
		]);

		await host.applyAction(
			{
				kind: "btw",
				operation: "follow_up",
				operationId: "question-2",
				topicId: "topic-1",
				question: "And now?",
			},
			actor,
			scopedAuthorization,
		);
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(startCalls.at(-1)).toMatchObject({ question: "And now?", topicId: "topic-1" });

		authorized = false;
		for (const listener of [...revocationListeners]) listener();
		expect(cancelledTopics).toEqual(["topic-1"]);
		expect(host.getPrivateSnapshot?.(actor)).toEqual({});
		unsubscribe();
	});

	test("refuses remote BTW before calling the UI when control is inactive", async () => {
		let started = false;
		const host = createRemoteDesktopHost(
			fakeSession(async () => undefined),
			baseUi({ startBtw: async () => ((started = true), "topic-1") }),
		);

		await expect(
			host.applyAction({ kind: "btw", operation: "ask", operationId: "question-1", question: "No control" }, actor, {
				...authorization,
				isAuthorized: () => false,
			}),
		).rejects.toThrow("Remote control is no longer active");
		expect(started).toBe(false);
	});
});
