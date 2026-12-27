import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { listStoredProjectMemories, memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories/documents";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { toolCallResponse, useSessionHarness, userMessage } from "./helpers/agent-session-8";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const MODEL = getBundledModel("openai", "gpt-4o-mini");
if (!MODEL) throw new Error("Expected bundled openai/gpt-4o-mini");

describe("AgentSession Imagine mode", () => {
	const harness = useSessionHarness();

	it("injects the static prompt only while enabled, independent of command dispatch", async () => {
		harness.authStorage.keys.setRuntime("openai", "test-key");
		const { session, mock } = harness.create({
			model: MODEL,
			agent: { convertToLlm },
			mock: { responses: [{ content: ["First"] }, { content: ["Second"] }] },
		});

		await session.setImagineMode(true);
		expect(session.imagineModeEnabled).toBe(true);
		await session.prompt("Explore this product idea.");
		expect(JSON.stringify(mock.calls[0]?.context.systemPrompt)).toContain("# Imagine mode");

		await session.setImagineMode(false);
		expect(session.imagineModeEnabled).toBe(false);
		await session.prompt("Now answer normally.");
		expect(JSON.stringify(mock.calls[1]?.context.systemPrompt)).not.toContain("# Imagine mode");
	});

	it("loads project-relative file references from a busy-session steer", async () => {
		harness.authStorage.keys.setRuntime("openai", "test-key");
		const { session, mock } = harness.create({
			model: MODEL,
			agent: { convertToLlm },
			mock: { responses: [{ content: ["First"] }, { content: ["Second"] }] },
		});
		await Bun.write(path.join(session.sessionManager.getCwd(), "~notes.md"), "literal project file contents");
		session.agent.setOnBeforeYield(async () => {
			await session.steer('@"./~notes.md"');
		});

		await session.prompt("Start a turn.");
		await session.waitForIdle();

		expect(
			mock.calls.some(call => JSON.stringify(call.context.messages).includes("literal project file contents")),
		).toBe(true);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("uses the SDK's production read/write tools for live memory gating and same-turn build exit", async () => {
		const kit = new LeanSessionKit("pi-sdk-imagine-", { keys: ["openai"] });
		const originalAgentDir = getAgentDir();
		setAgentDir(path.join(kit.dir.path(), "process-global-agent"));
		try {
			const otherProject = path.join(kit.dir.path(), "other-project");
			const memoryFile = memoryDocumentPath(kit.dir.path(), otherProject, "project");
			await Bun.write(memoryFile, "# Stored project memory\nDistinct synthetic detail.");
			const [stored] = await listStoredProjectMemories(kit.dir.path());
			if (!stored) throw new Error("Expected a synthetic stored project memory");

			const mock = createMockModel({
				responses: [
					{ content: ["An ordinary answer."] },
					toolCallResponse("read", { path: "memory://projects" }, "read-before"),
					toolCallResponse(
						"read",
						{ path: `memory://projects/${encodeURIComponent(stored.id)}` },
						"read-selected",
					),
					{ content: ["The selected memory was available."] },
					toolCallResponse(
						"write",
						{
							path: "imagine://build",
							content:
								"Preserve the user's confirmed intent and explicit rejections; implement the agreed experience.",
						},
						"build",
					),
					{ content: ["Implementation is underway."] },
					toolCallResponse("read", { path: "memory://projects" }, "read-after"),
					{ content: ["The cross-project memory read was denied."] },
				],
			});
			const session = await kit.start({
				model: MODEL,
				settings: Settings.isolated({
					"features.precise": false,
					"compaction.enabled": false,
					"retry.enabled": false,
					"memory.backend": "local",
				}),
				toolNames: ["read", "write", "task"],
				skipPythonPreflight: true,
			});
			session.agent.streamFn = mock.stream;
			const modelBefore = session.model;
			const toolsBefore = session.getActiveToolNames();
			expect(toolsBefore).toContain("task");
			expect(session.getToolByName("read")).toBeDefined();
			expect(session.getToolByName("write")).toBeDefined();
			const imagineModeChanges: boolean[] = [];
			const unsubscribeImagine = session.subscribe(event => {
				if (event.type === "imagine_mode_changed") imagineModeChanges.push(event.enabled);
			});

			await session.prompt("Answer this ordinary question.");
			expect(JSON.stringify(mock.calls[0]?.context.systemPrompt)).not.toContain("# Imagine mode");
			expect(JSON.stringify(mock.calls[0]?.context.systemPrompt)).toContain(
				"For product or user-facing work, reason about the end-to-end experience",
			);

			// This is the state transition used by `/imagine`; it is independent of a slash-command dispatcher.
			await session.setImagineMode(true);
			await session.prompt("1 2 4");
			expect(JSON.stringify(mock.calls[1]?.context.systemPrompt)).toContain("# Imagine mode");
			expect(JSON.stringify(mock.calls[1]?.context.systemPrompt)).toContain(
				"For product or user-facing work, reason about the end-to-end experience",
			);
			expect(JSON.stringify(session.messages)).toContain(`memory://projects/${encodeURIComponent(stored.id)}`);
			const selectedRead = session.messages.find(
				message =>
					message.role === "toolResult" && message.toolName === "read" && message.toolCallId === "read-selected",
			);
			expect(selectedRead?.role === "toolResult" && selectedRead.isError).toBe(false);
			expect(JSON.stringify(selectedRead)).toContain("Distinct synthetic detail.");

			await session.prompt("I explicitly authorize implementing the agreed design.");
			expect(session.imagineModeEnabled).toBe(false);
			expect(imagineModeChanges).toEqual([true, false]);
			unsubscribeImagine();
			expect(JSON.stringify(session.messages)).toContain("Imagine mode ended.");

			await session.prompt("Read the stored project memories once more.");
			expect(session.model).toBe(modelBefore);
			expect(session.getActiveToolNames()).toEqual(toolsBefore);
			expect(mock.calls).toHaveLength(8);
			expect(JSON.stringify(mock.calls[4]?.context.systemPrompt)).toContain("# Imagine mode");
			expect(JSON.stringify(mock.calls[5]?.context.systemPrompt)).not.toContain("# Imagine mode");
			expect(JSON.stringify(mock.calls[6]?.context.systemPrompt)).not.toContain("# Imagine mode");
			expect(JSON.stringify(mock.calls[7]?.context.systemPrompt)).not.toContain("# Imagine mode");
			const deniedRead = session.messages.findLast(
				message =>
					message.role === "toolResult" && message.toolName === "read" && message.toolCallId === "read-after",
			);
			expect(deniedRead?.role === "toolResult" && deniedRead.isError).toBe(true);
			expect(JSON.stringify(deniedRead)).toContain("Imagine mode");
		} finally {
			setAgentDir(originalAgentDir);
			await kit[Symbol.asyncDispose]();
		}
	});

	it("restores from the active durable branch, survives compaction, and does not bleed to a new session", async () => {
		harness.authStorage.keys.setRuntime("openai", "test-key");
		const sessionDir = path.join(harness.cwd, "imagine-sessions");
		const manager = SessionManager.create(harness.cwd, sessionDir);
		const { session } = harness.create({ model: MODEL, agent: { convertToLlm }, sessionManager: manager });
		manager.appendMessage(userMessage("Seed this conversation."));
		const beforeImagine = manager.getBranchView().at(-1);
		if (!beforeImagine) throw new Error("Expected a seed entry");

		await session.setImagineMode(true);
		const imagineEntry = manager.getBranchView().at(-1);
		if (!imagineEntry) throw new Error("Expected an Imagine state entry");
		manager.appendCompaction("A compacted conversation summary.", undefined, imagineEntry.id, 120);
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a durable session file");

		const reopened = await SessionManager.open(sessionFile, sessionDir);
		const resumed = harness.create({ model: MODEL, agent: { convertToLlm }, sessionManager: reopened }).session;
		expect(resumed.imagineModeEnabled).toBe(true);
		expect(resumed.agent.state.systemPrompt.join("\n")).toContain("# Imagine mode");

		const originalFile = reopened.getSessionFile();
		if (!originalFile) throw new Error("Expected the original session file");
		expect((await resumed.branch(beforeImagine.id)).cancelled).toBe(false);
		expect(resumed.imagineModeEnabled).toBe(false);
		expect(resumed.agent.state.systemPrompt.join("\n")).not.toContain("# Imagine mode");
		expect(await resumed.switchSession(originalFile)).toBe(true);
		expect(resumed.imagineModeEnabled).toBe(true);
		expect(resumed.agent.state.systemPrompt.join("\n")).toContain("# Imagine mode");

		const unrelated = harness.create({
			model: MODEL,
			agent: { convertToLlm },
			sessionManager: SessionManager.inMemory(harness.cwd),
		}).session;
		expect(unrelated.imagineModeEnabled).toBe(false);
	});
});
