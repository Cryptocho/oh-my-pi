import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async";
import type { JobOutputSet } from "@oh-my-pi/pi-coding-agent/async/job-output";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sessionResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createInMemoryAuthStorage, createAssistantMessage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";
import * as services from "../src/launch/services";
import type { UnitSnapshot } from "../src/daemon/daemon-types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runBtwTurn } from "../src/session/btw-turn";

registerMockApi();

function toolText(message: ToolResultMessage): string {
	return message.content
		.filter((block): block is Extract<(typeof message.content)[number], { type: "text" }> => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function readCall(path: string): MockResponse {
	return { content: [{ type: "toolCall", name: "read", arguments: { path } }] };
}

const serviceSnapshot = (cwd: string): UnitSnapshot => ({
	id: "fixture-service-unit",
	kind: "proc",
	scope: { kind: "project", dir: cwd },
	key: "fixture-service",
	label: "Fixture service",
	generation: "generation-1",
	state: "ready",
	pids: [],
	createdAt: Date.now(),
	startedAt: Date.now(),
	readyAt: Date.now(),
	restartCount: 0,
	outputBytes: 0,
	leases: 1,
	policy: {
		hold: "persist",
		idleMs: 0,
		onIdle: "stop",
		restart: "no",
		survive: "none",
	},
	supervised: true,
});

describe("/btw read-only project and proc visibility", () => {
	afterEach(() => vi.restoreAllMocks());

	it("reads Main's job progress, child context and service logs while Main is blocked, without control access", async () => {
		const dir = TempDir.createSync("omp-btw-proc-read-");
		const authStorage = createInMemoryAuthStorage();
		const registry = AgentRegistry.global();
		const mainStarted = Promise.withResolvers<void>();
		const mainGate = Promise.withResolvers<MockResponse>();
		const jobStarted = Promise.withResolvers<void>();
		const jobGate = Promise.withResolvers<string>();
		const childId = "BtwReadChild";
		const serviceLog = dir.join("service.log");
		const serviceLogText = "fixture-service-log-visible";
		const sourceFile = dir.join("project-note.ts");
		const projectNote = "project-file-visible-to-btw";
		await Bun.write(sourceFile, projectNote);
		await Bun.write(serviceLog, serviceLogText);

		const service = serviceSnapshot(dir.path());
		const listServices = vi.spyOn(services, "listServicesTolerant").mockResolvedValue({ services: [service] });
		vi.spyOn(services, "serviceLogPath").mockResolvedValue(serviceLog);
		vi.spyOn(services, "serviceUnitLogPath").mockReturnValue(serviceLog);
		vi.spyOn(services, "serviceLogsWithRows").mockResolvedValue({ text: serviceLogText });

		const killPath = "proc://main-progress-job/kill";
		const serviceModePath = "proc://fixture-service/mode";
		const readPaths = [
			sourceFile,
			"proc://",
			"proc://main-progress-job",
			"proc://main-progress-job/streams",
			"proc://main-progress-job/streams/0",
			`history://${childId}`,
			"history://current?turns=-1",
			`agent://${childId}`,
			"proc://fixture-service",
		];
		const streamOutput = "main-job-stream-visible";
		const outputs: JobOutputSet = {
			list: async () => [
				{
					id: 0,
					kind: "output",
					label: "main job output",
					lines: 1,
					partial: false,
					firstKeptLine: 1,
					bytes: Buffer.byteLength(streamOutput),
					open: true,
					binary: false,
				},
			],
			readLines: async () => ({
				from: 1,
				lines: [streamOutput],
				clipped: [],
				firstKeptLine: 1,
				total: 1,
				partial: false,
				open: true,
				binary: false,
			}),
		};
		const readAndAttemptKill: MockResponse = {
			content: [
				{ type: "toolCall", name: "read", arguments: { path: killPath } },
				{
					type: "toolCall",
					name: "write",
					arguments: { path: killPath, content: "" },
				},
			],
			stopReason: "toolUse",
		};
		const mock = createMockModel({
			responses: [
				async () => {
					mainStarted.resolve();
					return mainGate.promise;
				},
				...readPaths.map(readCall),
				readAndAttemptKill,
				readCall(serviceModePath),
				{ content: ["I checked the requested read-only project and process details."] },
			] satisfies MockHandler[],
		});
		let session: AgentSession | undefined;
		let mainTurn: Promise<boolean> | undefined;
		let jobManager: AsyncJobManagerApi | undefined;
		try {
			authStorage.keys.setRuntime("mock", "test-key");
			const { session: created } = await createAgentSession({
				...LEAN_STARTUP,
				cwd: dir.path(),
				agentDir: dir.path(),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
				model: mock,
				getApiKey: () => "test-key",
				agentRegistry: registry,
				sessionManager: SessionManager.inMemory(dir.path()),
				settings: Settings.isolated({
					"features.precise": false,
					"compaction.enabled": false,
					"compaction.experimentalContextManagement": true,
					"launch.enabled": true,
				}),
				autoTitle: false,
				showsTitle: false,
			});
			session = created;
			expect(created.getAgentId()).toBe("Main");
			jobManager = created.asyncJobManager;
			if (!jobManager) throw new Error("Expected the root session to own its async job manager");

			const jobId = jobManager.register(
				"task",
				"Child progress job",
				async ({ reportProgress }) => {
					await reportProgress("Child is inspecting files", { output: "partial child output" });
					jobStarted.resolve();
					return jobGate.promise;
				},
				{ id: "main-progress-job", ownerId: "Main", agentId: childId, outputs },
			);
			await jobStarted.promise;
			jobManager.publishCompleted(
				"bash",
				"Private other-owner job",
				{ text: "must not be exposed" },
				{
					id: "other-owner-job",
					ownerId: "Other",
				},
			);

			const now = Date.now();
			const childMessages: Message[] = [
				{ role: "user", content: [{ type: "text", text: "child-history-marker" }], timestamp: now },
				createAssistantMessage("child-progress-marker\nchild-result-marker"),
			];
			registry.register({
				id: childId,
				displayName: "task",
				kind: "sub",
				parentId: "Main",
				session: { messages: childMessages } as unknown as AgentSession,
				status: "running",
				activity: "reading project context",
			});

			mainTurn = session.prompt("main-blocked-sentinel");
			await mainStarted.promise;
			expect(session.isStreaming).toBe(true);

			const btw = await runBtwTurn(session, {
				question: "BTW inspect the project file, child, Main's job progress, and the service log.",
				conversationKey: "btw:read-only-proc",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			});

			expect(btw.replyText).toContain("I checked the requested read-only");
			expect(session.isStreaming).toBe(true);
			const mainTranscript = JSON.stringify(session.messages);
			expect(mainTranscript).toContain("main-blocked-sentinel");
			expect(mainTranscript).not.toContain("BTW inspect the project file");
			expect(mainTranscript).not.toContain(projectNote);
			expect(jobManager.getJob(jobId)?.status).toBe("running");
			expect(registry.get(childId)?.status).toBe("running");
			expect(listServices).toHaveBeenCalled();

			const results = mock.calls.flatMap(call =>
				call.context.messages.filter((message): message is ToolResultMessage => message.role === "toolResult"),
			);
			const visibleResults = results.map(toolText).join("\n");
			expect(visibleResults).toContain(projectNote);
			expect(visibleResults).toContain("main-progress-job");
			expect(visibleResults).toContain("partial child output");
			expect(visibleResults).toContain(streamOutput);
			expect(visibleResults).not.toContain(`${childId} [task] running`);
			expect(visibleResults).toContain("child-history-marker");
			expect(visibleResults).toContain("child-progress-marker");
			expect(visibleResults).toContain("child-result-marker");
			expect(visibleResults).toContain("main-blocked-sentinel");
			expect(visibleResults).toContain(serviceLogText);
			expect(visibleResults).not.toContain("must not be exposed");
			expect(visibleResults).toContain("did not stop anything");
			expect(visibleResults).toContain("write does not run in a side turn");
			expect(visibleResults).toContain("is write-only");
		} finally {
			mainGate.resolve({ content: ["Main finished after the side read."] });
			await mainTurn?.catch(() => {});
			jobGate.resolve("child task complete");
			await jobManager?.getJob("main-progress-job")?.promise;
			registry.unregister(childId);
			await session?.dispose();
			authStorage.close();
			dir.removeSync();
		}
	});

	it("keeps an explicitly unowned Main proc view from falling back to the BTW identity", async () => {
		const jobs = new AsyncJobManager({});
		jobs.publishCompleted("bash", "Unowned job", { text: "unowned-job-visible" }, { id: "unowned-job" });
		jobs.publishCompleted(
			"bash",
			"BTW-owned job",
			{ text: "btw-owned-job-hidden" },
			{ id: "btw-owned-job", ownerId: "btw" },
		);
		const session = {
			cwd: process.cwd(),
			hasUI: false,
			settings: Settings.isolated({ "launch.enabled": false }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getAgentId: () => "btw",
			procReadOwnerId: null,
			agentRegistry: new AgentRegistry(),
			asyncJobManager: jobs,
		} satisfies ToolSession;

		try {
			const context = sessionResolveContext(session);
			const result = await new ProcProtocolHandler().resolve(parseInternalUrl("proc://"), context);
			expect(result.content).toContain("unowned-job");
			expect(result.content).not.toContain("btw-owned-job");
		} finally {
			await jobs.dispose({ timeoutMs: 1000 });
		}
	});
});
