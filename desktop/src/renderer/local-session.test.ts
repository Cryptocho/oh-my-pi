import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Model } from "@oh-my-pi/pi-ai";
import type { DesktopBridge, LocalSessionOptions, ProjectRef, RpcDesktopFrame } from "../bridge";
import type {
	RpcCommand,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
} from "../../../packages/coding-agent/src/modes/rpc/rpc-types";
import { LocalRpcSession } from "./local-session";
import { RendererSessionManager } from "./session-manager";
import { TranscriptStore } from "./session";
import { agentModel, agentStep, workChanges, workPhase, type WorkFrame } from "./work-state";
import { activityFor } from "./Activity";

function state(sessionId: string): RpcSessionState {
	return {
		thinkingLevel: undefined,
		isStreaming: false,
		isCompacting: false,
		steeringMode: "all",
		followUpMode: "all",
		interruptMode: "immediate",
		continueShortcuts: [],
		sessionId,
		autoCompactionEnabled: true,
		fastModeEnabled: false,
		fastModeActive: false,
		globalFastModeEnabled: false,
		imagineModeEnabled: false,
		extendedContextEnabled: false,
		computerActive: false,
		dictationAvailable: false,
		slowModeSupported: false,
		slowModeEnabled: false,
		advisorEnabled: false,
		advisors: [],
		tokensPerSecond: null,
		messageCount: 1,
		queuedMessageCount: 0,
		hasPendingAsyncWork: false,
		isSettled: true,
		queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
		todoPhases: [],
		goal: null,
	};
}

function assistantMessage(timestamp: number, content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

function createBridge(
	waitForStartupAsk = false,
	busyFirstPage = false,
	slashError = false,
	slashAckOnly = false,
	requestedSessionId = "session-local-1",
	reportedSessionId = requestedSessionId,
	initialHistory: AgentMessage[] = [{ role: "user", content: "Existing local history", timestamp: 1 }],
) {
	const handlers = new Set<(frame: RpcDesktopFrame) => void>();
	const sent: Array<RpcCommand | RpcExtensionUIResponse> = [];
	const models: Pick<Model, "provider" | "id" | "int">[] = [];
	const negotiationBarrier = Promise.withResolvers<void>();
	let openAsk: () => void = () => undefined;
	const askDelivered = Promise.withResolvers<void>();
	const sessionId = reportedSessionId;
	let globalFastModeEnabled = false;
	let globalFastModeRevision = 0;
	let pageBusySent = false;
	let agentPromptId: string | undefined;
	const historyMessages = initialHistory;

	const emit = (frame: RpcDesktopFrame) => {
		for (const handler of handlers) handler(frame);
	};
	const respond = (command: RpcCommand, data?: object) => {
		const response = {
			type: "response",
			id: command.id,
			command: command.type,
			success: true,
			...(data === undefined ? {} : { data }),
		} as RpcResponse;
		emit(response);
	};
	const bridge: DesktopBridge = {
		projects: {
			async choose() {
				return null;
			},
			async list() {
				return [];
			},
			async getLaunchProject() {
				return null;
			},
			onLaunchRequested() {
				return () => undefined;
			},
			async resolveTarget(projectId, path, line, column, endLine) {
				return {
					projectId,
					relativePath: path,
					...(line === undefined ? {} : { line }),
					...(column === undefined ? {} : { column }),
					...(endLine === undefined ? {} : { endLine }),
				};
			},
			async searchFiles() {
				return { results: [], truncated: false };
			},
			async chooseFiles() {
				return [];
			},
			async importDropped() {
				return [];
			},
			async importClipboardImage() {
				return null;
			},
			async listFiles() {
				return { entries: [], nextOffset: null };
			},
			async readFile() {
				return { name: "file.txt", content: "", truncated: false, sizeBytes: 0 };
			},
		},
		app: {
			async version() {
				return "test";
			},
			async quit() {},
			async openExternal() {},
		},
		remote: {
			async request() {
				return {};
			},
			onEvent() {
				return () => undefined;
			},
		},
		local: {
			async start(_options: LocalSessionOptions) {
				return { connectionId: "local-connection-1" };
			},
			onFrame(_connectionId, handler) {
				handlers.add(handler);
				queueMicrotask(() =>
					handler({
						type: "ready",
						protocolVersion: 1,
						supportedProtocolVersions: [1, 2],
						maxFrameBytes: 1024 * 1024,
						maxReassembledFrameBytes: 1024 * 1024,
					}),
				);
				return () => handlers.delete(handler);
			},
			async send(_connectionId, frame) {
				sent.push(frame);
				if (frame.type === "extension_ui_response") {
					openAsk();
					return;
				}
				const command = frame as RpcCommand;
				switch (command.type) {
					case "negotiate_protocol":
						if (waitForStartupAsk) {
							emit({
								type: "extension_ui_request",
								id: "startup-confirm",
								method: "confirm",
								title: "Confirm startup",
								message: "Continue startup?",
							});
							askDelivered.resolve();
							await negotiationBarrier.promise;
						}
						respond(command, { protocolVersion: 2 });
						return;
					case "set_event_filter":
						respond(command, { events: null, messageUpdates: "delta" });
						return;
					case "set_subagent_subscription":
						respond(command, { level: "progress" });
						return;
					case "set_ask_dialog":
						respond(command, { enabled: true });
						return;
					case "get_state":
						respond(command, state(sessionId));
						return;
					case "get_available_commands":
						respond(command, {
							commands: [
								{ name: "fast", source: "builtin" },
								{ name: "model", aliases: ["models"], source: "builtin" },
								{ name: "skill", source: "skill" },
							],
						});
						return;
					case "get_available_models":
						respond(command, { models });
						return;
					case "get_available_thinking_levels":
						respond(command, { levels: [] });
						return;
					case "get_desktop_status":
						respond(command, { available: false });
						return;
					case "get_subagents":
						respond(command, { subagents: [] });
						return;
					case "set_todos":
						respond(command, { todoPhases: command.phases });
						return;
					case "get_control_open":
						respond(command, { sessionId, open: false });
						return;
					case "get_control_requests":
						respond(command, { sessionId, requests: [] });
						return;
					case "set_global_fast_mode":
						globalFastModeEnabled = command.enabled ?? !globalFastModeEnabled;
						globalFastModeRevision++;
						respond(command, { enabled: globalFastModeEnabled, revision: globalFastModeRevision });
						return;
					case "set_fast_mode":
						respond(command, { enabled: command.enabled, active: command.enabled });
						return;
					case "set_slow_mode":
						respond(command, { enabled: command.enabled });
						return;
					case "clear_context":
						respond(command, { droppedCount: 3 });
						return;
					case "prompt":
						if (command.message === "/skill run") {
							agentPromptId = command.id;
							respond(command, { agentInvoked: true });
							return;
						}
						emit({ type: "command_output", text: "fast 模式已开启" });
						if (!slashAckOnly) {
							emit({
								type: "prompt_result",
								id: command.id,
								agentInvoked: false,
								status: slashError ? "error" : "completed",
								...(slashError ? { error: { message: "命令参数错误", retryable: false } } : {}),
								sessionSettled: true,
							});
						}
						respond(command, slashAckOnly ? { agentInvoked: false } : undefined);
						return;
					case "get_messages_page":
						if (busyFirstPage && !pageBusySent) {
							pageBusySent = true;
							emit({
								type: "response",
								id: command.id,
								command: command.type,
								success: false,
								error: "Cannot page messages while the session is changing",
								code: "session_busy",
							});
							return;
						}
						respond(command, { messages: historyMessages, totalMessages: historyMessages.length });
						return;
					case "get_messages":
						respond(command, { messages: historyMessages });
						return;
					default:
						respond(command);
				}
			},
			async stop() {},
		},
	};

	openAsk = () => negotiationBarrier.resolve();
	const project: ProjectRef = { id: "project-opaque-1", label: "项目一" };
	const transcript = new TranscriptStore();
	const connection = new LocalRpcSession(bridge, project, { sessionId: requestedSessionId }, transcript);
	const finishAgentPrompt = () => {
		if (!agentPromptId) return;
		const id = agentPromptId;
		agentPromptId = undefined;
		emit({ type: "command_output", text: "skill 执行完成" });
		emit({ type: "prompt_result", id, agentInvoked: true, status: "completed", sessionSettled: true });
	};
	return { bridge, connection, emit, sent, models, askDelivered, project, sessionId, transcript, finishAgentPrompt };
}

describe("LocalRpcSession RPC wire projection", () => {
	it("shows overlapping live tools before their rows arrive, without broadcasting output chunks", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();
		const first = { toolName: "read", toolCallId: "main-1", args: {}, intent: "检查窗口布局" };
		const second = { toolName: "bash", toolCallId: "main-2", args: {}, intent: "验证布局" };
		fake.emit({ type: "tool_execution_start", ...first });
		fake.emit({ type: "tool_execution_start", ...second });
		const busy = fake.connection.getSnapshot();
		expect(workPhase(busy, true)).toBe("tool");
		expect(busy).toMatchObject({
			activeTools: [
				{ id: second.toolCallId, name: "bash", intent: second.intent },
				{ id: first.toolCallId, name: "read", intent: first.intent },
			],
		});
		fake.emit({ type: "tool_execution_update", ...second, partialResult: { content: [] } });
		expect(fake.connection.getSnapshot()).toBe(busy);
		fake.emit({
			type: "tool_execution_end",
			toolName: second.toolName,
			toolCallId: second.toolCallId,
			result: { content: [] },
			isError: true,
		});
		expect(fake.connection.getSnapshot()).toMatchObject({ activeTools: [{ id: first.toolCallId }] });
		fake.emit({
			type: "tool_execution_end",
			toolName: first.toolName,
			toolCallId: first.toolCallId,
			result: { content: [] },
			isError: false,
		});
		expect(fake.connection.getSnapshot()).toMatchObject({ activeTools: [] });
	});

	it("projects lifecycle results even after RPC drops finished agents and ignores token-only snapshots", async () => {
		const fake = createBridge();
		fake.models.push(
			{ provider: "alternative", id: "catalog/test", int: 20 },
			{ provider: "primary", id: "catalog/test", int: 54.6 },
		);
		await fake.connection.loadInitial();
		const child = { id: "Reader", index: 0, agent: "task", agentSource: "bundled" as const };
		const sample = (): WorkFrame => ({
			view: activityFor(fake.connection.getSnapshot()!, true)!,
			compacting: false,
			compactions: 0,
		});
		const initial = sample();
		fake.emit({ type: "subagent_lifecycle", payload: { ...child, status: "started" } });
		const spawned = sample();
		expect(workChanges(initial, spawned)[0]?.event).toBe("spawn");
		const progress = {
			...child,
			status: "running" as const,
			task: "看文件",
			currentTool: "read",
			currentToolIntent: "看原文",
			resolvedModelIdentity: "primary/catalog/test",
			resolvedModel: "primary/catalog/test:high",
			recentOutput: [],
			recentTools: [],
			requests: 1,
			toolCount: 1,
			tokens: 10,
			cost: 0,
			durationMs: 500,
		};
		fake.emit({
			type: "subagent_progress",
			payload: {
				...child,
				task: progress.task,
				progress: { ...progress, currentTool: undefined, streaming: { kind: "text" } },
			},
		});
		expect(workChanges(spawned, sample())[0]?.event).toBe("generate");
		fake.emit({ type: "subagent_progress", payload: { ...child, task: progress.task, progress } });
		const active = fake.connection.getSnapshot();
		if (active?.kind !== "local") throw new Error("Expected local activity");
		expect(agentStep(active.subagents[0]?.progress)).toBe("read · 看原文");
		expect(activityFor(active, true)?.agents[0]).toMatchObject({ model: "primary/catalog/test", intelligence: 55 });
		expect(
			agentModel(fake.models, { ...progress, resolvedModelIdentity: "another/catalog/test" }).intelligence,
		).toBeUndefined();
		expect(
			agentModel([{ provider: "primary", id: "catalog/test", int: NaN }], progress).intelligence,
		).toBeUndefined();
		expect(agentModel([{ provider: "primary", id: "catalog/test", int: 0 }], progress).intelligence).toBe(0);
		expect(workPhase(active, true)).toBe("background");
		expect(workPhase({ ...active, asks: [{ askId: "approval", questions: [] }] }, true)).toBe("waiting");
		fake.emit({
			type: "subagent_progress",
			payload: { ...child, task: progress.task, progress: { ...progress, tokens: 20, durationMs: 600 } },
		});
		expect(fake.connection.getSnapshot()).toBe(active);
		const recent = { tool: "bash", args: "lint", isError: true, endMs: 1_000 };
		const completed = { ...progress, recentTools: [recent] };
		fake.emit({ type: "subagent_progress", payload: { ...child, task: progress.task, progress: completed } });
		const inParallel = fake.connection.getSnapshot();
		expect(inParallel).toMatchObject({ subagents: [{ progress: { currentTool: "read", recentTools: [recent] } }] });
		fake.emit({
			type: "subagent_progress",
			payload: {
				...child,
				task: progress.task,
				progress: { ...completed, recentTools: [{ ...recent }], tokens: 30 },
			},
		});
		expect(fake.connection.getSnapshot()).toBe(inParallel);
		const beforeResult = sample();
		fake.emit({ type: "subagent_lifecycle", payload: { ...child, status: "completed" } });
		const finished = sample();
		expect(workChanges(beforeResult, finished)[0]?.event).toBe("complete");
		expect(workChanges(finished, sample())).toEqual([]);
		expect(fake.connection.getSnapshot()).toMatchObject({
			subagents: [],
			recentAgents: [
				{ id: "Reader", status: "completed", activity: "看原文", model: "primary/catalog/test", intelligence: 55 },
			],
		});
		fake.emit({ type: "subagent_lifecycle", payload: { ...child, status: "started" } });
		expect(fake.connection.getSnapshot()).toMatchObject({ recentAgents: [] });
		fake.emit({ type: "subagent_lifecycle", payload: { ...child, status: "failed" } });
		fake.emit({ type: "subagent_lifecycle", payload: { ...child, id: "Worker", status: "aborted" } });
		expect(workChanges(beforeResult, sample()).map(change => change.event)).toEqual(["aborted", "failed"]);
		expect(fake.connection.getSnapshot()).toMatchObject({
			recentAgents: [
				{ id: "Worker", status: "aborted" },
				{ id: "Reader", status: "failed" },
			],
		});
		fake.emit({ type: "agent_start" });
		fake.emit({
			type: "message_start",
			messageId: "synthetic",
			message: { role: "user", synthetic: true, content: "continue", timestamp: 88 },
		});
		expect(fake.connection.getSnapshot()).toMatchObject({
			recentAgents: [
				{ id: "Worker", status: "aborted" },
				{ id: "Reader", status: "failed" },
			],
		});
		fake.emit({
			type: "message_start",
			messageId: "real",
			message: { role: "user", content: "下一轮", timestamp: 89 },
		});
		expect(fake.connection.getSnapshot()).toMatchObject({ recentAgents: undefined });
		expect(fake.sent.filter(command => command.type === "get_subagents")).toHaveLength(1);
	});

	it("keeps Goal completion through an immediate clear, without announcing token accounting or removal as success", async () => {
		const { connection, emit } = createBridge();
		await connection.loadInitial();
		const sample = (): WorkFrame => ({
			view: activityFor(connection.getSnapshot()!, true)!,
			compacting: false,
			compactions: 0,
		});
		const update = (status: "active" | "paused" | "complete" | "budget-limited" | "dropped", tokensUsed = 0) => {
			const goal = {
				id: "objective",
				objective: "核对布局",
				status,
				tokensUsed,
				timeUsedSeconds: 1,
				createdAt: 1,
				updatedAt: 2,
			};
			emit({
				type: "goal_updated",
				goal,
				state: { enabled: status === "active", mode: status === "complete" ? "exiting" : "active", goal },
			});
		};
		const before = sample();
		update("active");
		const started = sample();
		expect(workChanges(before, started)).toEqual([{ target: "goal", event: "create" }]);
		const first = connection.getSnapshot();
		update("active", 200);
		expect(connection.getSnapshot()).toBe(first);
		update("paused");
		const paused = sample();
		expect(workChanges(started, paused)[0]?.event).toBe("paused");
		update("active");
		const resumed = sample();
		expect(workChanges(paused, resumed)[0]?.event).toBe("resume");
		update("complete");
		emit({ type: "goal_updated", goal: null });
		const finished = sample();
		expect(workChanges(resumed, finished)[0]?.event).toBe("complete");
		expect(workChanges(finished, sample())).toEqual([]);
		update("budget-limited");
		const limited = sample();
		expect(workChanges(finished, limited)[0]?.event).toBe("budget-limited");
		update("dropped");
		emit({ type: "goal_updated", goal: null });
		expect(workChanges(limited, sample())[0]?.event).toBe("dropped");
	});

	it("distinguishes creating and updating TODOs, completing one step or all, and abandoning a step", async () => {
		const { connection } = createBridge();
		await connection.loadInitial();
		const frame = (): WorkFrame => ({
			view: activityFor(connection.getSnapshot()!, true)!,
			compacting: false,
			compactions: 0,
		});
		const tasks = [
			{ content: "导入", status: "pending" as const },
			{ content: "验证", status: "pending" as const },
		];
		const empty = frame();
		await connection.commands.setTodos!([{ name: "工作", tasks }]);
		const created = frame();
		expect(workChanges(empty, created)[0]?.event).toBe("create");
		await connection.commands.setTodos!([
			{ name: "工作", tasks: [{ ...tasks[0]!, status: "in_progress" }, tasks[1]!] },
		]);
		const active = frame();
		expect(workChanges(created, active)[0]?.event).toBe("update");
		await connection.commands.setTodos!([
			{ name: "工作", tasks: [{ ...tasks[0]!, status: "completed" }, tasks[1]!] },
		]);
		const step = frame();
		expect(workChanges(active, step)[0]?.event).toBe("step");
		await connection.commands.setTodos!([
			{ name: "工作", tasks: tasks.map(task => ({ ...task, status: "completed" })) },
		]);
		expect(workChanges(step, frame())[0]?.event).toBe("complete");
		await connection.commands.setTodos!([
			{
				name: "工作",
				tasks: [
					{ ...tasks[0]!, status: "completed" },
					{ ...tasks[1]!, status: "abandoned" },
				],
			},
		]);
		expect(workChanges(step, frame())[0]?.event).toBe("update");
	});

	it("only counts committed compactions and ignores nominal changes from a model window switch", async () => {
		const { connection, emit } = createBridge();
		await connection.loadInitial();
		const before = { compacting: false, compactions: 0, context: { used: 100, limit: 1000, percent: 10 } };
		expect(workChanges(before, { ...before, context: { used: 100, limit: 500, percent: 20 } })).toEqual([]);
		expect(workChanges(before, { ...before, context: { used: 200, limit: 1000, percent: 20 } })[0]?.event).toBe(
			"grow",
		);
		emit({ type: "manual_compaction_start" });
		expect(connection.getSnapshot()).toMatchObject({ state: { isCompacting: true } });
		emit({ type: "manual_compaction_end", aborted: true });
		expect(connection.getSnapshot()).toMatchObject({ state: { isCompacting: false }, completedCompactions: 0 });
		emit({ type: "manual_compaction_start" });
		emit({
			type: "manual_compaction_end",
			aborted: false,
			result: { summary: "摘要", firstKeptEntryId: "next", tokensBefore: 200 },
		});
		expect(connection.getSnapshot()).toMatchObject({ completedCompactions: 1 });
		expect(workChanges(before, { ...before, compactions: 1 })[0]?.event).toBe("compacted");
	});

	it("keeps work live during a control request, but hides stale worker counts on process exit", async () => {
		const { connection, emit, sessionId } = createBridge();
		await connection.loadInitial();
		emit({
			type: "control_requests_update",
			sessionId,
			requests: [{ requestId: "1", deviceId: "dev", deviceLabel: "电脑", action: "control", expiresAt: 100 }],
		});
		expect(workPhase(connection.getSnapshot(), true)).toBe("idle");
		emit({
			type: "subagent_lifecycle",
			payload: { id: "审阅", index: 0, agent: "task", agentSource: "bundled", status: "started" },
		});
		expect(workPhase(connection.getSnapshot(), true)).toBe("background");
		emit({ type: "tool_execution_start", toolName: "read", toolCallId: "main", args: {}, intent: "检查结论" });
		const current = connection.getSnapshot()!;
		expect(current.controlRequests).toHaveLength(1);
		expect(workPhase(current, connection.descriptor.connected)).toBe("tool");
		expect(activityFor(current, connection.descriptor.connected)?.running).toHaveLength(1);
		emit({ type: "process_exit", exitCode: 1, signal: null });
		expect(workPhase(connection.getSnapshot(), connection.descriptor.connected)).toBe("offline");
		expect(activityFor(current, connection.descriptor.connected)).toBeNull();
	});

	it("projects the native RPC history into the shared transcript store", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();
		const sessionId = fake.connection.descriptor.id;

		expect(fake.connection.transcript.getMessageIds(sessionId)).toEqual(["local:user:1"]);
		expect(fake.connection.transcript.getMessage(sessionId, "local:user:1")?.message).toMatchObject({
			role: "user",
			content: "Existing local history",
		});
	});

	it("keeps the registered UI session and transcript namespace stable when RPC resolves another session id", async () => {
		const fake = createBridge(false, false, false, false, "renderer-session-id", "rpc-session-after-reload");
		const manager = new RendererSessionManager(fake.bridge, fake.transcript, null);
		const connection = await manager.openLocal(fake.project, { sessionId: "renderer-session-id" });
		const stableId = connection.descriptor.id;
		const idNotifications: string[][] = [];
		const observedMessage: unknown[] = [];
		const unsubscribeIds = fake.transcript.subscribeMessageIds(stableId, () => {
			idNotifications.push([...fake.transcript.getMessageIds(stableId)]);
		});
		const unsubscribeMessage = fake.transcript.subscribeMessage(stableId, "local:assistant:42", entry => {
			observedMessage.push(entry);
		});

		await connection.loadInitial();

		expect(connection.descriptor.sessionId).toBe("rpc-session-after-reload");
		expect(connection.descriptor.id).toBe(stableId);
		expect(manager.activeId()).toBe(stableId);
		expect(manager.get(stableId)).toBe(connection);
		expect(await manager.openLocal(fake.project, { sessionId: "rpc-session-after-reload" })).toBe(connection);
		expect(manager.list()).toHaveLength(1);
		expect(fake.transcript.getMessageIds(stableId)).toEqual(["local:user:1"]);
		expect(idNotifications).toContainEqual(["local:user:1"]);

		const answer = assistantMessage(42, [{ type: "text", text: "已收到完整回复" }]);
		fake.emit({ type: "message_start", messageId: "rpc-msg-42", message: answer });
		fake.emit({ type: "message_end", messageId: "rpc-msg-42", message: answer });

		expect(fake.transcript.getMessageIds(stableId)).toEqual(["local:user:1", "local:assistant:42"]);
		expect(observedMessage.at(-1)).toMatchObject({
			id: "local:assistant:42",
			status: "complete",
			message: { role: "assistant", content: [{ type: "text", text: "已收到完整回复" }] },
		});
		expect(fake.transcript.getMessageIds(`local:${fake.project.id}:rpc-session-after-reload`)).toEqual([]);

		unsubscribeIds();
		unsubscribeMessage();
		await manager.close(stableId);
	});

	it("forwards image attachments for local prompt, steer, and follow-up RPC commands", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();
		const image: ImageContent = { type: "image", data: "AQID", mimeType: "image/png" };

		await fake.connection.commands.prompt("First image", undefined, [image]);
		await fake.connection.commands.prompt("Steering image", "steer", [image]);
		await fake.connection.commands.prompt("Queued image", "followUp", [image]);
		await fake.connection.commands.steer("Direct steer image", [image]);
		await fake.connection.commands.followUp("Direct follow-up image", [image]);

		const sentInputs = fake.sent
			.filter(
				(command): command is Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" }> =>
					command.type === "prompt" || command.type === "steer" || command.type === "follow_up",
			)
			.map(({ id: _id, ...command }) => command);
		expect(sentInputs).toEqual([
			{ type: "prompt", message: "First image", images: [image], expectedSessionId: "session-local-1" },
			{
				type: "prompt",
				message: "Steering image",
				streamingBehavior: "steer",
				images: [image],
				expectedSessionId: "session-local-1",
			},
			{
				type: "prompt",
				message: "Queued image",
				streamingBehavior: "followUp",
				images: [image],
				expectedSessionId: "session-local-1",
			},
			{ type: "steer", message: "Direct steer image", images: [image], expectedSessionId: "session-local-1" },
			{
				type: "follow_up",
				message: "Direct follow-up image",
				images: [image],
				expectedSessionId: "session-local-1",
			},
		]);
	});

	it("uses atomic /globalfast RPC toggles and preserves /fast prompt routing", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();
		const output: string[] = [];
		const promptResults: string[] = [];
		fake.connection.subscribe(event => {
			if (event.type === "command.output") output.push(event.text);
			if (event.type === "prompt.result") promptResults.push(event.result.status);
		});

		await expect(fake.connection.commands.runCommand("globalfast")).resolves.toBe("全局快速模式已启用。");
		await expect(fake.connection.commands.runCommand("globalfast", "off")).resolves.toBe("全局快速模式已关闭。");
		await expect(fake.connection.commands.runCommand("globalfast", "on")).resolves.toBe("全局快速模式已启用。");
		await expect(fake.connection.commands.runCommand("globalfast", "toggle")).resolves.toBe("全局快速模式已关闭。");
		await expect(fake.connection.commands.runCommand("fast", "on")).resolves.toBe("fast 模式已开启");
		await expect(fake.connection.commands.setFastMode?.(true)).resolves.toBe(true);

		const globalFastCommands = fake.sent.filter(command => command.type === "set_global_fast_mode");
		const fastCommand = fake.sent.find(command => command.type === "set_fast_mode");
		expect(globalFastCommands).toHaveLength(4);
		expect(globalFastCommands[0]).not.toHaveProperty("enabled");
		expect(globalFastCommands[1]).toMatchObject({ enabled: false });
		expect(globalFastCommands[2]).toMatchObject({ enabled: true });
		expect(globalFastCommands[3]).not.toHaveProperty("enabled");
		expect(globalFastCommands.every(command => !("expectedSessionId" in command))).toBe(true);
		expect(fastCommand).toMatchObject({ expectedSessionId: "session-local-1" });
		expect(fake.sent).toContainEqual(expect.objectContaining({ type: "prompt", message: "/fast on" }));
		expect(output).toEqual(["fast 模式已开启"]);
		expect(promptResults).toEqual([]);
	});

	it("completes a local slash command from the ACK without waiting for prompt_result", async () => {
		const fake = createBridge(false, false, false, true);
		await fake.connection.loadInitial();

		await expect(fake.connection.commands.runCommand("fast", "on")).resolves.toBe("fast 模式已开启");
	});

	it("waits for prompt_result when the RPC ACK says a slash command invoked the agent", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();
		let settled = false;
		const running = fake.connection.commands.runCommand("skill", "run").then(output => {
			settled = true;
			return output;
		});
		await Promise.resolve();
		expect(settled).toBe(false);

		fake.finishAgentPrompt();
		await expect(running).resolves.toBe("skill 执行完成");
	});

	it("rejects commands absent from the current callable catalog and surfaces command errors", async () => {
		const fake = createBridge(false, false, true);
		await fake.connection.loadInitial();
		const sentBefore = fake.sent.length;

		await expect(fake.connection.commands.runCommand("quit")).rejects.toThrow("没有可运行的斜杠命令");
		expect(fake.sent).toHaveLength(sentBefore);
		await expect(fake.connection.commands.runCommand("fast", "invalid")).rejects.toThrow("命令参数错误");
	});

	it("uses structured RPC actions for clear, fast, and slow state changes", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();

		await expect(fake.connection.commands.clearContext?.()).resolves.toBe(3);
		await expect(fake.connection.commands.setFastMode?.(true)).resolves.toBe(true);
		await expect(fake.connection.commands.setSlowMode?.(true)).resolves.toBe(true);

		expect(fake.sent).toContainEqual(expect.objectContaining({ type: "clear_context" }));
		expect(fake.sent).toContainEqual(expect.objectContaining({ type: "set_fast_mode", enabled: true }));
		expect(fake.sent).toContainEqual(expect.objectContaining({ type: "set_slow_mode", enabled: true }));
		expect(fake.sent.every(command => command.type !== "prompt")).toBe(true);
	});

	it("rejects unsupported /globalfast arguments without sending a prompt", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();
		const sentBefore = fake.sent.length;

		await expect(fake.connection.commands.runCommand("globalfast", "maybe")).rejects.toThrow(
			"用法：/globalfast [on|off|toggle]",
		);
		expect(fake.sent).toHaveLength(sentBefore);
	});

	it("projects fast_mode_changed events without waiting for a turn refresh", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();

		fake.emit({
			type: "fast_mode_changed",
			active: true,
			enabled: true,
			globalEnabled: true,
			source: "global",
		});

		expect(fake.connection.getSnapshot()).toMatchObject({
			kind: "local",
			state: {
				fastModeEnabled: true,
				fastModeActive: true,
				globalFastModeEnabled: true,
			},
		});
	});

	it("answers startup extension UI before negotiation finishes and accepts data-less success responses", async () => {
		const fake = createBridge(true);
		const seen: string[] = [];
		fake.connection.subscribe(event => seen.push(event.type));
		const opening = fake.connection.loadInitial();

		await fake.askDelivered.promise;
		expect(fake.connection.getPendingAsks()).toMatchObject([{ id: "startup-confirm", method: "confirm" }]);
		expect(seen).toContain("asks");
		await fake.connection.commands.respondUI({
			type: "extension_ui_response",
			id: "startup-confirm",
			confirmed: true,
		});
		await opening;
		await fake.connection.commands.steer("Keep this focused.");
		await fake.connection.commands.followUp("Then summarize it.");
		expect(fake.connection.getPendingAsks()).toEqual([]);
		expect(fake.sent).toContainEqual({
			type: "extension_ui_response",
			id: "startup-confirm",
			confirmed: true,
		});
	});

	it("resets a snapshot-prefilled text block at text_start and preserves indices through completion", async () => {
		const fake = createBridge(false, true);
		await fake.connection.loadInitial();
		const sessionId = fake.connection.descriptor.id;
		const streamed: Array<{ textDelta?: string; start?: number; index?: number; final?: string }> = [];
		const assistantId = "msg-stream-1";
		fake.connection.transcript.subscribeMessage(sessionId, "local:assistant:10", entry => {
			if (!entry) return;
			streamed.push({
				textDelta: entry.textDelta,
				start: entry.textBlockStartContentIndex,
				index: entry.deltaContentIndex ?? entry.textBlockFinal?.contentIndex,
				final: entry.textBlockFinal?.text,
			});
		});

		const initial = assistantMessage(10, [
			{ type: "thinking", thinking: "must not be exposed" },
			{ type: "text", text: "Earlier text stays intact." },
			{ type: "text", text: "A full snapshot paragraph." },
		]);
		fake.emit({
			type: "message_start",
			messageId: assistantId,
			message: initial,
		});
		const idsDuringStream = fake.connection.transcript.getMessageIds(sessionId);
		fake.emit({
			type: "message_update",
			messageId: assistantId,
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "text_start",
				contentIndex: 2,
				block: { type: "text", text: "" },
			},
		});
		const reset = fake.connection.transcript.getMessage(sessionId, "local:assistant:10");
		if (!reset || !("role" in reset.message) || reset.message.role !== "assistant")
			throw new Error("expected assistant row after text_start");
		expect(reset.textBlockStartContentIndex).toBe(2);
		expect(reset.message.content).toEqual([
			{ type: "thinking", thinking: "" },
			{ type: "text", text: "Earlier text stays intact." },
			{ type: "text", text: "" },
		]);
		fake.emit({
			type: "message_update",
			messageId: assistantId,
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "Draft " },
		});
		const partial = fake.connection.transcript.getMessage(sessionId, "local:assistant:10");
		if (!partial || !("role" in partial.message) || partial.message.role !== "assistant")
			throw new Error("expected assistant row during text_delta");
		expect(partial.textBlockStartContentIndex).toBeUndefined();
		expect(partial.textDelta).toBe("Draft ");
		expect(partial.message.content[1]).toEqual({ type: "text", text: "Earlier text stays intact." });
		expect(partial.message.content[2]).toEqual({ type: "text", text: "" });
		fake.emit({
			type: "message_update",
			messageId: assistantId,
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "paragraph" },
		});
		fake.emit({
			type: "message_update",
			messageId: assistantId,
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "text_end",
				contentIndex: 2,
				content: "Draft paragraph",
				block: { type: "text" },
			},
		});
		const finalMessage = assistantMessage(10, [
			{ type: "thinking", thinking: "must not be exposed" },
			{ type: "text", text: "Earlier text stays intact." },
			{ type: "text", text: "Draft paragraph" },
		]);
		fake.emit({ type: "message_end", messageId: assistantId, message: finalMessage });
		const result = fake.connection.transcript.getMessage(sessionId, "local:assistant:10");
		if (!result || !("role" in result.message) || result.message.role !== "assistant")
			throw new Error("expected assistant transcript row");
		expect(result.message.content).toHaveLength(3);
		expect(result.message.content[0]).toEqual({ type: "thinking", thinking: "" });
		expect(result.message.content[1]).toEqual({ type: "text", text: "Earlier text stays intact." });
		expect(result.message.content[2]).toEqual({ type: "text", text: "Draft paragraph" });
		expect(fake.connection.transcript.getMessageIds(sessionId)).toBe(idsDuringStream);
		expect(streamed).toContainEqual({ textDelta: undefined, start: 2, index: undefined, final: undefined });
		expect(streamed).toContainEqual({ textDelta: "Draft ", start: undefined, index: 2, final: undefined });
		expect(streamed).toContainEqual({ textDelta: "paragraph", start: undefined, index: 2, final: undefined });
		expect(streamed).toContainEqual({
			textDelta: undefined,
			start: undefined,
			index: 2,
			final: "Draft paragraph",
		});

		const call = {
			type: "toolCall" as const,
			id: "tool-call-1",
			name: "read",
			arguments: { path: "src/main.ts" },
			intent: "Inspect the entry point",
		};
		const callMessage = assistantMessage(11, [call]);
		fake.emit({ type: "message_start", messageId: "msg-tool-1", message: callMessage });
		fake.emit({ type: "message_end", messageId: "msg-tool-1", message: callMessage });
		fake.emit({
			type: "tool_execution_start",
			toolCallId: call.id,
			toolName: call.name,
			args: call.arguments,
			intent: call.intent,
		});
		fake.emit({
			type: "tool_execution_end",
			toolCallId: call.id,
			toolName: call.name,
			result: { content: [{ type: "text", text: "done" }] },
			isError: false,
		});
		const toolRow = fake.connection.transcript.getMessage(sessionId, "local:assistant:11");
		if (!toolRow) throw new Error("expected tool-call transcript row");
		expect(toolRow.toolActivities?.[call.id]).toMatchObject({
			state: "complete",
			toolName: "read",
			intent: "Inspect the entry point",
		});
	});

	it("keeps background tool updates attached after the startup result", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();
		const call = {
			type: "toolCall" as const,
			id: "background-call",
			name: "bash",
			arguments: { command: "long-running" },
		};
		const callMessage = assistantMessage(12, [call]);
		fake.emit({ type: "message_start", messageId: "background-message", message: callMessage });
		fake.emit({ type: "message_end", messageId: "background-message", message: callMessage });
		fake.emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
		fake.emit({
			type: "tool_execution_end",
			toolCallId: call.id,
			toolName: call.name,
			result: {
				content: [{ type: "text", text: "Started background work" }],
				details: { async: { state: "running", jobId: "job-1", type: "bash" } },
			},
			isError: false,
		});
		const startupResult: AgentMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "Started background work" }],
			details: { async: { state: "running", jobId: "job-1", type: "bash" } },
			isError: false,
			timestamp: Date.now(),
		};
		fake.emit({ type: "message_end", messageId: "background-result", message: startupResult });
		fake.emit({
			type: "tool_execution_update",
			toolCallId: call.id,
			toolName: call.name,
			args: call.arguments,
			partialResult: {
				content: [{ type: "text", text: "Half complete" }],
				details: { async: { state: "running", jobId: "job-1", type: "bash" } },
			},
		});
		const sessionId = fake.connection.descriptor.id;
		expect(
			fake.connection.transcript.getMessage(sessionId, "local:assistant:12")?.toolActivities?.[call.id],
		).toMatchObject({
			state: "running",
			partialResult: { content: [{ text: "Half complete" }] },
		});
		fake.emit({
			type: "tool_execution_update",
			toolCallId: call.id,
			toolName: call.name,
			args: call.arguments,
			partialResult: {
				content: [{ type: "text", text: "All done" }],
				details: { async: { state: "completed", jobId: "job-1", type: "bash" } },
			},
		});
		expect(
			fake.connection.transcript.getMessage(sessionId, "local:assistant:12")?.toolActivities?.[call.id],
		).toMatchObject({
			state: "complete",
			partialResult: { content: [{ text: "All done" }] },
		});
	});

	it("keeps a completed task row available for a later wake", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();
		const call = {
			type: "toolCall" as const,
			id: "wakeable-task",
			name: "task",
			arguments: { task: "review" },
		};
		const callMessage = assistantMessage(13, [call]);
		fake.emit({ type: "message_start", messageId: "wakeable-task-message", message: callMessage });
		fake.emit({ type: "message_end", messageId: "wakeable-task-message", message: callMessage });
		fake.emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
		const details = (state: string) => ({ async: { state, jobId: "task-1", type: "task" } });
		fake.emit({
			type: "tool_execution_end",
			toolCallId: call.id,
			toolName: call.name,
			result: { content: [{ type: "text", text: "Started" }], details: details("running") },
		});
		const startupResult: AgentMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "Started" }],
			details: details("running"),
			isError: false,
			timestamp: Date.now(),
		};
		fake.emit({ type: "message_end", messageId: "wakeable-task-result", message: startupResult });
		const update = (state: string, text: string) =>
			fake.emit({
				type: "tool_execution_update",
				toolCallId: call.id,
				toolName: call.name,
				args: call.arguments,
				partialResult: { content: [{ type: "text", text }], details: details(state) },
			});
		const sessionId = fake.connection.descriptor.id;
		update("completed", "First run complete");
		expect(
			fake.connection.transcript.getMessage(sessionId, "local:assistant:13")?.toolActivities?.[call.id],
		).toMatchObject({
			state: "complete",
		});
		update("running", "Woken again");
		expect(
			fake.connection.transcript.getMessage(sessionId, "local:assistant:13")?.toolActivities?.[call.id],
		).toMatchObject({
			state: "running",
			partialResult: { content: [{ text: "Woken again" }] },
		});
		update("completed", "Second run complete");
		expect(
			fake.connection.transcript.getMessage(sessionId, "local:assistant:13")?.toolActivities?.[call.id],
		).toMatchObject({
			state: "complete",
			partialResult: { content: [{ text: "Second run complete" }] },
		});
	});

	it("keeps completed task rows through history pruning for later wake updates", async () => {
		const call = {
			type: "toolCall" as const,
			id: "historical-task",
			name: "task",
			arguments: { task: "review" },
		};
		const callMessage = assistantMessage(14, [call]);
		const taskResult: AgentMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "Finished; available for wake" }],
			details: { async: { state: "completed", jobId: "task-2", type: "task" } },
			isError: false,
			timestamp: 15,
		};
		const fake = createBridge(false, false, false, false, "session-local-1", "session-local-1", [
			callMessage,
			taskResult,
		]);
		await fake.connection.loadInitial();
		const sessionId = fake.connection.descriptor.id;
		const emitUpdate = (state: string, text: string) =>
			fake.emit({
				type: "tool_execution_update",
				toolCallId: call.id,
				toolName: call.name,
				args: call.arguments,
				partialResult: {
					content: [{ type: "text", text }],
					details: { async: { state, jobId: "task-2", type: "task" } },
				},
			});
		emitUpdate("running", "Awake after resume");
		expect(
			fake.connection.transcript.getMessage(sessionId, "local:assistant:14")?.toolActivities?.[call.id],
		).toMatchObject({
			state: "running",
			partialResult: { content: [{ text: "Awake after resume" }] },
		});
	});

	it("refreshes the sidebar title when a builtin renames the current session", async () => {
		const fake = createBridge();
		await fake.connection.loadInitial();
		const sessionId = fake.connection.descriptor.sessionId;
		const titles: Array<string | undefined> = [];
		fake.connection.subscribe(event => {
			if (event.type === "snapshot" && event.snapshot.kind === "local")
				titles.push(event.snapshot.state.sessionName);
		});

		fake.emit({ type: "session_info_update", sessionId, title: "已重命名" });
		expect(fake.connection.descriptor.title).toBe("已重命名");
		expect(fake.connection.getSnapshot()).toMatchObject({ kind: "local", state: { sessionName: "已重命名" } });
		expect(titles.at(-1)).toBe("已重命名");

		fake.emit({ type: "session_info_update", sessionId: "stale-session", title: "旧会话标题" });
		expect(fake.connection.descriptor.title).toBe("已重命名");
	});
});
