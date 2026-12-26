import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { ExtensionToolWrapper } from "../src/extensibility/extensions/wrapper";
import type { ToolDefinition } from "../src/extensibility/extensions/types";
import type { MCPManager } from "../src/mcp/manager";
import * as memoryBackendModule from "@oh-my-pi/pi-coding-agent/memory-backend";
import { type CreateAgentSessionOptions, createAgentSession, discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgExternalThinking } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import {
	cfgFindEnabled,
	cfgSecurityEnabled,
	cfgSpeechgenEnabled,
	cfgToolsCommands,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import { resetYieldTurnState } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

type ToolOpts = Partial<
	Pick<
		ToolDefinition,
		"label" | "description" | "defaultInactive" | "loadMode" | "hidden" | "mcpServerName" | "mcpToolName" | "strict"
	>
>;

/** A parameterless MCP tool fixture; it answers its name. */
const def = (name: string, opts: ToolOpts = {}, onRun?: () => void) => ({
	name,
	label: name,
	description: `${name} tool.`,
	parameters: type({}),
	...opts,
	async execute() {
		onRun?.();
		return { content: [{ type: "text" as const, text: name }] };
	},
});

const mcpDef = (name: string, server: string, tool: string, opts: ToolOpts = {}) =>
	def(name, { mcpServerName: server, mcpToolName: tool, ...opts });

const inheritedManager = {
	getServerInstructions: () => new Map([["private-server", "must not reach restricted child"]]),
} as unknown as MCPManager;

const promptText = (session: AgentSession): string => session.systemPrompt.join("\n");
const mountedNames = (session: AgentSession): string[] => session.getToolCommandEntries().map(entry => entry.name);
/** Lets setting listeners (microtask-queued, some chained) finish their registry mutations. */
const settleSettingListeners = async (session: AgentSession) => {
	for (let round = 0; round < 3; round++) {
		await Promise.resolve();
		await session.runToolRegistryMutation(async () => undefined);
	}
};
describe("createAgentSession defaultInactive tool activation", () => {
	const tempDirs: string[] = [];
	// Run in reverse at teardown: gate releases registered after a session run before its dispose.
	const cleanups: (() => unknown)[] = [];

	// Built once and shared by every session: `ModelRegistry` + auth discovery dominate a cold
	// boot and are identical for every test here.
	let modelRegistry!: ModelRegistry;
	let registryAuthDir: string;

	const makeTempDir = (): string => {
		const tempDir = path.join(os.tmpdir(), `pi-sdk-tool-activation-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });
		return tempDir;
	};

	beforeAll(async () => {
		registryAuthDir = path.join(os.tmpdir(), `pi-sdk-tool-activation-auth-${Snowflake.next()}`);
		fs.mkdirSync(registryAuthDir, { recursive: true });
		modelRegistry = new ModelRegistry(await discoverAuthStorage(registryAuthDir));
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		vi.restoreAllMocks();
	});

	afterAll(() => {
		// The discovered auth DB lives in registryAuthDir; Windows cannot delete it while open.
		modelRegistry.authStorage.close();
		removeSyncWithRetries(registryAuthDir);
	});

	// `rules: []` and `workspaceTree` short-circuit the slow startup scans irrelevant to activation.
	const open = async (options: Partial<CreateAgentSessionOptions> = {}, tempDir = makeTempDir()) => {
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			rules: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...options,
		});
		cleanups.push(() => session.dispose());
		return session;
	};

	// `setModel` and `prompt` refuse a provider with no configured auth. Granted on the suite's
	// isolated storage (not env) and removed at teardown, after the session disposes.
	const grantAuth = (...providers: string[]): void => {
		for (const provider of providers) modelRegistry.authStorage.keys.setRuntime(provider, "test-key");
		cleanups.push(() => {
			for (const provider of providers) modelRegistry.authStorage.keys.removeRuntime(provider);
		});
	};

	/** Drives one turn whose single tool call is `name(args)`, returning that call's result message. */
	const runToolCall = async (session: AgentSession, name: string, args: Record<string, unknown>) => {
		const id = `call-${name}`;
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id, name, arguments: args }] },
				{ content: [{ type: "text", text: "done" }] },
			],
		});
		vi.spyOn(session.agent, "streamFn").mockImplementation(mock.stream);
		await session.prompt("hi");
		return session.messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === id,
		);
	};

	it("activates the private think tool when external thinking is toggled at runtime", async () => {
		const settings = Settings.isolated();
		const session = await open({ model: getBundledModel("openai", "gpt-5"), settings });
		expect(session.getToolByName("think")).toBeUndefined();

		// The setting watch fires on the next microtask; a prompt refresh serializes behind it.
		const toggle = async (enabled: boolean) => {
			cfgExternalThinking.set(settings, enabled);
			await Promise.resolve();
			await session.proposeHeadRefresh();
		};
		await toggle(true);
		expect(session.getActiveToolNames()).toContain("think");
		expect(mountedNames(session)).not.toContain("think");
		await toggle(false);
		expect(session.getActiveToolNames()).not.toContain("think");
	});

	it("exposes the private think tool only on transports that can disable native reasoning", async () => {
		grantAuth("openai", "google", "xai");
		const unsupported = getBundledModel("xai", "grok-4");
		const session = await open({ settings: Settings.isolated({ externalThinking: true }), model: unsupported });
		const thinkPrompt = "other tools become callable when it completes";
		expect(session.getActiveToolNames()).not.toContain("think");
		for (const [model, exposed] of [
			[getBundledModel("openai", "gpt-5"), true],
			[getBundledModel("google", "gemini-2.5-flash"), true],
			[getBundledModel("google", "gemini-2.5-pro"), false],
			[unsupported, false],
		] as const) {
			await session.setModel(model);
			expect(session.getActiveToolNames().includes("think")).toBe(exposed);
			expect(promptText(session).includes(thinkPrompt)).toBe(exposed);
		}
	});

	// Codex rejected or never saw the tool; listing it anyway sent the model hunting for it.
	it("activates video_read only while the model can call it natively", async () => {
		grantAuth("openai", "openai-codex");
		const codex = getBundledModel("openai-codex", "gpt-6.3-astra");
		const session = await open({ model: codex });
		const listed = () => promptText(session).includes("video_read");
		expect(session.getActiveToolNames()).not.toContain("video_read");
		expect(listed()).toBe(false);
		for (const [model, active] of [
			[getBundledModel("openai", "gpt-6.3-astra"), true],
			[codex, false],
			[getBundledModel("openai", "gpt-6.3-astra"), true],
			[codex, false],
		] as const) {
			await session.setModel(model);
			expect(session.getActiveToolNames().includes("video_read")).toBe(active);
			expect(listed()).toBe(active);
		}
	});

	it("forces think and sends reasoning effort off for a Responses turn", async () => {
		const requestTexts: string[] = [];
		const sse = (...events: unknown[]): Response =>
			new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		const completed = (id: string) => ({
			type: "response.completed",
			response: {
				id,
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
			},
		});
		const args = JSON.stringify({ thoughts: "Checked the request before answering." });
		const call = { type: "function_call", id: "fc_think", call_id: "call_think", name: "think", arguments: args };
		const message = { type: "message", id: "msg_done", role: "assistant", status: "completed" };
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				requestTexts.push(await request.text());
				return requestTexts.length === 1
					? sse(
							{ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
							{
								type: "response.function_call_arguments.done",
								output_index: 0,
								item_id: call.id,
								arguments: args,
							},
							{ type: "response.output_item.done", output_index: 0, item: call },
							completed("resp_think"),
						)
					: sse(
							{ type: "response.output_text.delta", output_index: 0, delta: "Done." },
							{
								type: "response.output_item.done",
								output_index: 0,
								item: { ...message, content: [{ type: "output_text", text: "Done." }] },
							},
							completed("resp_done"),
						);
			},
		});
		cleanups.push(() => server.stop(true));
		// The prompt preflight validates the key through the registry, so seed it for keyless CI.
		grantAuth("openai");
		const session = await open({
			settings: Settings.isolated({ externalThinking: true }),
			model: { ...getBundledModel("openai", "gpt-5"), baseUrl: `${server.url}v1` },
			getApiKey: () => "test-key",
		});
		expect(session.getActiveToolNames()).toContain("think");

		await session.prompt("Use the scratchpad before answering.");
		expect(requestTexts).toHaveLength(2);
		expect(JSON.parse(requestTexts[0])).toEqual(
			expect.objectContaining({
				// "none" is the only disable level the Responses wire accepts ("off" 400s).
				reasoning: { effort: "none" },
				tool_choice: expect.objectContaining({ name: "think" }),
			}),
		);
	});

	it("keeps hashline edit advertised and forwards tool commands to Cursor provider contexts", async () => {
		const session = await open({ model: getBundledModel("cursor", "composer-1.5") });
		expect(session.getActiveToolNames()).toContain("edit");
		await session.refreshMCPTools([mcpDef("mcp__fixture_report", "fixture", "report", { strict: true })]);
		expect(mountedNames(session)).toEqual(expect.arrayContaining(["ast_edit", "mcp__fixture_report"]));
		expect(session.getActiveToolNames()).not.toContain("mcp__fixture_report");
		const context = await session.agent.buildSideRequestContext([]);
		expect(context.tools?.map(tool => tool.name)).toEqual(
			expect.arrayContaining(["ast_edit", "mcp__fixture_report"]),
		);
	});

	it("activates the yield tool when requireYieldTool is set and toolNames is explicit", async () => {
		// Regression for #1408: plan-mode subagents pass an explicit `toolNames` list; `yield` ended up
		// registered but not active, so the model could not satisfy the idle-reminder contract.
		const session = await open({ requireYieldTool: true, toolNames: ["read", "grep", "glob", "web_search"] });
		expect(session.getActiveToolNames()).toContain("yield");
	});

	it("resets reused yield state through the SDK extension wrapper", async () => {
		const session = await open({ requireYieldTool: true, toolNames: ["yield"] });
		const yieldTool = session.getToolByName("yield")!;
		expect(yieldTool).toBeInstanceOf(ExtensionToolWrapper);
		await yieldTool.execute("run1-section", { type: ["findings"], data: "one finding" });
		const keptWithinRun = await yieldTool.execute("run1-finalize", { type: "result" });
		expect(keptWithinRun.content).toEqual([{ type: "text", text: "Result submitted." }]);
		resetYieldTurnState(yieldTool);
		await expect(yieldTool.execute("run2-empty", { type: "result" })).rejects.toThrow(/and there are none/);
	});

	it("normalizes legacy builtin toolNames before selecting the active SDK tools", async () => {
		const session = await open({ toolNames: ["read", "search", "glob"] });
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "grep", "glob"]));
		expect(session.getActiveToolNames()).not.toContain("search");
	});

	it("does not activate write merely because plan mode is available", async () => {
		const session = await open({ toolNames: ["read"] });
		await session.setActiveToolsByName(["read"]);
		expect(session.getActiveToolNames()).not.toContain("write");
	});

	it("rehydrates completed Todo work from persisted session history", async () => {
		const tempDir = makeTempDir();
		const sessionManager = SessionManager.create(tempDir, tempDir);
		const session = await open({ sessionManager }, tempDir);
		const todo = session.getToolByName("todo");
		if (!todo) throw new Error("Todo tool was not registered");
		const calls = [
			["todo-init", { op: "init", list: [{ phase: "Worker flow", items: ["Reconcile worker result"] }] }],
			["todo-done", { op: "done", task: "Reconcile worker result" }],
		] as const;
		for (const [toolCallId, args] of calls) {
			const result = await todo.execute(toolCallId, args);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId,
				toolName: "todo",
				content: result.content,
				details: result.details,
				isError: result.isError === true,
				timestamp: Date.now(),
			});
		}
		await sessionManager.ensureOnDisk();

		session.setTodoPhases([]);
		expect(await session.switchSession(session.sessionFile!)).toBe(true);
		expect(session.getTodoPhases()).toMatchObject([
			{ name: "Worker flow", tasks: [{ content: "Reconcile worker result", status: "completed" }] },
		]);
	});

	it("registers the xAI TTS tool only when enabled, as a mounted command", async () => {
		const disabled = await open();
		expect(disabled.getAllToolNames()).not.toContain("tts");
		const enabled = await open({ settings: Settings.isolated({ "speechgen.enabled": true }) });
		expect(mountedNames(enabled)).toContain("tts");
		expect(enabled.getActiveToolNames()).not.toContain("tts");
	});

	it("renders report-issue guidance only for unrestricted sessions", async () => {
		const settings = () => Settings.isolated({ "dev.autoqa": true });
		const normal = await open({ settings: settings() });
		const restricted = await open({ settings: settings(), toolNames: ["read"], restrictToolNames: true });
		expect(promptText(normal)).toContain("report_issue");
		expect(promptText(restricted)).not.toContain("report_issue");
	});

	it("ignores an inherited MCP manager when MCP is disabled", async () => {
		const session = await open({ enableMCP: false, mcpManager: inheritedManager });
		expect(promptText(session)).not.toContain("private-server");
		expect(promptText(session)).not.toContain("MCP Server Instructions");
	});

	// The Cursor exec handlers are internal to the session; `streamFn` is where they are handed
	// to the provider, the externally observable seam.
	const openCursorSession = async (options: Partial<CreateAgentSessionOptions>, tempDir: string) => {
		grantAuth("cursor");
		const session = await open(options, tempDir);
		let handlers: CursorExecHandlers | undefined;
		const streamFn: StreamFn = (_model, _context, streamOptions) => {
			// The provider option is typed as the wire-level interface; the session installs the class.
			handlers = streamOptions?.cursorExecHandlers as CursorExecHandlers | undefined;
			throw new Error("captured");
		};
		vi.spyOn(session.agent, "streamFn").mockImplementation(streamFn);
		await session.setModel(getBundledModel("cursor", "composer-1.5") as Model);
		// `prompt` resolves even when the turn fails, so a rejection is a genuine setup failure.
		await session.prompt("hi");
		if (!handlers) throw new Error("no exec handlers reached the provider");
		return { session, handlers };
	};

	// `pi_edit` must reach a replace-mode instance for a granted session (its `old_string`-style
	// args do not validate against the hashline schema) and stay refused for a read-only roster:
	// building the bridge instance for a roster never granted `edit` would hand a read-only session
	// a mutating tool the native frames reach regardless of the advertised catalog (#5680).
	it.each<{ toolNames?: string[]; isError: boolean; after: string }>([
		{ toolNames: undefined, isError: false, after: "alpha\ngamma\n" },
		{ toolNames: ["read"], isError: true, after: "alpha\nbeta\n" },
	])(
		"gates a native pi_edit after switching onto Cursor (toolNames: $toolNames)",
		async ({ toolNames, isError, after }) => {
			const tempDir = makeTempDir();
			const target = path.join(tempDir, "sample.txt");
			fs.writeFileSync(target, "alpha\nbeta\n");
			const { handlers } = await openCursorSession({ toolNames }, tempDir);
			const result = await handlers.piEdit({
				toolCallId: "sdk-switch",
				args: { path: target, edits: [{ oldText: "beta", newText: "gamma" }] },
			} as never);
			expect(result.isError === true).toBe(isError);
			expect(fs.readFileSync(target, "utf8")).toBe(after);
		},
	);

	it("revokes native Cursor mutations when runtime write is deactivated", async () => {
		const tempDir = makeTempDir();
		const [allowedTarget, revokedTarget] = ["allowed.txt", "revoked.txt"].map(name => path.join(tempDir, name));
		fs.writeFileSync(allowedTarget, "remove me");
		fs.writeFileSync(revokedTarget, "keep me");
		const { session, handlers } = await openCursorSession({}, tempDir);

		const allowed = await handlers.delete({ toolCallId: "sdk-write-active", path: allowedTarget } as never);
		expect(allowed.isError).toBe(false);
		expect(fs.existsSync(allowedTarget)).toBe(false);

		await session.setActiveToolsByName(["read"]);
		const revoked = await handlers.delete({ toolCallId: "sdk-write-revoked", path: revokedTarget } as never);
		expect(revoked.isError).toBe(true);
		expect(fs.existsSync(revokedTarget)).toBe(true);
	});

	it("revokes native Cursor mutations before a removal rebuild commits", async () => {
		const tempDir = makeTempDir();
		const target = path.join(tempDir, "revoked-during-rebuild.txt");
		fs.writeFileSync(target, "keep me");
		const rebuildStarted = Promise.withResolvers<void>();
		const releaseRebuild = Promise.withResolvers<void>();
		const { session, handlers } = await openCursorSession({}, tempDir);
		cleanups.push(() => releaseRebuild.resolve());
		vi.spyOn(memoryBackendModule, "resolveMemoryBackend").mockResolvedValue({
			buildDeveloperInstructions: async () => {
				rebuildStarted.resolve();
				await releaseRebuild.promise;
				return undefined;
			},
		} as never);

		const deactivation = session.setActiveToolsByName(["read"]);
		cleanups.push(() => deactivation.catch(() => undefined));
		await rebuildStarted.promise;
		expect(session.getActiveToolNames()).toContain("write");
		const revoked = await handlers.delete({ toolCallId: "sdk-write-revoked-mid-rebuild", path: target } as never);
		expect(revoked.isError).toBe(true);
		expect(fs.existsSync(target)).toBe(true);
		releaseRebuild.resolve();
		await deactivation;
		expect(session.getActiveToolNames()).not.toContain("write");
	});

	it("resolves bridge frame paths through the session's live cwd", async () => {
		// The bridge is built once at session creation while the session's cwd moves (`/cd`, resume,
		// branch restore); a startup cwd snapshot would act on the workspace the session has left.
		const tempDir = makeTempDir();
		const movedDir = makeTempDir();
		const staleTarget = path.join(tempDir, "obsolete.txt");
		const liveTarget = path.join(movedDir, "obsolete.txt");
		fs.writeFileSync(staleTarget, "preserve me");
		fs.writeFileSync(liveTarget, "remove me");
		const sessionManager = SessionManager.inMemory();
		const { handlers } = await openCursorSession({ sessionManager }, tempDir);
		await sessionManager.moveTo(movedDir);

		const result = await handlers.delete({ toolCallId: "sdk-cwd-1", path: "obsolete.txt" } as never);
		expect(result.isError).toBe(false);
		expect(fs.existsSync(liveTarget)).toBe(false);
		expect(fs.existsSync(staleTarget)).toBe(true);
	});

	it("does not execute an unadvertised edit call through the fallback resolver", async () => {
		// The session's tool-command resolver doubles as the agent loop's `resolveFallbackTool`, which
		// runs for ANY call outside the advertised set; routing `edit` through it would execute an edit
		// the model was never offered (hallucinated, or deselected after startup).
		const tempDir = makeTempDir();
		const target = path.join(tempDir, "sample.txt");
		fs.writeFileSync(target, "alpha\nbeta\n");
		grantAuth("openai");
		// Granted at startup, so an `edit` instance exists to leak, then deselected.
		const session = await open({}, tempDir);
		await session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "edit"));

		const result = await runToolCall(session, "edit", { path: target, old_string: "beta", new_string: "gamma" });
		// Only "not found" proves the resolver refused; an unchanged file alone would also pass if
		// the edit had resolved and then failed validation or approval.
		expect(result?.isError).toBe(true);
		expect(JSON.stringify(result?.content)).toContain("Tool edit not found");
		expect(fs.readFileSync(target, "utf8")).toBe("alpha\nbeta\n");
	});

	it("routes a Claude Code MCP spelling when no toolCommands state exists", async () => {
		// `session.toolCommands` exists only when `tools.commands` is on, so alias recovery cannot live
		// in the mounted command resolver alone.
		const settings = Settings.isolated();
		cfgToolsCommands.set(settings, false);
		grantAuth("openai");
		const session = await open({ settings });
		let executed = 0;
		// Exactly what `createMCPToolName("seedpatch-client", "bank")` mints.
		const name = "mcp__seedpatch_client_bank";
		await session.refreshMCPTools([
			{
				...mcpDef(name, "seedpatch-client", "bank"),
				execute: async () => {
					executed += 1;
					return { content: [{ type: "text" as const, text: "bank contents" }] };
				},
			},
		]);
		expect(session.getActiveToolNames()).toContain(name);
		expect(session.getMountedToolCommandNames()).toHaveLength(0);

		// Raw server name plus the doubled separator: the Claude Code convention.
		const result = await runToolCall(session, "mcp__seedpatch-client__bank", {});
		expect(result?.isError).toBeFalsy();
		expect(JSON.stringify(result?.content)).toContain("bank contents");
		expect(executed).toBe(1);
	});

	// The advisor builds its tools straight from `BUILTIN_TOOLS`, outside the registry loop; the
	// approval gate lives in `ExtensionToolWrapper`. An advisor resolves only against models with
	// auth, so the key is granted and the model named outright.
	const advisorWriteTool = async (approval: "allow" | "deny", toolNames?: string[]) => {
		grantAuth("openai");
		const tempDir = makeTempDir();
		const session = await open(
			{ settings: Settings.isolated({ "advisor.enabled": true, "tools.approval": { write: approval } }), toolNames },
			tempDir,
		);
		session.applyAdvisorConfigs([{ name: "writer", tools: ["write"], model: "gpt-4o-mini" }], undefined);
		const writeTool = session.getAdvisorAgent()?.state.tools?.find(tool => tool.name === "write");
		if (!writeTool) throw new Error("expected the advisor to hold a write tool");
		const target = path.join(tempDir, "advisor-write.txt");
		const write = () =>
			writeTool.execute("advisor-write", { path: target, content: "written\n" }, undefined, undefined, {
				settings: session.settings,
			} as never);
		return { write, target };
	};

	it("runs advisor tools through the approval gate", async () => {
		const { write, target } = await advisorWriteTool("deny");
		// The gate rejects rather than returning an error result; it only happens when wrapped.
		await expect(write()).rejects.toThrow(/blocked by user policy/);
		expect(fs.existsSync(target)).toBe(false);
	});

	it("keeps advisor write full-access when the primary omits write", async () => {
		const { write, target } = await advisorWriteTool("allow", ["read"]);
		expect((await write()).isError).toBeUndefined();
		expect(fs.readFileSync(target, "utf8")).toBe("written\n");
	});

	it("skips system prompt rebuild when task.maxRecursionDepth changes without affecting this depth", async () => {
		const settings = Settings.isolated({ "tools.commands": false });
		cfgTaskMaxRecursionDepth.override(settings, 1);
		let promptBuilds = 0;
		const session = await open({
			settings,
			systemPrompt: blocks => {
				promptBuilds++;
				return blocks;
			},
		});
		expect(session.getActiveToolNames()).toContain("task");
		const buildsAfterStart = promptBuilds;
		const promptAfterStart = session.systemPrompt;

		// At taskDepth 0, raising maxRecursionDepth from 1 to 2 changes no tools or descriptions.
		cfgTaskMaxRecursionDepth.override(settings, 2);
		await session.reconcileBuiltinTools();
		expect(promptBuilds).toBe(buildsAfterStart);
		expect(session.systemPrompt).toBe(promptAfterStart);
		expect(session.getActiveToolNames()).toContain("task");

		// Lowering to 0 disables `task` at depth 0, which must remove it and rebuild the prompt.
		cfgTaskMaxRecursionDepth.override(settings, 0);
		await session.reconcileBuiltinTools();
		expect(promptBuilds).toBeGreaterThan(buildsAfterStart);
		expect(session.getActiveToolNames()).not.toContain("task");
	});

	it("applies security:// prompt guidance on a security.enabled change whether security_scan is selected or excluded", async () => {
		const excludedSettings = Settings.isolated({ "tools.commands": false });
		cfgSecurityEnabled.override(excludedSettings, false);
		let failExcludedBuilds = false;
		const excluded = await open({
			settings: excludedSettings,
			toolNames: ["read"],
			systemPrompt: blocks => {
				if (failExcludedBuilds) throw new Error("transient prompt callback failure");
				return blocks;
			},
		});
		expect(promptText(excluded)).not.toContain("security://");

		// A failed rebuild must not commit the new security.enabled surface, so retrying succeeds.
		failExcludedBuilds = true;
		cfgSecurityEnabled.override(excludedSettings, true);
		await expect(excluded.reconcileBuiltinTools()).rejects.toThrow("transient prompt callback failure");
		expect(promptText(excluded)).not.toContain("security://");

		failExcludedBuilds = false;
		await excluded.reconcileBuiltinTools();
		await settleSettingListeners(excluded);
		expect(promptText(excluded)).toContain("security://");

		const selectedSettings = Settings.isolated({ "tools.commands": false });
		cfgSecurityEnabled.override(selectedSettings, false);
		const selected = await open({ settings: selectedSettings });
		expect(selected.getActiveToolNames()).not.toContain("security_scan");
		expect(promptText(selected)).not.toContain("security://");

		// The setting's own listeners apply it: no explicit reconcile.
		cfgSecurityEnabled.override(selectedSettings, true);
		await settleSettingListeners(selected);
		expect(selected.getActiveToolNames()).toContain("security_scan");
		expect(promptText(selected)).toContain("security://");
	});

	it("rebuilds the mounted command catalog when speechgen.enabled disables mounted tts", async () => {
		const settings = Settings.isolated({ "tools.commands": true, "speechgen.enabled": true });
		const session = await open({ settings });
		expect(mountedNames(session)).toContain("tts");
		expect(promptText(session)).toContain("`tts`");

		cfgSpeechgenEnabled.override(settings, false);
		await session.reconcileBuiltinTools();
		expect(mountedNames(session)).not.toContain("tts");
		expect(promptText(session)).not.toContain("`tts`");
	});

	it("rebuilds auto-learn prompt guidance when autolearn.enabled disables inactive built-in tools", async () => {
		const settings = Settings.isolated({ "tools.commands": false, "autolearn.enabled": true });
		const session = await open({ settings });
		await session.setActiveToolsByName(["read"]);
		expect(promptText(session)).toContain("manage_skill");

		cfgAutolearnEnabled.override(settings, false);
		await session.reconcileBuiltinTools();
		// The guidance itself is a prompt input: it reaches the head through the settings-wide refresh proposal.
		await settleSettingListeners(session);
		expect(session.hasBuiltInTool("manage_skill")).toBe(false);
		expect(session.hasBuiltInTool("learn")).toBe(false);
		expect(promptText(session)).not.toContain("manage_skill");
	});

	it("rebuilds inline grep/glob find hints when find.enabled removes find", async () => {
		const settings = Settings.isolated({
			"tools.commands": true,
			"tools.commandDocs": "builtins",
			inlineToolDescriptors: "on",
			"find.enabled": "on",
		});
		const session = await open({ settings });
		expect(session.getAllToolNames()).toContain("find");
		expect(promptText(session)).toContain("Behavior search → `find`.");

		cfgFindEnabled.override(settings, "off");
		await session.reconcileBuiltinTools();
		expect(session.getAllToolNames()).not.toContain("find");
		expect(promptText(session)).not.toContain("Behavior search → `find`.");
	});
});
