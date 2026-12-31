import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AGENT_TRACE_FILENAME, AgentTraceRecorder } from "../../src/session/agent-trace-recorder";
import {
	COMPACT_MEMORY_DOCUMENT_CHARS,
	MAX_MEMORY_DOCUMENT_CHARS,
	createMemoryEditor,
} from "../../src/memories/editor";

const cleanups: Array<() => Promise<void>> = [];
let nextTestId = 0;

function promptText(context: Context): string {
	return context.messages
		.flatMap(message =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap(block => (block.type === "text" ? [block.text] : [])),
		)
		.join("\n");
}

async function setup(
	models: ReturnType<typeof createMockModel>[],
	memoryRole = `mock/${models.at(-1)!.id}`,
	trace?: AgentTraceRecorder,
) {
	const id = ++nextTestId;
	const tempDir = await TempDir.create("omp-memory-editor-test-");
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("mock", "test-key");
	const sourceId = `memory-editor-test-${id}`;
	registerMockApi(sourceId);

	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => models);
	const settings = Settings.isolated({
		modelRoles: { memory: memoryRole },
	});

	cleanups.push(async () => {
		unregisterCustomApis(sourceId);
		authStorage.close();
		await tempDir.remove();
	});

	const sessionId = `memory-editor-${id}`;
	return {
		editor: createMemoryEditor({ settings, modelRegistry, sessionId, trace, agentId: sessionId }),
		sessionId,
	};
}

describe("local memory editor", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	it("uses modelRoles.memory and sends only the current document plus scoped changes", async () => {
		const received: string[] = [];
		const unrelated = createMockModel({
			id: "unrelated",
			handler: () => ({ content: ["wrong model"] }),
		});
		const memoryModel = createMockModel({
			id: "memory-editor",
			reasoning: true,
			handler: context => {
				received.push(promptText(context));
				return {
					content: [
						"# Project memory\n\n- Updated preference.\n- Retained project fact.\n- Credential: ghp_abcdefghijklmnopqrstuvwxyz1234567890",
					],
				};
			},
		});
		Object.assign(memoryModel, {
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.High],
			} satisfies ThinkingConfig,
		});
		const { editor, sessionId } = await setup([unrelated, memoryModel], "mock/memory-editor:high");

		const result = await editor(
			"project",
			"# Project memory\n\n- Old preference.\n- Retained project fact.\n- Credential: ghp_abcdefghijklmnopqrstuvwxyz1234567890",
			[{ memory: "Update the preference; keep the retained project fact.", context: "Project-scoped update." }],
			new AbortController().signal,
		);
		await editor(
			"global",
			"# Global memory\n\n- A separate fact.",
			[{ memory: "Keep the global fact." }],
			new AbortController().signal,
		);

		expect(memoryModel.calls).toHaveLength(2);
		expect(unrelated.calls).toHaveLength(0);
		expect(memoryModel.calls[0]!.context.messages).toHaveLength(1);
		expect(received[0]).toContain("Old preference.");
		expect(received[0]).toContain("Project-scoped update.");
		expect(received[0]).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
		expect(memoryModel.calls[0]!.options?.reasoning).toBe(Effort.High);
		expect(memoryModel.calls[1]!.options?.reasoning).toBe(Effort.High);
		expect(memoryModel.calls[0]!.options?.sessionId).toBe(`${sessionId}:memory:project`);
		expect(memoryModel.calls[1]!.options?.sessionId).toBe(`${sessionId}:memory:global`);
		expect(result).toBe(
			"# Project memory\n\n- Updated preference.\n- Retained project fact.\n- Credential: [REDACTED]\n",
		);
	});

	it("writes the exact redacted model request, response, and usage to the originating session trace", async () => {
		const model = createMockModel({
			id: "memory-editor",
			handler: () => ({
				content: [
					"# Project memory\n\n- Repeatable preference.\n- Credential: ghp_abcdefghijklmnopqrstuvwxyz1234567890",
				],
				usage: { input: 17, output: 9, cacheRead: 3, cacheWrite: 1, totalTokens: 30 },
			}),
		});
		const tempDir = await TempDir.create("omp-memory-trace-test-");
		const sourceSessionFile = tempDir.join("origin.jsonl");
		const trace = new AgentTraceRecorder(() => sourceSessionFile);
		cleanups.push(() => tempDir.remove());
		const { editor } = await setup([model], undefined, trace);

		await editor(
			"project",
			"# Project memory\n\n- Existing project fact.\n- Credential: ghp_abcdefghijklmnopqrstuvwxyz1234567890",
			[{ memory: "Repeatable preference.", context: "A durable lesson." }],
			new AbortController().signal,
			undefined,
			{
				batchId: "memory-batch-7",
				attempt: 1,
				sources: [
					{
						changeId: 42,
						sessionId: "origin-session",
						sessionFile: sourceSessionFile,
						toolCallId: "learn-call-3",
						traceId: "queued-change-42",
					},
				],
			},
		);
		await trace.close();

		const tracePath = tempDir.join("origin", AGENT_TRACE_FILENAME);
		const records = (await Bun.file(tracePath).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		const request = records.find(record => record.event === "model.request");
		const response = records.find(record => record.event === "model.response");
		expect(request).toMatchObject({
			agent: "memory",
			agentId: expect.any(String),
			traceId: "memory-batch-7",
			sessionFile: "origin.jsonl",
			details: {
				model: "mock/memory-editor",
				userPrompt: expect.stringContaining("Repeatable preference."),
				sources: [expect.objectContaining({ sessionId: "origin-session", toolCallId: "learn-call-3" })],
			},
		});
		expect(request.details.userPrompt).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
		expect(request.details.systemPrompt).toContain("You edit one local Markdown memory document");
		expect(response).toMatchObject({
			event: "model.response",
			traceId: "memory-batch-7",
			details: {
				stopReason: "stop",
				usage: { input: 17, output: 9, cacheRead: 3, cacheWrite: 1, totalTokens: 30 },
			},
		});
		expect(response.details.response).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
	});

	it("does not fall back to an unrelated session trace for a sessionless batch", async () => {
		const model = createMockModel({
			id: "memory-editor",
			handler: () => ({ content: ["# Project memory\n\n- Existing fact."] }),
		});
		const tempDir = await TempDir.create("omp-memory-sessionless-trace-test-");
		const unrelatedTrace = new AgentTraceRecorder(() => tempDir.join("unrelated.jsonl"));
		cleanups.push(() => tempDir.remove());
		const { editor } = await setup([model], undefined, unrelatedTrace);

		await editor(
			"project",
			"# Project memory\n\n- Existing fact.",
			[{ memory: "No source session." }],
			new AbortController().signal,
			undefined,
			{ batchId: "sessionless-batch", attempt: 1, sources: [], traceSuppressed: true },
		);
		await unrelatedTrace.close();

		expect(await Bun.file(tempDir.join("unrelated", AGENT_TRACE_FILENAME)).exists()).toBe(false);
	});

	it("compacts oversized legacy input in bounded chunks and applies new changes once after retaining the tail", async () => {
		const chunkInputs: string[] = [];
		let finalInput = "";
		const model = createMockModel({
			id: "memory-editor",
			handler: context => {
				const input = promptText(context);
				if (input.includes("Scoped changes to apply (JSON array):")) {
					finalInput = input;
					return { content: ["# Compacted memory\n\n- TAIL-SENTINEL\n- New durable fact."] };
				}
				chunkInputs.push(input);
				return {
					content: [
						input.includes("TAIL-SENTINEL")
							? "# Memory tail\n\n- TAIL-SENTINEL"
							: "# Earlier memory\n\n- Existing durable facts",
					],
				};
			},
		});
		const { editor } = await setup([model]);
		const legacy = `${"# Older fact\n".repeat(10_000)}TAIL-SENTINEL`;
		expect(legacy.length).toBeGreaterThan(MAX_MEMORY_DOCUMENT_CHARS);

		const result = await editor("global", legacy, [{ memory: "New durable fact." }], new AbortController().signal);

		expect(chunkInputs.length).toBeGreaterThan(1);
		expect(chunkInputs.some(input => input.includes("TAIL-SENTINEL"))).toBe(true);
		expect(chunkInputs.every(input => !input.includes("New durable fact."))).toBe(true);
		expect(finalInput).toContain("TAIL-SENTINEL");
		expect(finalInput).toContain("New durable fact.");
		expect(finalInput).toContain("Scoped changes to apply (JSON array):");
		expect(result).toContain("TAIL-SENTINEL");
		expect(result).toContain("New durable fact.");
		expect(result.length).toBeLessThan(COMPACT_MEMORY_DOCUMENT_CHARS);
		expect(model.calls).toHaveLength(chunkInputs.length + 1);
	});

	it("does not reach the final change request when any source chunk fails", async () => {
		const inputs: string[] = [];
		const model = createMockModel({
			id: "memory-editor",
			handler: context => {
				const input = promptText(context);
				inputs.push(input);
				return inputs.length === 2
					? { content: ["partial chunk"], stopReason: "length" }
					: { content: ["# Compact chunk\n\n- Preserved fact."] };
			},
		});
		const { editor } = await setup([model]);
		const legacy = `${"# Older fact\n".repeat(10_000)}TAIL-SENTINEL`;

		await expect(
			editor(
				"project",
				legacy,
				[{ memory: "New change must wait for complete compaction." }],
				new AbortController().signal,
			),
		).rejects.toThrow(/incomplete response/);

		expect(inputs).toHaveLength(2);
		expect(inputs.every(input => !input.includes("New change must wait for complete compaction."))).toBe(true);
		expect(inputs.some(input => input.includes("Scoped changes to apply (JSON array):"))).toBe(false);
	});

	it("rejects truncated and malformed Markdown responses without returning destructive edits", async () => {
		const model = createMockModel({
			id: "memory-editor",
			responses: [
				{ content: ["# Partial result"], stopReason: "length" },
				{ content: ["# Memory\n\n```ts\nconst partial = true;"] },
			],
		});
		const { editor } = await setup([model]);
		const current = "# Memory\n\n- Keep this fact.";
		const change = [{ memory: "Add a harmless note." }];

		await expect(editor("global", current, change, new AbortController().signal)).rejects.toThrow(
			/incomplete response/,
		);
		await expect(editor("global", current, change, new AbortController().signal)).rejects.toThrow(
			/incomplete Markdown fence/,
		);
		expect(model.calls).toHaveLength(2);
	});
});
