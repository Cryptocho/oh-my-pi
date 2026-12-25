import { expect, test } from "bun:test";
import type { RpcExtensionUIResponse } from "../../src/modes/rpc/rpc-types";
import {
	requestRpcAskDialog,
	requestRpcFormDialog,
	type PendingExtensionRequest,
	type RpcDialogLifecycle,
} from "../../src/modes/rpc/rpc-mode";
import { parseHtmlForm } from "../../src/tools/html-form/parse";
import {
	rpcRemoteAskFromForm,
	rpcRemoteAskFromQuestions,
	rpcRemoteAskResponse,
	RpcRemoteAskBridgeController,
} from "../../src/modes/rpc/rpc-desktop";
import { MAX_RPC_FRAME_BYTES } from "../../src/modes/rpc/rpc-frame";

const questions = [{ id: "choice", question: "Choose", options: [{ label: "yes" }, { label: "no" }] }];

function setupAsk() {
	let sessionId = "session-1";
	const pending = new Map<string, PendingExtensionRequest>();
	const frames: object[] = [];
	const bridgeController = new RpcRemoteAskBridgeController(() => sessionId);
	const bridge = bridgeController.asBridge();
	const lifecycle: RpcDialogLifecycle = {
		onPending(id, resolve, cancel, dismiss) {
			const ask = rpcRemoteAskFromQuestions(id, questions);
			bridgeController.activate({
				sessionId,
				ask,
				answer: answers => {
					const response = rpcRemoteAskResponse(ask, answers);
					return response && dismiss() ? resolve(response) : false;
				},
				cancel,
			});
		},
		onSettled(id) {
			bridgeController.finish(id);
		},
	};
	const ask = () => requestRpcAskDialog(pending, frame => frames.push(frame), questions, undefined, lifecycle);
	return {
		ask,
		bridge,
		frames,
		pending,
		setSessionId(value: string) {
			sessionId = value;
		},
	};
}

test("remote Ask answers resolve the same pending RPC request once and clear its bridge", async () => {
	const state = setupAsk();
	const ask = state.ask();
	const pendingFrame = state.frames[0];
	if (
		!pendingFrame ||
		!("method" in pendingFrame) ||
		pendingFrame.method !== "ask" ||
		!("id" in pendingFrame) ||
		typeof pendingFrame.id !== "string"
	) {
		throw new Error("expected an RPC ask request");
	}
	const bridgeAsk = state.bridge.getAsk();

	expect(bridgeAsk?.askId).toBe(pendingFrame.id);
	expect(state.bridge.answerAsk(pendingFrame.id, { choice: "yes" })).toBe(true);
	expect(state.bridge.answerAsk(pendingFrame.id, { choice: "no" })).toBe(false);
	expect(await ask).toMatchObject({
		kind: "submit",
		results: [{ id: "choice", selectedOptions: ["yes"] }],
	});
	expect(state.bridge.getAsk()).toBeUndefined();
	expect(state.frames).toContainEqual({
		type: "extension_ui_request",
		id: expect.any(String),
		method: "cancel",
		targetId: pendingFrame.id,
	});
});

test("a local RPC Ask answer clears the remote bridge; a session change cancels the old request", async () => {
	const local = setupAsk();
	const localAsk = local.ask();
	const localFrame = local.frames[0];
	if (!localFrame || !("id" in localFrame) || typeof localFrame.id !== "string") {
		throw new Error("expected an RPC ask id");
	}
	const localResponse: RpcExtensionUIResponse = {
		type: "extension_ui_response",
		id: localFrame.id,
		answers: [{ id: "choice", selectedOptions: ["no"] }],
	};
	local.pending.get(localFrame.id)?.resolve(localResponse);
	await expect(localAsk).resolves.toMatchObject({
		kind: "submit",
		results: [{ id: "choice", selectedOptions: ["no"] }],
	});
	expect(local.bridge.getAsk()).toBeUndefined();
	expect(local.frames.some(frame => "method" in frame && frame.method === "cancel")).toBe(false);

	const stale = setupAsk();
	const staleAsk = stale.ask();
	const staleFrame = stale.frames[0];
	if (!staleFrame || !("id" in staleFrame) || typeof staleFrame.id !== "string") {
		throw new Error("expected a stale RPC ask id");
	}
	stale.setSessionId("session-2");
	expect(stale.bridge.answerAsk(staleFrame.id, { choice: "yes" })).toBe(false);
	await expect(staleAsk).resolves.toBeUndefined();
	expect(stale.bridge.getAsk()).toBeUndefined();
	expect(stale.frames).toContainEqual({
		type: "extension_ui_request",
		id: expect.any(String),
		method: "cancel",
		targetId: staleFrame.id,
	});
});

test("remote answers to a projected RPC form resolve the same pending form request", async () => {
	const html = `<form>
  <p>Optional radio</p>
  <label><input type="radio" name="radio" value="a"> A</label>
  <p>Single checkbox</p>
  <label><input type="checkbox" name="checkbox" value="yes" checked> Yes</label>
</form>`;
	const form = parseHtmlForm(html);
	const sessionId = "session-1";
	const pending = new Map<string, PendingExtensionRequest>();
	const frames: object[] = [];
	const controller = new RpcRemoteAskBridgeController(() => sessionId);
	const bridge = controller.asBridge();
	const lifecycle: RpcDialogLifecycle = {
		onPending(id, resolve, cancel, dismiss) {
			const ask = rpcRemoteAskFromForm(form, id);
			controller.activate({
				sessionId,
				ask,
				answer: answers =>
					dismiss() &&
					resolve({
						type: "extension_ui_response",
						id,
						data: answers,
					}),
				cancel,
			});
		},
		onSettled(id) {
			controller.finish(id);
		},
	};
	const result = requestRpcFormDialog(
		pending,
		frame => frames.push(frame),
		MAX_RPC_FRAME_BYTES,
		html,
		undefined,
		lifecycle,
	);
	const ask = bridge.getAsk();
	if (!ask) throw new Error("expected the active Remote form projection");
	expect(ask.questions).toMatchObject([
		{ id: "radio", kind: "single", required: false },
		{ id: "checkbox", kind: "single", default: "yes" },
	]);
	expect(bridge.answerAsk(ask.askId, { checkbox: "yes" })).toBe(true);
	await expect(result).resolves.toEqual({ data: { checkbox: "yes" } });
	expect(bridge.getAsk()).toBeUndefined();
	expect(frames).toContainEqual({
		type: "extension_ui_request",
		id: expect.any(String),
		method: "cancel",
		targetId: ask.askId,
	});
});
