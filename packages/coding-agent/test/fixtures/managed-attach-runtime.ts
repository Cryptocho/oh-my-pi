import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { convertToLlm } from "../../src/session/messages";
import { Settings } from "../../src/config/settings";
import { CURRENT_SETUP_VERSION } from "../../src/config/setup-version";
import { ModelRegistry } from "../../src/config/model-registry";
import { runRootCommand } from "../../src/main";
import { EventBus } from "../../src/utils/event-bus";
import type { AuthStorage } from "../../src/session/auth-storage";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { managedSocketPath } from "../../src/remote/attach-manager";
import { writeRemoteConfig } from "../../src/remote/store";
import { cfgSetupVersion } from "../../src/modes/settings";
import { parseArgs } from "../../src/cli/args";
import { initializeWithSettings } from "../../src/discovery";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

interface RelayFrame {
	type: string;
	id?: string;
	[key: string]: unknown;
}

const readyFile = process.env.OMP_TEST_READY_FILE;
const remoteStateFile = process.env.OMP_TEST_REMOTE_STATE_FILE;
const closeRequestFile = process.env.OMP_TEST_CLOSE_REQUEST_FILE;
const projectDir = process.env.OMP_TEST_PROJECT_DIR;
if (!readyFile || !remoteStateFile || !closeRequestFile || !projectDir) {
	throw new Error("Missing private managed-runtime fixture paths.");
}

// The managed runtime has no external provider or relay dependencies. Every
// fetch is rejected, and the Remote WebSocket below responds only in-process.
globalThis.fetch = Object.assign(
	async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]): Promise<Response> => {
		throw new Error("Network access is disabled in the managed-attach fixture.");
	},
	{
		preconnect: (
			_url: string | URL,
			_options?: { dns?: boolean; tcp?: boolean; http?: boolean; https?: boolean },
		) => {},
	},
);

function appendRemoteState(line: string): void {
	if (!remoteStateFile) throw new Error("Missing private Remote state path.");
	fs.appendFileSync(remoteStateFile, `${line}\n`);
}

let remoteSocket: OfflineRelaySocket | undefined;

class OfflineRelaySocket extends EventTarget {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	readyState = OfflineRelaySocket.CONNECTING;

	constructor(_url: string) {
		super();
		remoteSocket = this;
		queueMicrotask(() => {
			if (this.readyState !== OfflineRelaySocket.CONNECTING) return;
			this.readyState = OfflineRelaySocket.OPEN;
			this.dispatchEvent(new Event("open"));
		});
	}

	send(raw: string): void {
		if (this.readyState !== OfflineRelaySocket.OPEN) throw new Error("Fixture relay is closed.");
		const frame = JSON.parse(raw) as RelayFrame;
		switch (frame.type) {
			case "auth":
				this.deliver({
					v: 1,
					type: "authenticated",
					id: frame.id,
					connectionId: "fixture-connection",
					identityId: "fixture-owner",
					name: "Fixture owner",
					deviceId: "fixture-desktop",
					kind: "desktop",
					label: "Fixture desktop",
					computer: { computerId: "fixture-computer", label: "Fixture", enabled: true },
				});
				break;
			case "register":
				appendRemoteState("registered");
				if (process.env.OMP_TEST_MANAGED_INSTANCE !== "1") {
					const status = isRecord(frame.status) ? frame.status : undefined;
					if (typeof status?.sessionId === "string") {
						fs.writeFileSync(readyFile!, JSON.stringify({ sessionId: status.sessionId }));
					}
				}
				this.deliver({ v: 1, type: "ok", id: frame.id });
				break;
			case "deliver": {
				const payload = frame.payload;
				if (frame.to === "fixture-phone-connection" && isRecord(payload) && payload.type === "snapshot") {
					if (payload.canCloseInstance === true) appendRemoteState("close-capable");
					appendRemoteState(
						JSON.stringify(payload).includes("TASK_COMPLETED_MARKER")
							? "remote-observed-task-result"
							: "remote-snapshot-missing-result",
					);
				}
				if (
					frame.to === "fixture-phone-connection" &&
					isRecord(payload) &&
					payload.type === "ack" &&
					payload.id === "fixture-close-instance"
				) {
					appendRemoteState(payload.accepted === true ? "close-action-accepted" : "close-action-rejected");
				}
				break;
			}
		}
	}

	close(): void {
		if (this.readyState === OfflineRelaySocket.CLOSED) return;
		this.readyState = OfflineRelaySocket.CLOSED;
		appendRemoteState("closed");
		this.dispatchEvent(new Event("close"));
	}

	deliver(frame: RelayFrame): void {
		if (this.readyState !== OfflineRelaySocket.OPEN) return;
		this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) }));
	}

	requestSnapshot(sessionId: string): void {
		this.deliver({
			v: 1,
			type: "request",
			from: {
				connectionId: "fixture-phone-connection",
				identityId: "fixture-owner",
				deviceId: "fixture-phone",
				name: "Fixture phone",
			},
			payload: { type: "subscribe", id: "fixture-subscribe", sessionId },
		});
	}

	requestCloseInstance(sessionId: string): void {
		this.requestSnapshot(sessionId);
		this.deliver({
			v: 1,
			type: "request",
			from: {
				connectionId: "fixture-phone-connection",
				identityId: "fixture-owner",
				deviceId: "fixture-phone",
				name: "Fixture phone",
			},
			payload: {
				type: "action",
				id: "fixture-close-instance",
				sessionId,
				action: { kind: "close_instance" },
			},
		});
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const closeRequestPoll = setInterval(() => {
	try {
		if (!remoteSocket || !fs.existsSync(closeRequestFile)) return;
		const sessionId = fs.readFileSync(closeRequestFile, "utf8").trim();
		if (!sessionId) return;
		fs.unlinkSync(closeRequestFile);
		remoteSocket.requestCloseInstance(sessionId);
	} catch {
		// The isolated test will fail on its bounded wait if the request cannot be delivered.
	}
}, 20);
closeRequestPoll.unref();

Reflect.set(globalThis, "WebSocket", OfflineRelaySocket);

const agentDir = path.join(process.env.HOME ?? "", ".omp", "agent");
const socketId = randomUUID();
const socketPath = managedSocketPath(socketId);
await fsp.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });

const settings = await Settings.init({ cwd: projectDir, agentDir, inMemory: true });
cfgSetupVersion.set(settings, CURRENT_SETUP_VERSION);
settings.setModelRole("default", "openai/gpt-4o-mini");
await writeRemoteConfig(agentDir, {
	address: "127.0.0.1",
	identityId: "fixture-owner",
	deviceId: "fixture-desktop",
	name: "Fixture owner",
	label: "Fixture desktop",
	computer: { computerId: "fixture-computer", label: "Fixture", enabled: true },
	enabled: true,
	credentialStorage: "file",
	credential: "local-fixture-credential",
});

const authStorage: AuthStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("openai", "local-fixture-key");
const modelRegistry = new ModelRegistry(authStorage);
const model = createMockModel({
	provider: "openai",
	id: "gpt-test",
	responses: [{ content: [{ type: "toolCall", name: "work_once", arguments: {} }] }],
	handler: { content: ["TASK_COMPLETED_MARKER"] },
});
const workTool: AgentTool = {
	name: "work_once",
	label: "Work once",
	description: "A deterministic task held across local terminal loss.",
	parameters: type({}),
	execute: async () => {
		appendRemoteState("tool-started");
		await Bun.sleep(2_000);
		appendRemoteState("tool-finished");
		return { content: [{ type: "text", text: "TASK_TOOL_RESULT" }] };
	},
};
const sessionManager = SessionManager.create(projectDir, agentDir);
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "local-fixture-key",
		initialState: { model, systemPrompt: ["Fixture"], tools: [workTool], messages: [] },
		convertToLlm,
		streamFn: model.stream,
	}),
	sessionManager,
	settings,
	modelRegistry,
	toolRegistry: new Map([[workTool.name, workTool]]),
});
const eventBus = new EventBus();
const releaseSettings = initializeWithSettings(settings);
session.subscribe(event => {
	if (event.type === "message_end" && JSON.stringify(event.message).includes("TASK_COMPLETED_MARKER")) {
		remoteSocket?.requestSnapshot(session.sessionManager.getSessionId());
	}
});

try {
	await runRootCommand(parseArgs([]), {
		settings,
		discoverAuthStorage: async () => {
			return authStorage;
		},
		createAgentSession: async () => {
			return { session, setToolUIContext: () => {}, eventBus };
		},
		...(process.env.OMP_TEST_MANAGED_INSTANCE === "1"
			? {
					managedInstance: {
						instanceId: socketId,
						socketPath,
						projectIdentity: (() => {
							const stat = fs.statSync(projectDir);
							return { dev: stat.dev, ino: stat.ino };
						})(),
						onReady: async (sessionId, state, remoteInstanceId) => {
							await Bun.write(
								readyFile,
								JSON.stringify({ sessionId, state, remoteInstanceId, socketPath, socketId }),
							);
						},
						onUpdate: async () => {},
					},
				}
			: {}),
	});
} finally {
	clearInterval(closeRequestPoll);
	await session.dispose().catch(() => {});
	authStorage.close();
	releaseSettings();
}
