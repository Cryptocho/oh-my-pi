import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createAgentSession } from "../src/sdk";
import { Settings } from "../src/config/settings";
import { reset as resetCapabilities, loadCapability } from "../src/capability";
import { loadPromptTemplates } from "../src/config/prompt-templates";
import { ruleCapability, type Rule } from "../src/capability/rule";
import { slashCommandCapability, type SlashCommand } from "../src/capability/slash-command";
import { systemPromptCapability, type SystemPrompt } from "../src/capability/system-prompt";
import { discoverWatchdogFiles } from "../src/advisor/watchdog";
import { discoverSystemPromptOverride } from "../src/system-prompt";
import { hasPromptPreset, listPromptPresets, resolvePromptPresetFile } from "../src/prompt-presets";
import { lookupBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import type { SlashCommandRuntime } from "../src/slash-commands/types";
import type { AgentSession } from "../src/session/agent-session";
import { AgentStorage } from "../src/session/agent-storage";
import { SessionManager } from "../src/session/session-manager";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

import "../src/discovery/builtin";

const sandboxes: string[] = [];
const sessions: AgentSession[] = [];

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

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	AgentStorage.close();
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
		const result = await createAgentSession({
			...bareSessionOptions(),
			sessionManager: SessionManager.inMemory(),
			cwd,
			agentDir,
			settings,
			extensions: [],
			toolNames: ["read"],
		});
		const { session } = result;
		sessions.push(session);
		const refreshWatchdog = vi.spyOn(session, "setAdvisorWatchdogPrompt");
		const originalPrompt = session.agent.state.systemPrompt.join("\n");
		expect(session.promptPreset).toBe("default");
		expect(originalPrompt).toContain("default system prompt marker");
		expect(originalPrompt).toContain("default rule marker");

		await session.setPromptPreset("alternate");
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
	});
});
