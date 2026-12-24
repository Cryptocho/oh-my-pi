import { beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-8";

const harness = useSessionHarness();
const model = getBundledModel("openai", "gpt-4o-mini");
if (!model) throw new Error("Expected bundled openai/gpt-4o-mini");

beforeAll(() => harness.authStorage.keys.setRuntime("openai", "test-key"));

function remoteSenders(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => (message.role === "user" && message.remoteSender ? [message.remoteSender] : []));
}

describe("remote sender transcript metadata", () => {
	it("keeps each sender on its exact streaming steer or queued follow-up", async () => {
		const { session } = harness.create({ model });
		vi.spyOn(session.agent, "continue").mockResolvedValue(undefined);

		await session.steer("first", undefined, { attribution: "user", remoteSender: "PhoneOwner" });
		await session.steer("second", undefined, { attribution: "user", remoteSender: "PhoneGuest" });
		await session.followUp("later", undefined, { attribution: "user", remoteSender: "QueueOwner" });

		expect(remoteSenders(session.agent.peekSteeringQueue())).toEqual(["PhoneOwner", "PhoneGuest"]);
		expect(remoteSenders(session.agent.peekFollowUpQueue())).toEqual(["QueueOwner"]);
		session.clearQueue();
	});

	it("persists the idle input username across reload without adding it to model context", async () => {
		const sessionDirectory = path.join(harness.cwd, "remote-sender-sessions");
		const manager = SessionManager.create(harness.cwd, sessionDirectory);
		await manager.flush();
		const { session, mock } = harness.create({
			agent: { convertToLlm },
			model,
			sessionManager: manager,
			mock: { handler: { content: ["answer"] } },
		});

		await session.sendUserMessage("idle phone input", {
			remoteSender: "PhoneOwner",
			remoteSenderIdentityId: "phone-owner-identity",
		});

		const stored = manager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
		expect(
			stored?.type === "message" && stored.message.role === "user" ? stored.message.remoteSender : undefined,
		).toBe("PhoneOwner");
		expect(
			stored?.type === "message" && stored.message.role === "user"
				? stored.message.remoteSenderIdentityId
				: undefined,
		).toBe("phone-owner-identity");
		expect(JSON.stringify(mock.calls.map(call => call.context.messages))).not.toContain("PhoneOwner");
		expect(JSON.stringify(mock.calls.map(call => call.context.messages))).not.toContain("phone-owner-identity");

		await manager.flush();
		const reopened = await SessionManager.open(manager.getSessionFile()!, sessionDirectory, undefined, {
			throwIfMissing: true,
		});
		const restored = reopened.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
		expect(
			restored?.type === "message" && restored.message.role === "user" ? restored.message.remoteSender : undefined,
		).toBe("PhoneOwner");
		expect(
			restored?.type === "message" && restored.message.role === "user"
				? restored.message.remoteSenderIdentityId
				: undefined,
		).toBe("phone-owner-identity");
	});
});
