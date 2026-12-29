import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { createAgentSession } from "../src/sdk";
import { Settings } from "../src/config/settings";
import { reset as resetCapabilities, loadCapability } from "../src/capability";
import { loadPromptTemplates } from "../src/config/prompt-templates";
import { ruleCapability, type Rule } from "../src/capability/rule";
import { slashCommandCapability, type SlashCommand } from "../src/capability/slash-command";
import { systemPromptCapability, type SystemPrompt } from "../src/capability/system-prompt";
import { discoverWatchdogFiles } from "../src/advisor/watchdog";
import { localBackend } from "../src/memory-backend/local-backend";
import { discoverSystemPromptOverride } from "../src/system-prompt";
import {
	hasPromptPreset,
	listPromptPresets,
	resolvePromptPresetConfig,
	resolvePromptPresetFile,
	resolvePromptPresetPortrait,
} from "../src/prompt-presets";
import { lookupBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "../src/slash-commands/types";
import type { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { AgentStorage } from "../src/session/agent-storage";
import { SessionManager } from "../src/session/session-manager";
import { encodeRawPng } from "../src/utils/png-encode";
import { getMemoryRoot, memoryDocumentPath } from "../src/memories/documents";
import { rescopeSessionToCwd } from "../src/session/cwd-rescope";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

import "../src/discovery/builtin";

const sandboxes: string[] = [];
const sessions: AgentSession[] = [];
const authStorages: AuthStorage[] = [];

async function sandbox() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prompt-presets-"));
	sandboxes.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true });
	return { root, cwd, agentDir };
}

async function put(directory: string, filename: string, content: string) {
	await fs.mkdir(directory, { recursive: true });
	await fs.writeFile(path.join(directory, filename), content);
}

function offlineStreamFn(requests: Context[], cacheWrite = 0): StreamFn {
	return (model, context) => {
		requests.push(context);
		const stream = new AssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "offline" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "done", reason: "stop", message });
		stream.end(message);
		return stream;
	};
}

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	AgentStorage.close();
	vi.restoreAllMocks();
	resetCapabilities();
	for (const directory of sandboxes.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

describe("prompt presets", () => {
	it("uses named files and inherits missing files from default, never from the agent root", async () => {
		const { cwd, agentDir } = await sandbox();
		const defaultDir = path.join(agentDir, "prompts", "default");
		const alternateDir = path.join(agentDir, "prompts", "alternate");
		await put(defaultDir, "SYSTEM_TEMPLATE.md", "default template");
		await put(defaultDir, "RULES.md", "default rules");
		await put(defaultDir, "WATCHDOG.md", "default watchdog");
		await put(alternateDir, "SYSTEM_TEMPLATE.md", "alternate template");
		await put(agentDir, "SYSTEM_TEMPLATE.md", "legacy root template");
		await put(agentDir, "RULES.md", "legacy root rules");
		await put(agentDir, "WATCHDOG.md", "legacy root watchdog");
		await put(path.join(agentDir, "prompts"), "ordinary.md", "ordinary command template");

		const prompts = await loadCapability<SystemPrompt>(systemPromptCapability.id, {
			cwd,
			agentDir,
			promptPreset: "alternate",
		});
		const template = prompts.items.find(item => item.level === "user" && item.kind === "template");
		expect(template?.content).toBe("alternate template");
		expect(template?.path).toBe(path.join(alternateDir, "SYSTEM_TEMPLATE.md"));

		const rules = await loadCapability<Rule>(ruleCapability.id, {
			cwd,
			agentDir,
			promptPreset: "alternate",
		});
		const userRule = rules.items.find(item => item._source.level === "user" && item.name === "RULES");
		expect(userRule?.content).toContain("default rules");
		expect(userRule?.path).toBe(path.join(defaultDir, "RULES.md"));

		const watchdog = await discoverWatchdogFiles(cwd, agentDir, "alternate");
		expect(watchdog.join("\n")).toContain("default watchdog");
		expect(watchdog.join("\n")).not.toContain("legacy root watchdog");

		const templates = await loadPromptTemplates({ cwd, agentDir });
		expect(templates.map(template => template.name)).toContain("ordinary");
		expect(templates.map(template => template.name)).not.toContain("SYSTEM_TEMPLATE");
		expect(templates.map(template => template.name)).not.toContain("RULES");
		expect(templates.map(template => template.name)).not.toContain("WATCHDOG");
	});

	it("does not fall back to user-root files when the default preset file is missing", async () => {
		const { cwd, agentDir } = await sandbox();
		await put(agentDir, "SYSTEM_TEMPLATE.md", "root template");
		await put(agentDir, "RULES.md", "root rules");
		await put(agentDir, "WATCHDOG.md", "root watchdog");

		const prompts = await loadCapability<SystemPrompt>(systemPromptCapability.id, { cwd, agentDir });
		expect(prompts.items.some(item => item.level === "user" && item.kind === "template")).toBe(false);
		const rules = await loadCapability<Rule>(ruleCapability.id, { cwd, agentDir });
		expect(rules.items.some(item => item._source.level === "user" && item.name === "RULES")).toBe(false);
		expect((await discoverWatchdogFiles(cwd, agentDir)).join("\n")).not.toContain("root watchdog");
	});

	it("reads optional preset.yml links only from the selected preset and validates their scalar values", async () => {
		const { agentDir } = await sandbox();
		await put(path.join(agentDir, "prompts", "default"), "preset.yml", "memory: global\n");
		await put(path.join(agentDir, "prompts", "review"), "preset.yml", "modelPreset: deep\nmemory: review\n");

		expect(await resolvePromptPresetConfig(agentDir, "review")).toEqual({ modelPreset: "deep", memory: "review" });
		expect(await resolvePromptPresetConfig(agentDir, "default")).toEqual({ memory: "global" });
		await fs.mkdir(path.join(agentDir, "prompts", "plain"), { recursive: true });
		expect(await resolvePromptPresetConfig(agentDir, "plain")).toEqual({});
		await put(path.join(agentDir, "prompts", "broken"), "preset.yml", "memory: ''\n");
		await expect(resolvePromptPresetConfig(agentDir, "broken")).rejects.toThrow("memory must be a non-empty string");
		await put(path.join(agentDir, "prompts", "unsafe"), "preset.yml", "memory: ../private\n");
		await expect(resolvePromptPresetConfig(agentDir, "unsafe")).rejects.toThrow("safe identifier");
	});

	it("keeps project system, rule, and watchdog overrides and does not discover presets as slash commands", async () => {
		const { cwd, agentDir } = await sandbox();
		const defaultDir = path.join(agentDir, "prompts", "default");
		await put(defaultDir, "SYSTEM_TEMPLATE.md", "user template");
		await put(defaultDir, "RULES.md", "user rules");
		await put(defaultDir, "WATCHDOG.md", "user watchdog");
		const projectConfig = path.join(cwd, ".omp");
		await put(projectConfig, "SYSTEM_TEMPLATE.md", "project template");
		await put(projectConfig, "RULES.md", "project rules");
		await put(projectConfig, "WATCHDOG.md", "project watchdog");

		const override = await discoverSystemPromptOverride(cwd, { agentDir, promptPreset: "default" });
		expect(override?.content).toBe("project template");

		const rules = await loadCapability<Rule>(ruleCapability.id, {
			cwd,
			agentDir,
			promptPreset: "default",
		});
		expect(rules.items.some(item => item._source.level === "project" && item.content.includes("project rules"))).toBe(
			true,
		);
		expect(rules.items.some(item => item._source.level === "user" && item.content.includes("user rules"))).toBe(true);

		const watchdog = await discoverWatchdogFiles(cwd, agentDir, "default");
		expect(watchdog.join("\n")).toContain("user watchdog");
		expect(watchdog.join("\n")).toContain("project watchdog");

		const commands = await loadCapability<SlashCommand>(slashCommandCapability.id, { cwd, agentDir });
		expect(commands.items).toEqual([]);
	});

	it("lists valid presets and rejects traversal and unknown names", async () => {
		const { agentDir } = await sandbox();
		await fs.mkdir(path.join(agentDir, "prompts", "creative"), { recursive: true });
		await fs.symlink(os.tmpdir(), path.join(agentDir, "prompts", "external"));
		expect(await listPromptPresets(agentDir)).toEqual(["default", "creative"]);
		expect(await hasPromptPreset(agentDir, "../../tmp")).toBe(false);
		expect(await hasPromptPreset(agentDir, "external")).toBe(false);
		expect(await resolvePromptPresetFile(agentDir, "../../tmp", "RULES.md")).toBeUndefined();

		const command = lookupBuiltinSlashCommand("promptpreset");
		expect(command).toBeDefined();
		const output: string[] = [];
		const warnings: string[] = [];
		const selected: string[] = [];
		const runtime = {
			settings: { getAgentDir: () => agentDir },
			session: {
				promptPreset: "default",
				promptPresetAgentDir: agentDir,
				setPromptPreset: async (name: string) => {
					selected.push(name);
				},
			},
			output: (text: string) => {
				output.push(text);
			},
			warn: (text: string) => {
				warnings.push(text);
			},
		} as unknown as SlashCommandRuntime;
		await command?.handle?.({ name: "promptpreset", args: "", text: "/promptpreset" }, runtime);
		expect(output[0]).toContain("Prompt preset: default");
		expect(output[0]).toContain("creative");
		await command?.handle?.({ name: "promptpreset", args: "creative", text: "/promptpreset creative" }, runtime);
		expect(selected).toEqual(["creative"]);
		await command?.handle?.({ name: "promptpreset", args: "../secret", text: "/promptpreset ../secret" }, runtime);
		expect(warnings[0]).toContain("Invalid prompt preset name");
		expect(selected).toEqual(["creative"]);
	});

	it("loads only a valid portrait directly from the selected non-default preset", async () => {
		const { agentDir } = await sandbox();
		const portrait = encodeRawPng(Uint8Array.of(255, 0, 0), 1, 1, 3);
		await fs.mkdir(path.join(agentDir, "prompts", "default"), { recursive: true });
		await fs.mkdir(path.join(agentDir, "prompts", "chat"), { recursive: true });
		await fs.mkdir(path.join(agentDir, "prompts", "alternate"), { recursive: true });
		await fs.writeFile(
			path.join(agentDir, "prompts", "default", "portrait.png"),
			encodeRawPng(Uint8Array.of(0, 0, 0), 1, 1, 3),
		);
		await fs.writeFile(path.join(agentDir, "prompts", "chat", "portrait.png"), portrait);
		await put(path.join(agentDir, "prompts", "bad"), "portrait.png", "not a PNG");

		expect(await resolvePromptPresetPortrait(agentDir, "default")).toBeUndefined();
		expect(await resolvePromptPresetPortrait(agentDir, "missing")).toBeUndefined();
		expect(await resolvePromptPresetPortrait(agentDir, "alternate")).toBeUndefined();
		expect(await resolvePromptPresetPortrait(agentDir, "bad")).toBeUndefined();
		expect(await resolvePromptPresetPortrait(agentDir, "chat")).toEqual({
			type: "image",
			data: portrait.toString("base64"),
			mimeType: "image/png",
		});
	});

	it("injects one ephemeral portrait for vision requests, follows preset switches, and keeps user images separate", async () => {
		const { cwd, agentDir } = await sandbox();
		const chatDir = path.join(agentDir, "prompts", "chat");
		const alternateDir = path.join(agentDir, "prompts", "alternate");
		const portrait = encodeRawPng(Uint8Array.of(255, 0, 0), 1, 1, 3);
		const userImage = encodeRawPng(Uint8Array.of(0, 255, 0), 1, 1, 3);
		await put(chatDir, "SYSTEM_TEMPLATE.md", "Chat persona prompt");
		await put(alternateDir, "SYSTEM_TEMPLATE.md", "Alternate prompt");
		await fs.writeFile(path.join(chatDir, "portrait.png"), portrait);

		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		const model = getBundledModel("openai-codex", "gpt-6.3-astra");
		expect(model?.api).toBe("openai-codex-responses");
		expect(model?.input).toContain("image");
		if (!model) throw new Error("Expected bundled Codex vision model");
		authStorage.keys.setRuntime(model.provider, "offline-test-key");
		const requests: Context[] = [];
		const result = await createAgentSession({
			...bareSessionOptions(),
			sessionManager: SessionManager.inMemory(),
			cwd,
			agentDir,
			authStorage,
			settings: Settings.isolated({
				"features.precise": false,
				"compaction.enabled": false,
				"todo.enabled": false,
			}),
			toolNames: ["read"],
			model,
		});
		const { session } = result;
		sessions.push(session);
		session.agent.streamFn = offlineStreamFn(requests);
		await session.setPromptPreset("chat");
		await session.prompt("What is in my picture?", {
			images: [{ type: "image", data: userImage.toString("base64"), mimeType: "image/png" }],
		});
		await session.waitForIdle();

		const imageBlocks = (context: Context) =>
			context.messages.flatMap(message =>
				message.role === "user" && Array.isArray(message.content)
					? message.content.filter(part => part.type === "image")
					: [],
			);
		const portraitMessage = requests[0]?.messages.find(
			message => message.role === "user" && message.synthetic === true,
		);
		expect(portraitMessage?.role).toBe("user");
		const portraitContent =
			portraitMessage?.role === "user" && Array.isArray(portraitMessage.content) ? portraitMessage.content : [];
		expect(portraitContent.some(part => part.type === "text" && part.text.includes("portrait reference"))).toBe(true);
		expect(portraitContent.some(part => part.type === "image" && part.data === portrait.toString("base64"))).toBe(
			true,
		);
		const firstImages = imageBlocks(requests[0]!);
		expect(firstImages).toHaveLength(2);
		expect(firstImages[0]?.data).toBe(portrait.toString("base64"));
		expect(firstImages[1]?.data).not.toBe(portrait.toString("base64"));
		const serializedImages = convertCodexResponsesMessages(
			model as Model<"openai-codex-responses">,
			requests[0]!,
		).flatMap(message =>
			"content" in message && Array.isArray(message.content)
				? message.content.filter(part => part.type === "input_image")
				: [],
		);
		expect(serializedImages).toHaveLength(2);
		expect(serializedImages[0]?.image_url).toContain(portrait.toString("base64"));
		expect(serializedImages[1]?.image_url).not.toContain(portrait.toString("base64"));
		expect(session.agent.state.messages.some(message => message.role === "user" && message.synthetic)).toBe(false);

		await session.setPromptPreset("alternate");
		expect(session.agent.state.systemPrompt.join("\n")).toContain("Alternate prompt");
		await session.prompt("No portrait here.");
		await session.waitForIdle();
		const alternateImages = imageBlocks(requests[1]!);
		expect(alternateImages).toHaveLength(1);
		expect(alternateImages[0]?.data).not.toBe(portrait.toString("base64"));

		await session.setPromptPreset("chat");
		await session.prompt("Portrait is back.");
		await session.waitForIdle();
		expect(imageBlocks(requests[2]!)).toHaveLength(2);
		expect(imageBlocks(requests[2]!).filter(image => image.data === portrait.toString("base64"))).toHaveLength(1);

		await session.setPromptPreset("default");
		await session.prompt("Back to the default preset.");
		await session.waitForIdle();
		expect(imageBlocks(requests[3]!)).toHaveLength(1);
		expect(imageBlocks(requests[3]!)[0]?.data).not.toBe(portrait.toString("base64"));

		session.agent.setModel({ ...model, input: ["text"] as ("text" | "image")[] });
		await session.setPromptPreset("chat");
		await session.prompt("Text-only model check.");
		await session.waitForIdle();
		expect(imageBlocks(requests[4]!)).toHaveLength(0);
		expect(requests[4]?.messages.some(message => message.role === "user" && message.synthetic === true)).toBe(false);
	});

	it("refreshes the current session prompt and watchdog on a session-local switch", async () => {
		const { cwd, agentDir } = await sandbox();
		const defaultDir = path.join(agentDir, "prompts", "default");
		const alternateDir = path.join(agentDir, "prompts", "alternate");
		await put(
			defaultDir,
			"SYSTEM_TEMPLATE.md",
			"{% if alwaysApplyRules %}{% for rule in alwaysApplyRules %}{{ rule.content }}{% endfor %}{% endif %} default system prompt marker",
		);
		await put(defaultDir, "RULES.md", "default rule marker");
		await put(defaultDir, "WATCHDOG.md", "default watchdog marker");
		await put(
			alternateDir,
			"SYSTEM_TEMPLATE.md",
			"{% if alwaysApplyRules %}{% for rule in alwaysApplyRules %}{{ rule.content }}{% endfor %}{% endif %} alternate system prompt marker",
		);
		await put(alternateDir, "RULES.md", "alternate rule marker");
		await put(alternateDir, "WATCHDOG.md", "alternate watchdog marker");
		const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
		const sessionManager = SessionManager.inMemory(cwd);
		const result = await createAgentSession({
			...bareSessionOptions(),
			sessionManager,
			cwd,
			agentDir,
			settings,
			toolNames: ["read"],
		});
		const { session } = result;
		sessions.push(session);
		const refreshWatchdog = vi.spyOn(session, "setAdvisorWatchdogPrompt");
		const originalPrompt = session.agent.state.systemPrompt.join("\n");
		const events: Array<{ type: string; preset?: string }> = [];
		const unsubscribe = session.subscribe(event => events.push(event));
		expect(session.promptPreset).toBe("default");
		expect(sessionManager.getPromptPreset()).toBeUndefined();
		expect(originalPrompt).toContain("default system prompt marker");
		expect(originalPrompt).toContain("default rule marker");

		await session.setPromptPreset("alternate");
		expect(events).toContainEqual({ type: "prompt_preset_changed", preset: "alternate" });
		expect(events.filter(event => event.type === "message_start" || event.type === "agent_start")).toEqual([]);
		const switchedPrompt = session.agent.state.systemPrompt.join("\n");
		expect(session.promptPreset).toBe("alternate");
		expect(switchedPrompt).toContain("alternate system prompt marker");
		expect(switchedPrompt).toContain("alternate rule marker");
		expect(switchedPrompt).not.toContain("default system prompt marker");
		expect(refreshWatchdog).toHaveBeenCalledWith(expect.stringContaining("alternate watchdog marker"));

		await session.newSession();
		expect(session.promptPreset).toBe("default");
		expect(session.agent.state.systemPrompt.join("\n")).toContain("default system prompt marker");
		expect(refreshWatchdog).toHaveBeenLastCalledWith(expect.stringContaining("default watchdog marker"));
		unsubscribe();
	});

	it("uses the newly selected memory scope in the next hot same-model request", async () => {
		const { cwd, agentDir } = await sandbox();
		const defaultDir = path.join(agentDir, "prompts", "default");
		const alternateDir = path.join(agentDir, "prompts", "alternate");
		await put(defaultDir, "SYSTEM_TEMPLATE.md", "Default persona marker");
		await put(defaultDir, "preset.yml", "memory: base-global\n");
		await put(alternateDir, "SYSTEM_TEMPLATE.md", "Alternate persona marker");
		await put(alternateDir, "preset.yml", "memory: shared-review\n");
		for (const [name, marker] of [
			["base-global", "BASE MEMORY MARKER"],
			["shared-review", "REVIEW MEMORY MARKER"],
		]) {
			const file = memoryDocumentPath(agentDir, cwd, "global", name);
			await put(path.dirname(file), path.basename(file), marker);
		}

		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		const model = getBundledModel("openai", "gpt-5.4");
		if (!model) throw new Error("Expected bundled GPT-5.4 model");
		authStorage.keys.setRuntime(model.provider, "offline-test-key");
		const requests: Context[] = [];
		const result = await createAgentSession({
			...bareSessionOptions(),
			sessionManager: SessionManager.inMemory(cwd),
			cwd,
			agentDir,
			authStorage,
			settings: Settings.isolated({ "compaction.enabled": false, "memory.backend": "local" }),
			toolNames: ["read"],
			model,
		});
		const { session } = result;
		sessions.push(session);
		session.agent.streamFn = offlineStreamFn(requests);

		await session.prompt("Use the default memory.");
		await session.waitForIdle();
		await session.setPromptPreset("alternate");
		expect(session.model?.provider).toBe(model.provider);
		expect(session.model?.id).toBe(model.id);
		await session.prompt("Use the review memory.");
		await session.waitForIdle();

		const firstSystemPrompt = requests[0]?.systemPrompt?.join("\n") ?? "";
		const secondSystemPrompt = requests[1]?.systemPrompt?.join("\n") ?? "";
		expect(firstSystemPrompt).toContain("BASE MEMORY MARKER");
		expect(firstSystemPrompt).not.toContain("REVIEW MEMORY MARKER");
		expect(secondSystemPrompt).toContain("REVIEW MEMORY MARKER");
		expect(secondSystemPrompt).not.toContain("BASE MEMORY MARKER");
	});

	it("persists the selected persona and resolved memory scope for a resumed session", async () => {
		const { cwd, agentDir } = await sandbox();
		await put(path.join(agentDir, "prompts", "default"), "preset.yml", "memory: base-global\n");
		await put(path.join(agentDir, "prompts", "alternate"), "SYSTEM_TEMPLATE.md", "resumed alternate persona");
		await put(path.join(agentDir, "prompts", "alternate"), "preset.yml", "memory: shared-review\n");
		const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
		const sessionManager = SessionManager.inMemory(cwd);
		const create = () =>
			createAgentSession({
				...bareSessionOptions(),
				sessionManager,
				cwd,
				agentDir,
				settings,
				toolNames: ["read"],
			});
		const first = await create();
		sessions.push(first.session);
		await first.session.setPromptPreset("alternate");
		expect(sessionManager.getPromptPreset()).toBe("alternate");
		expect(sessionManager.getPromptPresetMemory()).toBe("shared-review");

		const resumed = await create();
		sessions.push(resumed.session);
		expect(resumed.session.promptPreset).toBe("alternate");
		expect(resumed.session.promptPresetMemory).toBe("shared-review");
		expect(resumed.session.agent.state.systemPrompt.join("\n")).toContain("resumed alternate persona");

		const explicitlyDefault = await createAgentSession({
			...bareSessionOptions(),
			sessionManager,
			cwd,
			agentDir,
			settings,
			toolNames: ["read"],
			promptPreset: "default",
		});
		sessions.push(explicitlyDefault.session);
		expect(explicitlyDefault.session.promptPreset).toBe("default");
		expect(explicitlyDefault.session.promptPresetMemory).toBe("base-global");
	});

	it("reopens the latest startup preset after an override that sent no messages", async () => {
		const { cwd, agentDir, root } = await sandbox();
		await put(path.join(agentDir, "prompts", "default"), "SYSTEM_TEMPLATE.md", "Default startup persona");
		await put(path.join(agentDir, "prompts", "default"), "preset.yml", "memory: base-global\n");
		await put(path.join(agentDir, "prompts", "alternate"), "SYSTEM_TEMPLATE.md", "Alternate startup persona");
		await put(path.join(agentDir, "prompts", "alternate"), "preset.yml", "memory: shared-review\n");
		for (const [name, marker] of [
			["base-global", "BASE STARTUP MEMORY"],
			["shared-review", "REVIEW STARTUP MEMORY"],
		]) {
			const file = memoryDocumentPath(agentDir, cwd, "global", name);
			await put(path.dirname(file), path.basename(file), marker);
		}

		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		const model = getBundledModel("openai", "gpt-5.4");
		if (!model) throw new Error("Expected bundled GPT-5.4 model");
		authStorage.keys.setRuntime(model.provider, "offline-test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "memory.backend": "local" });
		const sessionManager = SessionManager.create(cwd, path.join(root, "sessions"));
		const requests: Context[] = [];
		const first = await createAgentSession({
			...bareSessionOptions(),
			sessionManager,
			cwd,
			agentDir,
			authStorage,
			settings,
			toolNames: ["read"],
			model,
		});
		sessions.push(first.session);
		first.session.agent.streamFn = offlineStreamFn(requests, 32);
		await first.session.prompt("Write a warm default head.");
		await first.session.waitForIdle();
		expect(requests[0]?.systemPrompt?.join("\n")).toContain("Default startup persona");

		const overridden = await createAgentSession({
			...bareSessionOptions(),
			sessionManager,
			cwd,
			agentDir,
			authStorage,
			settings,
			toolNames: ["read"],
			model,
			promptPreset: "alternate",
		});
		sessions.push(overridden.session);
		expect(overridden.session.promptPreset).toBe("alternate");
		expect(overridden.session.promptPresetMemory).toBe("shared-review");
		expect(requests).toHaveLength(1);

		const reopened = await createAgentSession({
			...bareSessionOptions(),
			sessionManager,
			cwd,
			agentDir,
			authStorage,
			settings,
			toolNames: ["read"],
			model,
		});
		sessions.push(reopened.session);
		reopened.session.agent.streamFn = offlineStreamFn(requests);
		await reopened.session.prompt("This is the first request after reopening.");
		await reopened.session.waitForIdle();

		const outgoingPrompt = requests[1]?.systemPrompt?.join("\n") ?? "";
		expect(outgoingPrompt).toContain("Alternate startup persona");
		expect(outgoingPrompt).toContain("REVIEW STARTUP MEMORY");
		expect(outgoingPrompt).not.toContain("Default startup persona");
		expect(outgoingPrompt).not.toContain("BASE STARTUP MEMORY");
		expect(reopened.session.model?.id).toBe(model.id);
	});

	it("rescope after cross-project resume uses the target preset's memory without logging the source scope", async () => {
		const { cwd: sourceCwd, root, agentDir } = await sandbox();
		const targetCwd = path.join(root, "target-workspace");
		await fs.mkdir(targetCwd, { recursive: true });
		await put(path.join(agentDir, "prompts", "source"), "SYSTEM_TEMPLATE.md", "Source project persona");
		await put(path.join(agentDir, "prompts", "source"), "preset.yml", "memory: source-scope\n");
		await put(path.join(agentDir, "prompts", "target"), "SYSTEM_TEMPLATE.md", "Target project persona");
		await put(path.join(agentDir, "prompts", "target"), "preset.yml", "memory: target-scope\n");
		for (const [cwd, name, marker] of [
			[sourceCwd, "source-scope", "SOURCE PROJECT MEMORY"],
			[targetCwd, "source-scope", "WRONG SOURCE MEMORY IN TARGET"],
			[targetCwd, "target-scope", "TARGET PROJECT MEMORY"],
		]) {
			const file = memoryDocumentPath(agentDir, cwd, "global", name);
			await put(path.dirname(file), path.basename(file), marker);
		}

		const targetManager = SessionManager.create(targetCwd, path.join(root, "sessions"));
		targetManager.appendPromptPreset("target", "target-scope");
		targetManager.appendMessage({ role: "user", content: "Target session history", timestamp: Date.now() });
		expect(targetManager.getPromptPreset()).toBe("target");
		expect(await hasPromptPreset(agentDir, "target")).toBe(true);
		const targetFile = targetManager.getSessionFile();
		await targetManager.ensureOnDisk();
		await targetManager.flush();
		await targetManager.close();
		if (!targetFile) throw new Error("Expected a persisted target session");
		expect(await Bun.file(targetFile).text()).toContain('"type":"prompt_preset"');
		const verifiedTarget = await SessionManager.open(targetFile);
		expect(verifiedTarget.getPromptPreset()).toBe("target");
		await verifiedTarget.close();

		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		const model = getBundledModel("openai", "gpt-5.4");
		if (!model) throw new Error("Expected bundled GPT-5.4 model");
		authStorage.keys.setRuntime(model.provider, "offline-test-key");
		const settings = await Settings.loadIsolated({
			cwd: sourceCwd,
			agentDir,
			inMemory: true,
			overrides: { "compaction.enabled": false, "memory.backend": "local" },
		});
		const sessionManager = SessionManager.create(sourceCwd, path.join(root, "sessions"));
		const requests: Context[] = [];
		const source = await createAgentSession({
			...bareSessionOptions(),
			sessionManager,
			cwd: sourceCwd,
			agentDir,
			authStorage,
			settings,
			toolNames: ["read"],
			model,
			promptPreset: "source",
		});
		sessions.push(source.session);
		source.session.agent.streamFn = offlineStreamFn(requests);
		const startedMemoryScopes: string[] = [];
		const startMemoryBackend = localBackend.start.bind(localBackend);
		vi.spyOn(localBackend, "start").mockImplementation(options => {
			startedMemoryScopes.push(options.session.promptPresetMemory ?? "global");
			return startMemoryBackend(options);
		});
		let inCwdChange = false;
		const presetEvents: string[] = [];
		source.session.subscribe(event => {
			if (event.type === "prompt_preset_changed") presetEvents.push(`${event.preset}:${inCwdChange}`);
		});

		expect(
			await source.session.switchSession(targetFile, {
				onCwdChange: async (newCwd, previousCwd) => {
					inCwdChange = true;
					try {
						const targetScopeActive = newCwd === targetCwd;
						expect(sessionManager.getPromptPreset()).toBe(targetScopeActive ? "target" : "source");
						expect(source.session.promptPreset).toBe(targetScopeActive ? "target" : "source");
						await rescopeSessionToCwd(source.session, settings, newCwd);
						expect(source.session.promptPreset).toBe(targetScopeActive ? "target" : "source");
						if (targetScopeActive) expect(startedMemoryScopes).not.toContain("target-scope");
						return previousCwd !== newCwd;
					} finally {
						inCwdChange = false;
					}
				},
			}),
		).toBe(true);
		expect(presetEvents).toEqual(["target:false"]);
		expect(startedMemoryScopes).toContain("target-scope");
		expect(source.session.promptPreset).toBe("target");
		expect(source.session.promptPresetMemory).toBe("target-scope");
		await source.session.prompt("Use the resumed project's scope.");
		await source.session.waitForIdle();

		const outgoingPrompt = requests.at(-1)?.systemPrompt?.join("\n") ?? "";
		expect(outgoingPrompt).toContain("Target project persona");
		expect(outgoingPrompt).toContain("TARGET PROJECT MEMORY");
		expect(outgoingPrompt).not.toContain("WRONG SOURCE MEMORY IN TARGET");
		const targetSnapshots = sessionManager.getBranch().flatMap(entry => {
			if (entry.type !== "custom" || entry.customType !== "local-memory-document-snapshot") return [];
			return [
				entry.data as {
					root: string;
					globalDocumentPath: string;
					global: string;
					project: string;
				},
			];
		});
		expect(targetSnapshots.filter(snapshot => snapshot.root === getMemoryRoot(agentDir, targetCwd))).toEqual([
			{
				root: getMemoryRoot(agentDir, targetCwd),
				globalDocumentPath: memoryDocumentPath(agentDir, targetCwd, "global", "target-scope"),
				global: "TARGET PROJECT MEMORY",
				project: "",
			},
		]);
	});

	it("records the live prompt preset on a rewound branch without dropping its model preset", async () => {
		const { cwd, agentDir } = await sandbox();
		await put(path.join(agentDir, "prompts", "default"), "SYSTEM_TEMPLATE.md", "Default before rewind");
		await put(path.join(agentDir, "prompts", "default"), "preset.yml", "memory: base-global\n");
		await put(path.join(agentDir, "prompts", "alternate"), "SYSTEM_TEMPLATE.md", "Alternate after rewind");
		await put(path.join(agentDir, "prompts", "alternate"), "preset.yml", "memory: review-scope\n");
		for (const [name, marker] of [
			["base-global", "BASE REWIND MEMORY"],
			["review-scope", "REVIEW REWIND MEMORY"],
		]) {
			const file = memoryDocumentPath(agentDir, cwd, "global", name);
			await put(path.dirname(file), path.basename(file), marker);
		}
		const settings = Settings.isolated({ "compaction.enabled": false, "memory.backend": "local" });
		const sessionManager = SessionManager.inMemory(cwd);

		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		const model = getBundledModel("openai", "gpt-5.4");
		if (!model) throw new Error("Expected bundled GPT-5.4 model");
		authStorage.keys.setRuntime(model.provider, "offline-test-key");
		const requests: Context[] = [];
		const created = await createAgentSession({
			...bareSessionOptions(),
			sessionManager,
			cwd,
			agentDir,
			authStorage,
			settings,
			toolNames: ["read"],
			model,
		});
		sessions.push(created.session);
		created.session.agent.streamFn = offlineStreamFn(requests, 32);

		await created.session.prompt("The original branch target.");
		await created.session.waitForIdle();
		const originalHeadId = sessionManager
			.getBranch()
			.findLast(entry => entry.type === "custom" && entry.customType === "committed-head")?.id;
		expect(originalHeadId).toBeDefined();
		expect(requests[0]?.systemPrompt?.join("\n")).toContain("Default before rewind");
		settings.setSessionModelPreset({ preset: "manual-override" });
		sessionManager.appendModelPreset({ preset: "manual-override" });
		await created.session.setPromptPreset("alternate");
		await created.session.prompt("Move forward with the alternate preset.");
		await created.session.waitForIdle();
		expect(requests[1]?.systemPrompt?.join("\n")).toContain("Alternate after rewind");
		await created.session.navigateTree(originalHeadId!);

		expect(sessionManager.getPromptPreset()).toBe("alternate");
		expect(sessionManager.getPromptPresetMemory()).toBe("review-scope");
		expect(sessionManager.getModelPreset()).toEqual({ preset: "manual-override" });
		created.session.agent.streamFn = offlineStreamFn(requests, 32);
		await created.session.prompt("Continue with the live preset after rewind.");
		await created.session.waitForIdle();
		const outgoingPrompt = requests.at(-1)?.systemPrompt?.join("\n") ?? "";
		expect(outgoingPrompt).toContain("Alternate after rewind");
		expect(outgoingPrompt).toContain("REVIEW REWIND MEMORY");
		expect(outgoingPrompt).not.toContain("Default before rewind");
		expect(outgoingPrompt).not.toContain("BASE REWIND MEMORY");
	});

	it("falls back to default when resuming a session whose preset directory was removed", async () => {
		const { cwd, root, agentDir } = await sandbox();
		await put(path.join(agentDir, "prompts", "default"), "SYSTEM_TEMPLATE.md", "Default after removal");
		await put(path.join(agentDir, "prompts", "default"), "preset.yml", "memory: base-global\n");
		await put(path.join(agentDir, "prompts", "deleted-scope"), "unused.md", "remove this directory");
		const baseMemory = memoryDocumentPath(agentDir, cwd, "global", "base-global");
		await put(path.dirname(baseMemory), path.basename(baseMemory), "DEFAULT MEMORY AFTER REMOVAL");

		const targetManager = SessionManager.create(cwd, path.join(root, "sessions"));
		targetManager.appendPromptPreset("deleted-scope", "deleted-memory");
		targetManager.appendMessage({ role: "user", content: "Resume after preset removal.", timestamp: Date.now() });
		const targetFile = targetManager.getSessionFile();
		await targetManager.ensureOnDisk();
		await targetManager.close();
		if (!targetFile) throw new Error("Expected a persisted target session");
		const verifiedTarget = await SessionManager.open(targetFile);
		expect(verifiedTarget.getPromptPreset()).toBe("deleted-scope");
		await verifiedTarget.close();
		await fs.rm(path.join(agentDir, "prompts", "deleted-scope"), { recursive: true, force: true });

		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		const model = getBundledModel("openai", "gpt-5.4");
		if (!model) throw new Error("Expected bundled GPT-5.4 model");
		authStorage.keys.setRuntime(model.provider, "offline-test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "memory.backend": "local" });
		const sessionManager = SessionManager.create(cwd, path.join(root, "sessions"));
		const requests: Context[] = [];
		const created = await createAgentSession({
			...bareSessionOptions(),
			sessionManager,
			cwd,
			agentDir,
			authStorage,
			settings,
			toolNames: ["read"],
			model,
		});
		sessions.push(created.session);
		created.session.agent.streamFn = offlineStreamFn(requests);

		expect(await created.session.switchSession(targetFile)).toBe(true);
		expect(created.session.promptPreset).toBe("default");
		expect(created.session.promptPresetMemory).toBe("base-global");
		expect(sessionManager.getPromptPreset()).toBe("default");
		await created.session.prompt("Use the default fallback.");
		await created.session.waitForIdle();

		const outgoingPrompt = requests.at(-1)?.systemPrompt?.join("\n") ?? "";
		expect(outgoingPrompt).toContain("Default after removal");
		expect(outgoingPrompt).toContain("DEFAULT MEMORY AFTER REMOVAL");
		expect(outgoingPrompt).not.toContain("deleted-memory");
	});
});
