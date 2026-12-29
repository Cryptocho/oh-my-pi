import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionPublisher } from "../../src/thread/session-publisher";
import { SessionBridgeClient, type SessionBridgeProtocol } from "../../src/thread/session-mirror";
import type { RemoteObject } from "../../src/thread/rpc";
import { useSessionHarness } from "../helpers/agent-session-9";

type UserMessage = Extract<AgentMessage, { role: "user" }>;

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

describe("worker session publisher", () => {
	const harness = useSessionHarness({ openai: "test-key" });

	it("publishes append and rewrite frontiers and stops raw-SSE watches on close", async () => {
		const model = getBundledModel("openai", "gpt-5.5");
		if (!model) throw new Error("Expected bundled gpt-5.5");
		const { session } = harness.create({ model, messages: [user("initial")] });
		const frames: Array<{ method: string; args: unknown[] }> = [];
		const remote = {
			notify: (method: string, ...args: unknown[]) => frames.push({ method, args }),
		} as unknown as RemoteObject<SessionBridgeProtocol>;
		const publisher = new SessionPublisher(session, new SessionBridgeClient(remote));
		harness.defer(() => publisher.close());

		session.agent.appendMessage(user("appended"));
		publisher.flush();
		expect(frames.findLast(frame => frame.method === "messages")?.args[1]).toEqual({
			kind: "append",
			messages: [session.messages[1]],
		});

		const replacement = user("replacement");
		session.agent.replaceMessages([replacement]);
		publisher.flush();
		expect(frames.findLast(frame => frame.method === "messages")?.args[1]).toEqual({
			kind: "replace",
			messages: [replacement],
		});

		const appendedEntry = user("entry one");
		session.sessionManager.appendMessage(appendedEntry);
		publisher.watch(true);
		const view = frames.findLast(frame => frame.method === "view");
		expect(view?.args[2]).toMatchObject({ kind: "append", entries: [{ message: appendedEntry }] });
		const nextEntry = user("entry two");
		session.sessionManager.appendMessage(nextEntry);
		publisher.flush();
		expect(frames.findLast(frame => frame.method === "entries")?.args[1]).toMatchObject({
			kind: "append",
			entries: [{ message: nextEntry }],
		});

		const sink = vi.fn();
		publisher.watchRawSse(sink);
		session.rawSseDebugBuffer.recordResponse({ status: 200 } as never);
		publisher.close();
		await Promise.resolve();
		expect(sink).toHaveBeenCalledTimes(1);
	});
});
