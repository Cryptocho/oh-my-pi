import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext, SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { BUILTIN_MODE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-modes";
import { draftComposer } from "../helpers/input-harness";
import { draftParts, submitDraft } from "../helpers/tcodingagen16";

type Attachments = Pick<SubmittedUserInput, "images" | "imageLinks">;
const laterImage: ImageContent = { type: "image", data: "bmV3", mimeType: "image/png" };

function createHarness() {
	const handler = () => vi.fn(async (_prompt?: string, _input?: Attachments) => true);
	const handlers = {
		handleImagineModeCommand: handler(),
		handleGoalModeCommand: handler(),
	};
	const editor = draftComposer([{ type: "image", data: "b2xk", mimeType: "image/png" }], ["file:///old.png"]);
	vi.spyOn(editor, "addToHistory");
	const showError = vi.fn();
	const ctx = {
		composer: editor,
		settings: Settings.isolated(),
		imagineModeEnabled: false,
		goalModeEnabled: false,
		goalModePaused: false,
		skillCommands: new Map(),
		fileSlashCommands: new Set(),
		session: {
			isStreaming: false,
			isCompacting: false,
			queuedMessageCount: 0,
			customCommands: [],
			promptTemplates: [],
		},
		sessionManager: { putBlob: vi.fn(async () => ({ displayPath: "file:///replacement.png" })) },
		focusedAgentId: undefined,
		compactionQueuedMessages: [],
		updatePendingMessagesDisplay: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError,
		...handlers,
	} as unknown as InteractiveModeContext;
	new InputController(ctx).setupEditorSubmitHandler();
	const submit = (text: string) => {
		const submission = submitDraft(editor, text);
		if (!submission) throw new Error("expected editor submit handler");
		return submission;
	};
	/** Simulates the user starting a new draft with its own image while the submission is in flight. */
	const typeLaterDraft = (text: string) => {
		editor.pendingImages.push(laterImage);
		editor.pendingImageLinks.push("file:///later.png");
		editor.setRichText(draftParts(editor, text));
	};
	const attachments = () => [editor.pendingImages, editor.pendingImageLinks];
	return { editor, showError, submit, typeLaterDraft, attachments, ...handlers };
}

describe("mode command attachments", () => {
	it("passes submitted images and their links to Imagine", async () => {
		const h = createHarness();
		await h.submit("/imagine inspect this [Image #1]");
		const input = h.handleImagineModeCommand.mock.calls[0]?.[1];
		expect(input?.images).toHaveLength(1);
		expect(input?.imageLinks).toEqual(["file:///old.png"]);
		expect(h.attachments()).toEqual([[], []]);
	});

	it("restores attachments when a mode command does not submit", async () => {
		const h = createHarness();
		h.handleGoalModeCommand.mockResolvedValueOnce(false);
		await h.submit("/goal show [Image #1]");
		expect(h.editor.pendingImages).toHaveLength(1);
		expect(h.editor.pendingImageLinks).toEqual(["file:///old.png"]);
	});

	it("keeps later draft attachments while an Imagine command is settling", async () => {
		const h = createHarness();
		const settling = Promise.withResolvers<void>();
		h.handleImagineModeCommand.mockImplementationOnce(async () => {
			await settling.promise;
			return true;
		});
		const submission = h.submit("/imagine inspect this [Image #1]");
		h.typeLaterDraft("later draft");
		settling.resolve();
		await submission;
		expect(h.handleImagineModeCommand).toHaveBeenCalled();
		expect(h.handleImagineModeCommand.mock.calls[0]?.[1]?.images).toHaveLength(1);
		expect(h.editor.expandedText()).toBe("later draft");
		expect(h.attachments()).toEqual([[laterImage], ["file:///later.png"]]);
	});

	it("restores a failed mode command into an empty editor", async () => {
		const h = createHarness();
		h.handleImagineModeCommand.mockRejectedValueOnce(new Error("imagine setup failed"));
		await h.submit("/imagine inspect this [Image #1]");
		expect(h.editor.expandedText()).toBe(`/imagine inspect this <IMG id="1" path="file:///old.png"/>`);
		expect(h.editor.pendingImages).toHaveLength(1);
		expect(h.editor.pendingImageLinks).toEqual(["file:///old.png"]);
		expect(h.showError).toHaveBeenCalledWith("imagine setup failed");
	});

	it.each([
		["/imagine", "handleImagineModeCommand"],
		["/goal", "handleGoalModeCommand"],
	] as const)("restores a failed %s beside a later draft, remapping its image markers", async (command, handler) => {
		const h = createHarness();
		h[handler].mockImplementationOnce(async () => {
			h.typeLaterDraft("later [Image #1]");
			throw new Error("setup failed");
		});
		await h.submit(`${command} inspect this [Image #1]`);
		expect(h.editor.expandedText()).toBe(
			`${command} inspect this <IMG id="2" path="file:///old.png"/>\n\nlater <IMG id="1" path="file:///later.png"/>`,
		);
		expect(h.editor.pendingImages).toHaveLength(2);
		expect(h.editor.pendingImages[0]).toBe(laterImage);
		expect(h.editor.pendingImageLinks).toEqual(["file:///later.png", "file:///old.png"]);
		expect(h.showError).toHaveBeenCalledWith("setup failed");
	});

	it("does not expose precise as a built-in mode command", () => {
		expect(BUILTIN_MODE_SLASH_COMMANDS.some(command => command.name === "precise")).toBe(false);
	});
});
