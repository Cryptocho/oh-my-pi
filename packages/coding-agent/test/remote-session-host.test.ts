import { describe, expect, test } from "bun:test";
import type { AgentSession } from "../src/session/agent-session";
import { createRemoteDesktopHost, type RemoteSessionUi } from "../src/remote/session-host";
import type { RemoteActionAuthorization, RemoteActor } from "../src/remote/protocol";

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

function fakeSession(sendUserMessage: (options: { onPromptAccepted?: () => void }) => Promise<void>): AgentSession {
	return {
		sessionManager: {
			getSessionId: () => "session-1",
			branchNavigationRevision: 0,
		},
		messages: [],
		promptPresetAgentDir: "/missing-prompt-presets",
		sendUserMessage: async (_content: unknown, options: { onPromptAccepted?: () => void }) =>
			await sendUserMessage(options),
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

describe("remote session host", () => {
	test("reports send acceptance only after the prompt is admitted", async () => {
		let admitted = false;
		const session = fakeSession(async options => {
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
});
