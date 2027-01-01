import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { propsOf } from "@oh-my-pi/pi-coding-agent/ui/styles/panels/common";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { createInputContext, pngImage, submitDraft } from "../../helpers/tcodingagen16";

/** An editor wired for Enter while main streams. */
function streaming() {
	const t = createInputContext({ session: { isStreaming: true } });
	new InputController(t.ctx).setupEditorSubmitHandler();
	const submit = async (text: string) => {
		t.editor.setText(text);
		await submitDraft(t.editor, text);
	};
	return { ...t, submit };
}

function findRole(node: UiNode, role: string): UiNode | undefined {
	if (propsOf<{ role?: string }>(node).role === role) return node;
	for (const child of node.children()) {
		const found = findRole(child, role);
		if (found) return found;
	}
	return undefined;
}

function sideCommand(focusedAgentId?: string, isCompacting = false) {
	const handleBtwCommand = vi.fn(async (_question: string, _images?: ImageContent[], _title?: string) => true);
	const queueCompactionMessage = vi.fn();
	const t = createInputContext({
		ctx: {
			fileSlashCommands: new Set(["review"]),
			handleBtwCommand,
			focusedAgentId,
			queueCompactionMessage,
		},
		session: {
			isCompacting,
			slashCommands: [
				{
					name: "review",
					description: "Review this project",
					content: "Review the current project.",
					side: true,
					source: "test",
				},
			],
		},
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	return { ...t, controller, handleBtwCommand, queueCompactionMessage };
}

describe("Enter while main works", () => {
	it("sends a plain message directly to main as a steer", async () => {
		const t = streaming();
		await t.submit("also add new arrivals");
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
	});

	it("keeps image attachments on the direct steering message", async () => {
		for (const text of ["What is in this image?", ""]) {
			const t = streaming();
			const image = pngImage();
			t.editor.setText(text);
			t.editor.attachImage(image);
			await t.editor.onSubmit?.(text, t.editor.richText());

			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]![0]).toContain(text);
			expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({
				streamingBehavior: "steer",
				images: [image],
			});
		}
	});

	it("steers slash input as usual", async () => {
		for (const text of ["/unknown thing"]) {
			const t = streaming();
			await t.submit(text);
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
		}
	});
});

describe("restored BTW composer and routing", () => {
	it("renders the BTW ask and follow-up composer roles in the real headless composer", () => {
		const t = createInputContext();
		t.editor.setState({ shell: { kind: "btw" } });
		expect(t.editor.draftMode()).toEqual({ kind: "btw" });
		expect(findRole(t.editor.node, "omp.editor.btw-ask")).toBeDefined();
		expect(findRole(t.editor.node, "omp.composer.mode")).toBeDefined();

		t.editor.setState({ btw: true });
		expect(t.editor.draftMode()).toEqual({ kind: "btw" });
		expect(findRole(t.editor.node, "omp.editor.btw")).toBeDefined();
		expect(findRole(t.editor.node, "omp.composer.mode")).toBeDefined();
	});

	it("routes /btw and ? questions through the main side-question handler", async () => {
		const t = sideCommand();
		for (const text of ["/btw explain the failure", "? explain the failure"]) {
			t.editor.setText(text);
			await submitDraft(t.editor, text);
		}
		expect(t.handleBtwCommand).toHaveBeenCalledTimes(2);
		expect(t.handleBtwCommand.mock.calls.map(([question]) => question)).toEqual([
			"explain the failure",
			"explain the failure",
		]);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("routes side:true commands from Ctrl+Enter before the compaction queue", async () => {
		const t = sideCommand(undefined, true);
		t.editor.setText("/review");
		await t.controller.handleFollowUp();
		expect(t.handleBtwCommand).toHaveBeenCalledWith("Review the current project.", undefined, "/review");
		expect(t.queueCompactionMessage).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("routes /btw from a focused subagent through the side handler, not its prompt", async () => {
		const t = sideCommand("worker");
		t.editor.setText("? explain the failure");
		await submitDraft(t.editor, "? explain the failure");
		expect(t.handleBtwCommand).toHaveBeenCalledWith("explain the failure", undefined);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("routes side:true commands from focused subagents through BTW instead of child chat", async () => {
		const t = sideCommand("worker");
		t.editor.setText("/review");
		await submitDraft(t.editor, "/review");
		expect(t.handleBtwCommand).toHaveBeenCalledWith("Review the current project.", undefined, "/review");
		expect(t.session.prompt).not.toHaveBeenCalled();
	});
});
