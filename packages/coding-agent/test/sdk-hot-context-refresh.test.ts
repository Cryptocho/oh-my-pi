import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ContextUpdateDetails } from "../src/session/session-context";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const UPDATED_SOURCES = [
	"AGENTS_RELOADED_FROM_OTHER_SESSION",
	"RULES_RELOADED_FROM_OTHER_SESSION",
	"GLOBAL_MEMORY_RELOADED_FROM_OTHER_SESSION",
	"PROJECT_MEMORY_RELOADED_FROM_OTHER_SESSION",
];

interface ProjectHarness {
	kit: LeanSessionKit;
	cwd: string;
	agentDir: string;
}

async function withProjectHarness(
	prefix: string,
	run: (harness: ProjectHarness) => Promise<void>,
	projectName = "project",
): Promise<void> {
	const kit = new LeanSessionKit(prefix, { keys: ["openai"] });
	try {
		const cwd = kit.dir.join(projectName);
		const agentDir = kit.dir.join("agent");
		await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
		await Bun.write(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
		await run({ kit, cwd, agentDir });
	} finally {
		await kit[Symbol.asyncDispose]();
	}
}

function contextUpdateDetails(entry: unknown): ContextUpdateDetails | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const candidate = entry as { type?: unknown; customType?: unknown; details?: unknown };
	if (candidate.type !== "custom_message" || candidate.customType !== "context-update") return undefined;
	return candidate.details as ContextUpdateDetails | undefined;
}

describe("SDK hot context provider contract", () => {
	it("delivers external AGENTS/RULES/global/project-memory edits once and keeps them through compaction resume", async () => {
		await withProjectHarness("omp-hot-context-provider-", async ({ kit, cwd, agentDir }) => {
			const sessionDir = kit.dir.join("sessions");
			const sessionManager = SessionManager.create(cwd, sessionDir);
			const settings = Settings.isolated({ "compaction.keepRecentTokens": 1 });
			cfgMemoryBackend.set(settings, "local");
			const globalMemory = memoryDocumentPath(agentDir, cwd, "global");
			const projectMemory = memoryDocumentPath(agentDir, cwd, "project");
			await Bun.write(path.join(cwd, ".omp", "AGENTS.md"), "AGENTS_INITIAL");
			await Bun.write(path.join(cwd, ".omp", "RULES.md"), "RULES_INITIAL");
			await Bun.write(globalMemory, "GLOBAL_MEMORY_INITIAL");
			await Bun.write(projectMemory, "PROJECT_MEMORY_INITIAL");

			const requests: string[] = [];
			const mainProvider = createMockModel({
				handler: context => {
					requests.push(JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages }));
					return { content: ["ok"] };
				},
			});
			const main = await kit.start({
				cwd,
				agentDir,
				sessionManager,
				settings,
				contextFiles: undefined,
				rules: undefined,
			});
			main.agent.streamFn = mainProvider.stream;
			await main.prompt("first request");
			await main.waitForIdle();
			expect(requests[0]).toContain("AGENTS_INITIAL");

			const writer = await kit.start({
				cwd,
				agentDir,
				sessionManager: SessionManager.inMemory(cwd),
				settings: Settings.isolated({}),
				contextFiles: undefined,
				rules: undefined,
			});
			writer.agent.streamFn = createMockModel({
				handler: async () => {
					await Bun.write(path.join(cwd, ".omp", "AGENTS.md"), UPDATED_SOURCES[0]!);
					await Bun.write(path.join(cwd, ".omp", "RULES.md"), UPDATED_SOURCES[1]!);
					await Bun.write(globalMemory, UPDATED_SOURCES[2]!);
					await Bun.write(projectMemory, UPDATED_SOURCES[3]!);
					return { content: ["wrote shared files"] };
				},
			}).stream;
			await writer.prompt("update shared files");
			await writer.waitForIdle();

			await main.prompt("next request");
			await main.waitForIdle();
			expect(requests).toHaveLength(2);
			for (const source of UPDATED_SOURCES) expect(requests[1]).toContain(source);
			const mainContextUpdates = sessionManager
				.getBranch()
				.filter(entry => entry.type === "custom_message" && entry.customType === "context-update");
			expect(
				mainContextUpdates.filter(entry => {
					const details = contextUpdateDetails(entry);
					return (
						details?.key.includes("AGENTS.md") && details.audience === "main" && details.baselineOnly !== true
					);
				}),
			).toHaveLength(1);

			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("expected persisted session file");
			await main.compact();
			await main.forceHeadFold();
			await main.prompt("commit compacted source baseline");
			await main.waitForIdle();
			expect(
				sessionManager.getBranch().filter(entry => {
					const details = contextUpdateDetails(entry);
					return details?.key === `memory:global:${path.resolve(globalMemory)}` && details.foldedHead === true;
				}),
			).not.toHaveLength(0);
			await main.dispose();
			await Bun.write(globalMemory, `${UPDATED_SOURCES[2]}\nGLOBAL_MEMORY_RESUME_C`);
			const resumedManager = await SessionManager.open(sessionFile);
			const resumedSettings = Settings.isolated({});
			cfgMemoryBackend.set(resumedSettings, "local");
			const resumed = await kit.start({
				cwd,
				agentDir,
				sessionManager: resumedManager,
				settings: resumedSettings,
				contextFiles: undefined,
				rules: undefined,
			});
			resumed.agent.streamFn = mainProvider.stream;
			await resumed.prompt("after compaction resume");
			await resumed.waitForIdle();
			const resumedRequest = requests.at(-1) ?? "";
			for (const source of UPDATED_SOURCES) expect(resumedRequest).toContain(source);
			expect(resumedRequest).toContain("GLOBAL_MEMORY_RESUME_C");
			await Bun.write(globalMemory, "GLOBAL_MEMORY_RESUME_C\nGLOBAL_MEMORY_FINAL_D");
			await resumed.prompt("after second memory edit");
			await resumed.waitForIdle();
			const finalMemoryRequest = requests.at(-1) ?? "";
			expect(finalMemoryRequest).toContain("-GLOBAL_MEMORY_RELOADED_FROM_OTHER_SESSION");
			expect(finalMemoryRequest).toContain("+GLOBAL_MEMORY_FINAL_D");
		});
	}, 30_000);

	it("applies WATCHDOG.yml shared instruction edits on the next live Advisor model step", async () => {
		const kit = new LeanSessionKit("omp-watchdog-hot-context-", { keys: ["openai"] });
		try {
			const cwd = kit.dir.join("project");
			const agentDir = kit.dir.join("agent");
			await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
			await Bun.write(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
			const watchdogFile = path.join(cwd, ".omp", "WATCHDOG.yml");
			const watchdogMarkdown = path.join(cwd, ".omp", "WATCHDOG.md");
			const probe = path.join(cwd, "unrelated.txt");
			const globalMemory = memoryDocumentPath(agentDir, cwd, "global");
			const projectMemory = memoryDocumentPath(agentDir, cwd, "project");
			await Bun.write(
				watchdogFile,
				"instructions: WATCHDOG_SHARED_INITIAL\nadvisors:\n  - name: Supervisor\n    tools: [read]\n    reviewInterval: 1\n    syncBacklog: off\n    instructions: ADVISOR_INSTRUCTION_INITIAL\n",
			);
			await Bun.write(watchdogMarkdown, "WATCHDOG_MD_INITIAL");
			await Bun.write(probe, "UNRELATED_READER_RESULT");
			await Bun.write(globalMemory, "GLOBAL_MEMORY_INITIAL");
			await Bun.write(projectMemory, "PROJECT_MEMORY_INITIAL");
			const settings = Settings.isolated({});
			cfgAdvisorEnabled.set(settings, true);
			cfgMemoryBackend.set(settings, "local");
			settings.setModelRole("advisor", "openai/gpt-4o-mini");
			const session = await kit.start({
				cwd,
				agentDir,
				sessionManager: SessionManager.inMemory(cwd),
				settings,
				contextFiles: undefined,
				rules: undefined,
			});
			const mainRequests: string[] = [];
			session.agent.streamFn = createMockModel({
				handler: context => {
					mainRequests.push(JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages }));
					return { content: ["FINAL_RESULT"] };
				},
			}).stream;
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("expected active Supervisor Advisor");
			const advisorRequests: string[] = [];
			advisor.streamFn = createMockModel({
				handler: async context => {
					advisorRequests.push(JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages }));
					if (advisorRequests.length === 1) {
						await Bun.write(
							watchdogFile,
							"instructions: WATCHDOG_SHARED_UPDATED\nadvisors:\n  - name: Supervisor\n    tools: []\n    reviewInterval: 1\n    syncBacklog: off\n    instructions: ADVISOR_INSTRUCTION_UPDATED\n",
						);
						await Bun.write(watchdogMarkdown, "WATCHDOG_MD_UPDATED");
						await Bun.write(globalMemory, "GLOBAL_MEMORY_INITIAL\nGLOBAL_MEMORY_UPDATED");
						await Bun.write(projectMemory, "PROJECT_MEMORY_INITIAL\nPROJECT_MEMORY_UPDATED");
						return {
							content: [
								{
									type: "toolCall",
									name: "read",
									arguments: { path: "unrelated.txt" },
								},
							],
						};
					}
					return { content: ["REVIEW_ACCEPTED"] };
				},
			}).stream;

			await session.prompt("Review the answer.");
			await session.waitForIdle();

			expect(mainRequests).toHaveLength(1);
			expect(advisorRequests).toHaveLength(2);
			expect(session.getAdvisorAgent()?.state.tools.some(tool => tool.name === "read")).toBe(false);
			expect(advisorRequests[0]).toContain("WATCHDOG_SHARED_INITIAL");
			expect(advisorRequests[0]).toContain("ADVISOR_INSTRUCTION_INITIAL");
			expect(advisorRequests[0]).toContain("WATCHDOG_MD_INITIAL");
			expect(advisorRequests[1]).toContain("WATCHDOG_SHARED_UPDATED");
			expect(advisorRequests[1]).toContain("ADVISOR_INSTRUCTION_UPDATED");
			expect(advisorRequests[1]).toContain("WATCHDOG_MD_UPDATED");
			expect(advisorRequests[1]).toContain("GLOBAL_MEMORY_UPDATED");
			expect(advisorRequests[1]).toContain("PROJECT_MEMORY_UPDATED");
			session.setAdvisorEnabled(false);
			expect(session.isAdvisorEnabled()).toBe(false);
			await session.prompt("check Main audience");
			await session.waitForIdle();
			expect(mainRequests).toHaveLength(2);
			expect(mainRequests[1]).toContain("GLOBAL_MEMORY_UPDATED");
			expect(mainRequests[1]).toContain("PROJECT_MEMORY_UPDATED");
			expect(mainRequests[1]).not.toContain("WATCHDOG_SHARED_UPDATED");
			expect(mainRequests[1]).not.toContain("ADVISOR_INSTRUCTION_UPDATED");
			expect(mainRequests[1]).not.toContain("WATCHDOG_MD_UPDATED");
			const sharedUpdates = session.sessionManager.getBranch().filter(entry => {
				const details = contextUpdateDetails(entry);
				return (
					details?.key === "watchdog-config:shared" &&
					details.audience === "advisor" &&
					details.baselineOnly !== true
				);
			});
			expect(sharedUpdates).toHaveLength(1);
			expect(
				session.sessionManager.getBranch().filter(entry => {
					const details = contextUpdateDetails(entry);
					return (
						details?.key === "watchdog-config:advisor:Supervisor" &&
						details.audience === "advisor" &&
						details.advisorName === "Supervisor" &&
						details.baselineOnly !== true
					);
				}),
			).toHaveLength(1);
			const markdownUpdates = session.sessionManager.getBranch().filter(entry => {
				const details = contextUpdateDetails(entry);
				return (
					details?.key === `watchdog:${path.resolve(watchdogMarkdown)}` &&
					details.audience === "advisor" &&
					details.baselineOnly !== true
				);
			});
			expect(markdownUpdates).toHaveLength(1);
			for (const [file, scope, audience] of [
				[globalMemory, "global", "advisor"],
				[globalMemory, "global", "main"],
				[projectMemory, "project", "advisor"],
				[projectMemory, "project", "main"],
			] as const) {
				expect(
					session.sessionManager.getBranch().filter(entry => {
						const details = contextUpdateDetails(entry);
						return (
							details?.key === `memory:${scope}:${path.resolve(file)}` &&
							details.audience === audience &&
							details.baselineOnly !== true
						);
					}),
				).toHaveLength(1);
			}
		} finally {
			await kit[Symbol.asyncDispose]();
		}
	}, 30_000);

	it("re-resolves CLI preset snapshots, adds a new linked model preset, and follows its memory scope on resume", async () => {
		const kit = new LeanSessionKit("omp-preset-hot-context-", { keys: ["openai"] });
		try {
			const cwd = kit.dir.join("project");
			const agentDir = kit.dir.join("agent");
			await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
			await Bun.write(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
			const presetDirectory = path.join(agentDir, "prompts", "chat");
			const presetFile = path.join(presetDirectory, "preset.yml");
			await Bun.write(presetFile, "memory: first-scope\n");
			await Bun.write(memoryDocumentPath(agentDir, cwd, "global", "first-scope"), "FIRST_SCOPE_MEMORY");
			await Bun.write(memoryDocumentPath(agentDir, cwd, "global", "second-scope"), "SECOND_SCOPE_MEMORY");
			const settings = Settings.isolated({ "compaction.keepRecentTokens": 1 });
			cfgMemoryBackend.set(settings, "local");
			cfgModelPresets.setEntry(settings, "linked-model", {
				modelRoles: { default: "openai/gpt-5.4" },
			});
			let updatePresetDuringCredentialLookup = false;
			const dispatches: Array<{ modelId: string | undefined; context: string }> = [];
			const session = await kit.start({
				cwd,
				agentDir,
				sessionManager: SessionManager.create(cwd, kit.dir.join("sessions")),
				settings,
				promptPreset: "chat",
				promptPresetConfig: { memory: "first-scope" },
				promptPresetConfigFromDisk: true,
				promptPresetModelLinkFollowsConfig: true,
				contextFiles: undefined,
				rules: undefined,
				getApiKey: async () => {
					if (updatePresetDuringCredentialLookup) {
						updatePresetDuringCredentialLookup = false;
						await Bun.write(presetFile, "modelPreset: linked-model\nmemory: second-scope\n");
					}
					return "test-key";
				},
			});
			const provider = createMockModel({
				handler: context => {
					dispatches.push({
						modelId: session.model?.id,
						context: JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages }),
					});
					return { content: ["ok"] };
				},
			});
			session.agent.streamFn = provider.stream;
			updatePresetDuringCredentialLookup = true;

			await session.prompt("first linked-model step");
			await session.waitForIdle();

			expect(dispatches).toHaveLength(1);
			expect(dispatches[0]?.modelId).toBe("gpt-5.4");
			expect(session.promptPresetMemory).toBe("second-scope");
			expect(dispatches[0]?.context).toContain("SECOND_SCOPE_MEMORY");
			expect(dispatches[0]?.context).not.toContain("FIRST_SCOPE_MEMORY");

			const sessionFile = session.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("expected persisted preset session");
			await session.dispose();
			await Bun.write(presetFile, "modelPreset: linked-model\nmemory: third-scope\n");
			await Bun.write(memoryDocumentPath(agentDir, cwd, "global", "third-scope"), "THIRD_SCOPE_MEMORY");
			const resumedManager = await SessionManager.open(sessionFile);
			const resumedSettings = Settings.isolated({});
			cfgMemoryBackend.set(resumedSettings, "local");
			cfgModelPresets.setEntry(resumedSettings, "linked-model", {
				modelRoles: { default: "openai/gpt-5.4" },
			});
			const resumed = await kit.start({
				cwd,
				agentDir,
				sessionManager: resumedManager,
				settings: resumedSettings,
				promptPreset: "chat",
				promptPresetConfig: { modelPreset: "linked-model", memory: "third-scope" },
				promptPresetConfigFromDisk: true,
				promptPresetModelLinkFollowsConfig: true,
				contextFiles: undefined,
				rules: undefined,
			});
			resumed.agent.streamFn = provider.stream;
			await resumed.prompt("after preset resume");
			await resumed.waitForIdle();

			expect(dispatches.at(-1)?.modelId).toBe("gpt-5.4");
			expect(resumed.promptPresetMemory).toBe("third-scope");
			expect(dispatches.at(-1)?.context).toContain("THIRD_SCOPE_MEMORY");
			expect(dispatches.at(-1)?.context).not.toContain("SECOND_SCOPE_MEMORY");
		} finally {
			await kit[Symbol.asyncDispose]();
		}
	}, 30_000);

	it("keeps programmatic preset snapshots and explicit model/memory overrides pinned", async () => {
		const kit = new LeanSessionKit("omp-preset-explicit-", { keys: ["openai"] });
		try {
			const cwd = kit.dir.join("project");
			const agentDir = kit.dir.join("agent");
			await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
			await Bun.write(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
			const presetFile = path.join(agentDir, "prompts", "chat", "preset.yml");
			await Bun.write(presetFile, "modelPreset: disk-model\nmemory: disk-scope\n");
			await Bun.write(memoryDocumentPath(agentDir, cwd, "global", "manual-scope"), "MANUAL_MEMORY");
			await Bun.write(memoryDocumentPath(agentDir, cwd, "global", "disk-scope"), "DISK_MEMORY");
			const settings = Settings.isolated({});
			cfgMemoryBackend.set(settings, "local");
			cfgModelPresets.setEntry(settings, "explicit-model", {
				modelRoles: { default: "openai/gpt-5.5" },
			});
			cfgModelPresets.setEntry(settings, "disk-model", {
				modelRoles: { default: "openai/gpt-5.4" },
			});
			const requests: string[] = [];
			const session = await kit.start({
				cwd,
				agentDir,
				sessionManager: SessionManager.inMemory(cwd),
				settings,
				promptPreset: "chat",
				model: getBundledModel("openai", "gpt-5.5"),
				modelPreset: "explicit-model",
				promptPresetConfig: { modelPreset: "explicit-model", memory: "manual-scope" },
				promptPresetMemory: "manual-scope",
				contextFiles: undefined,
				rules: undefined,
			});
			session.agent.streamFn = createMockModel({
				handler: context => {
					requests.push(JSON.stringify({ model: session.model?.id, context: context.systemPrompt }));
					return { content: ["ok"] };
				},
			}).stream;

			await Bun.write(presetFile, "modelPreset: disk-model\nmemory: disk-scope\n");
			await session.prompt("explicit overrides");
			await session.waitForIdle();

			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain("gpt-5.5");
			expect(requests[0]).toContain("MANUAL_MEMORY");
			expect(requests[0]).not.toContain("DISK_MEMORY");
			expect(session.promptPresetMemory).toBe("manual-scope");
		} finally {
			await kit[Symbol.asyncDispose]();
		}
	}, 30_000);

	it("uses a default preset file until a named override is created, then returns to default when removed", async () => {
		const kit = new LeanSessionKit("omp-preset-file-inheritance-", { keys: ["openai"] });
		try {
			const cwd = kit.dir.join("project");
			const agentDir = kit.dir.join("agent");
			const defaultDirectory = path.join(agentDir, "prompts", "default");
			const chatDirectory = path.join(agentDir, "prompts", "chat");
			const template = path.join(defaultDirectory, "SYSTEM_TEMPLATE.md");
			const override = path.join(chatDirectory, "SYSTEM_TEMPLATE.md");
			await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
			await Bun.write(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
			await Bun.write(template, "DEFAULT_TEMPLATE");
			await fs.mkdir(chatDirectory, { recursive: true });
			let overrideAction: "create" | "remove" | undefined;
			const requests: string[] = [];
			const session = await kit.start({
				cwd,
				agentDir,
				sessionManager: SessionManager.inMemory(cwd),
				settings: Settings.isolated({}),
				promptPreset: "chat",
				promptFiles: {},
				contextFiles: undefined,
				rules: undefined,
				getApiKey: async () => {
					if (overrideAction === "create") {
						overrideAction = undefined;
						await Bun.write(override, "CHAT_OVERRIDE_TEMPLATE");
					} else if (overrideAction === "remove") {
						overrideAction = undefined;
						await fs.rm(override);
					}
					return "test-key";
				},
			});
			session.agent.streamFn = createMockModel({
				handler: context => {
					requests.push((context.systemPrompt ?? []).join("\\n"));
					return { content: ["ok"] };
				},
			}).stream;

			overrideAction = "create";
			await session.prompt("create override");
			await session.waitForIdle();
			overrideAction = "remove";
			await session.prompt("remove override");
			await session.waitForIdle();

			expect(requests).toHaveLength(2);
			expect(requests[0]).toContain("CHAT_OVERRIDE_TEMPLATE");
			expect(requests[0]).not.toContain("DEFAULT_TEMPLATE");
			expect(requests[1]).toContain("DEFAULT_TEMPLATE");
			expect(requests[1]).not.toContain("CHAT_OVERRIDE_TEMPLATE");
		} finally {
			await kit[Symbol.asyncDispose]();
		}
	}, 30_000);

	it("keeps Advisor-only source baselines when Main deduplicates an additional-root AGENTS file", async () => {
		const kit = new LeanSessionKit("omp-advisor-source-union-", { keys: ["openai"] });
		try {
			const cwd = kit.dir.join("primary");
			const additional = kit.dir.join("additional");
			const agentDir = kit.dir.join("agent");
			await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
			await Bun.write(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
			const primaryText = "PRIMARY_AGENT_RULE";
			await Bun.write(path.join(cwd, "AGENTS.md"), primaryText);
			await Bun.write(path.join(additional, "AGENTS.md"), `${primaryText}\n\nEXTRA_ADDITIONAL_RULE`);
			const settings = Settings.isolated({});
			cfgAdvisorEnabled.set(settings, true);
			settings.setModelRole("advisor", "openai/gpt-4o-mini");
			const session = await kit.start({
				cwd,
				agentDir,
				additionalDirectories: [additional],
				sessionManager: SessionManager.inMemory(cwd),
				settings,
				contextFiles: undefined,
				rules: undefined,
			});
			const mainRequests: string[] = [];
			const advisorRequests: string[] = [];
			session.agent.streamFn = createMockModel({
				handler: context => {
					mainRequests.push(JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages }));
					return { content: ["MAIN_FINAL"] };
				},
			}).stream;
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("expected active default Advisor");
			advisor.streamFn = createMockModel({
				handler: context => {
					advisorRequests.push(JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages }));
					return { content: ["ADVISOR_REVIEW"] };
				},
			}).stream;

			await session.prompt("first turn");
			await session.waitForIdle();
			expect(mainRequests[0]).toContain("EXTRA_ADDITIONAL_RULE");
			expect(advisorRequests[0]).toContain("PRIMARY_AGENT_RULE");
			expect(advisorRequests[0]).not.toContain("EXTRA_ADDITIONAL_RULE");

			await fs.rm(path.join(cwd, "AGENTS.md"));
			await session.prompt("after primary source removal");
			await session.waitForIdle();

			expect(mainRequests).toHaveLength(2);
			expect(mainRequests[1]).toContain("EXTRA_ADDITIONAL_RULE");
			expect(mainRequests[1]).not.toContain("source was removed");
			expect(advisorRequests).toHaveLength(2);
			expect(advisorRequests[1]).toContain("source was removed");
			expect(advisorRequests[1]).toContain("AGENTS.md");
		} finally {
			await kit[Symbol.asyncDispose]();
		}
	}, 30_000);

	it("rebuilds a stale warm model head when switching back after an AGENTS update", async () => {
		const kit = new LeanSessionKit("omp-warm-head-hot-context-", { keys: ["openai"] });
		try {
			const cwd = kit.dir.join("project");
			const agentDir = kit.dir.join("agent");
			await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
			await Bun.write(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
			const agents = path.join(cwd, ".omp", "AGENTS.md");
			await Bun.write(agents, "WARM_HEAD_RULE_V1");
			const session = await kit.start({
				cwd,
				agentDir,
				sessionManager: SessionManager.inMemory(cwd),
				settings: Settings.isolated({}),
				contextFiles: undefined,
				rules: undefined,
			});
			const requests: Array<{ modelId: string | undefined; context: string }> = [];
			session.agent.streamFn = createMockModel({
				handler: context => {
					requests.push({
						modelId: session.model?.id,
						context: JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages }),
					});
					return { content: ["ok"] };
				},
			}).stream;

			await session.prompt("head A");
			await session.waitForIdle();
			await Bun.write(agents, "WARM_HEAD_RULE_V2");
			await session.setModel(getBundledModel("openai", "gpt-5.4"), "default", { persist: false });
			await session.prompt("head B");
			await session.waitForIdle();
			await Bun.write(agents, "WARM_HEAD_RULE_V3");
			await session.setModel(getBundledModel("openai", "gpt-4o-mini"), "default", { persist: false });
			await session.prompt("return to warm head A");
			await session.waitForIdle();

			expect(requests.map(request => request.modelId)).toEqual(["gpt-4o-mini", "gpt-5.4", "gpt-4o-mini"]);
			expect(requests[0]?.context).toContain("WARM_HEAD_RULE_V1");
			expect(requests[1]?.context).toContain("WARM_HEAD_RULE_V2");
			expect(requests[2]?.context).toContain("WARM_HEAD_RULE_V3");
			expect(requests[2]?.context).not.toContain("WARM_HEAD_RULE_V1");
		} finally {
			await kit[Symbol.asyncDispose]();
		}
	}, 30_000);
});
