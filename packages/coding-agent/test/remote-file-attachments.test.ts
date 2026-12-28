import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createRemoteDesktopHost, type RemoteSessionUi } from "../src/remote/session-host";
import { RemoteDesktopController } from "../src/remote/desktop-controller";
import type { RemoteActor, RemoteDesktopFrame } from "../src/remote/protocol";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";

const owner: RemoteActor = {
	connectionId: "phone-connection",
	identityId: "owner-identity",
	deviceId: "owner-phone",
	name: "Phone owner",
};

function request(controller: RemoteDesktopController, payload: Record<string, unknown>): void {
	controller.receive({ v: 1, type: "request", from: owner, payload });
}

function lastDelivered(frames: readonly RemoteDesktopFrame[], to: string, id: string) {
	const frame = frames.findLast(
		frame => frame.type === "deliver" && frame.to === to && "id" in frame.payload && frame.payload.id === id,
	);
	return frame?.type === "deliver" ? frame.payload : undefined;
}

const flush = () => Bun.sleep(0);

describe("remote phone file attachments", () => {
	const harness = useSessionHarness({ openai: "test-key" });

	it("delivers normal, steer, and queued files in the same model request as their text", async () => {
		const model = getBundledModel("openai", "gpt-5.5");
		if (!model) throw new Error("Expected bundled gpt-5.5");
		const modelStarts = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
		const handlers: MockHandler[] = modelStarts.map((started, index) => () => {
			started.resolve();
			return { content: [`answer-${index}`] };
		});
		const { session, mock } = harness.create({ model, mock: { responses: handlers } });
		const ui: RemoteSessionUi = {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		};
		const host = createRemoteDesktopHost(session, ui);
		const frames: RemoteDesktopFrame[] = [];
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "desktop",
			instanceId: "instance",
			send: frame => frames.push(frame),
		});
		controller.start();
		const registration = frames.findLast(frame => frame.type === "register");
		if (registration?.type === "register") controller.receive({ v: 1, type: "ok", id: registration.id });
		const sessionId = session.sessionManager.getSessionId();
		request(controller, { type: "subscribe", id: "subscribe", sessionId });
		await flush();

		try {
			const actions = [
				{ kind: "send", text: "read the normal file" },
				{ kind: "steer", text: "read the steered file" },
				{ kind: "queue", text: "read the queued file" },
			] as const;
			for (const [index, action] of actions.entries()) {
				const bytes = new TextEncoder().encode(`file body for ${action.kind}`);
				const name = `${action.kind}.txt`;
				const beginId = `${action.kind}-begin`;
				request(controller, {
					type: "file_begin",
					id: beginId,
					sessionId,
					mime: "text/plain",
					name,
					size: bytes.byteLength,
				});
				const begin = lastDelivered(frames, owner.connectionId, beginId);
				expect(begin?.type).toBe("file_upload");
				if (begin?.type !== "file_upload") throw new Error("file upload did not begin");

				const chunkId = `${action.kind}-chunk`;
				request(controller, {
					type: "file_chunk",
					id: chunkId,
					sessionId,
					transferId: begin.transferId,
					offset: 0,
					data: Buffer.from(bytes).toString("base64"),
				});
				await flush();
				expect(lastDelivered(frames, owner.connectionId, chunkId)).toMatchObject({
					type: "file_upload",
					nextOffset: bytes.byteLength,
				});

				request(controller, {
					type: "action",
					id: `${action.kind}-action`,
					sessionId,
					action: {
						...action,
						files: [{ transferId: begin.transferId }],
					},
				});
				await withTimeout(modelStarts[index]!.promise, 5_000, `${action.kind} attachment did not reach the model`);
				await withTimeout(session.waitForIdle(), 5_000, `${action.kind} attachment did not settle`);

				const modelMessages = mock.calls[index]!.context.messages as AgentMessage[];
				const serialized = JSON.stringify(modelMessages);
				expect(serialized).toContain(`file body for ${action.kind}`);
				expect(serialized).toContain(action.text);
				expect(serialized).toContain(`附件：${name}`);
			}

			const emptyTransferName = "file-only.txt";
			const emptyBeginId = "file-only-begin";
			request(controller, {
				type: "file_begin",
				id: emptyBeginId,
				sessionId,
				mime: "text/plain",
				name: emptyTransferName,
				size: 0,
			});
			const emptyBegin = lastDelivered(frames, owner.connectionId, emptyBeginId);
			expect(emptyBegin?.type).toBe("file_upload");
			if (emptyBegin?.type !== "file_upload") throw new Error("empty file upload did not begin");
			request(controller, {
				type: "action",
				id: "file-only-action",
				sessionId,
				action: { kind: "send", text: "", files: [{ transferId: emptyBegin.transferId }] },
			});
			await withTimeout(modelStarts[3]!.promise, 5_000, "file-only message did not reach the model");
			await withTimeout(session.waitForIdle(), 5_000, "file-only message did not settle");
			expect(JSON.stringify(mock.calls[3]?.context.messages)).toContain("附件：file-only.txt");
			expect(mock.calls).toHaveLength(4);
		} finally {
			controller.dispose();
		}
	});

	it("resolves an owner-selected ./../ file against the live session cwd", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "omp-owner-remote-file-"));
		const outsideFile = path.join(outside, "owner selected file.txt");
		await Bun.write(outsideFile, "owner can send this outside file");
		const started = Promise.withResolvers<void>();
		const handler: MockHandler = () => {
			started.resolve();
			return { content: ["read the attached outside file"] };
		};
		const model = getBundledModel("openai", "gpt-5.5");
		if (!model) throw new Error("Expected bundled gpt-5.5");
		const { session, mock } = harness.create({ model, mock: { responses: [handler] } });
		const host = createRemoteDesktopHost(session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
		});
		const frames: RemoteDesktopFrame[] = [];
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "desktop",
			instanceId: "instance",
			send: frame => frames.push(frame),
		});
		controller.start();
		const registration = frames.findLast(frame => frame.type === "register");
		if (registration?.type === "register") controller.receive({ v: 1, type: "ok", id: registration.id });
		const sessionId = session.sessionManager.getSessionId();
		request(controller, { type: "subscribe", id: "subscribe-owner-path", sessionId });
		await flush();

		try {
			const relative = path.relative(session.sessionManager.getCwd(), outsideFile);
			const browserReference = `.${path.sep}${relative}`;
			request(controller, {
				type: "action",
				id: "owner-parent-file",
				sessionId,
				action: { kind: "send", text: `read @"${browserReference}"` },
			});
			await withTimeout(started.promise, 5_000, "owner-selected outside file did not reach the model");
			await withTimeout(session.waitForIdle(), 5_000, "owner file request did not settle");
			expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain("owner can send this outside file");
		} finally {
			controller.dispose();
			await fs.rm(outside, { recursive: true, force: true });
		}
	});
});
