import { expect, it, vi } from "bun:test";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { pngImage } from "./helpers/tcodingagen16";
import { useModeHarness } from "./helpers/tcodingagen19";

const h = useModeHarness();

it("submits an Imagine idea once with its Chinese text and image, without aborting", async () => {
	const { mode, session } = h;
	const submitted = vi.fn();
	const abort = vi.spyOn(session, "abort");
	mode.onInputCallback = submitted;

	const idea = "给夜间通勤者设计一座会发光的共享书亭";
	const image = pngImage();
	const richText: RichTextPart[] = [`/imagine ${idea}`, { type: "image", n: 1 }];
	const result = await executeBuiltinSlashCommand(`/imagine ${idea}`, {
		ctx: mode,
		draftDetached: true,
		input: { richText, images: [image], imageLinks: ["local://草图.png"] },
	});

	expect(result).toBe(true);
	expect(session.imagineModeEnabled).toBe(true);
	expect(submitted).toHaveBeenCalledTimes(1);
	expect(submitted.mock.calls[0]![0]).toMatchObject({
		text: idea,
		richText: [idea, { type: "image", n: 1 }],
		images: [image],
		imageLinks: ["local://草图.png"],
	});
	expect(abort).not.toHaveBeenCalled();

	await executeBuiltinSlashCommand("/imagine off", { ctx: mode });
	expect(session.imagineModeEnabled).toBe(false);
	expect(abort).not.toHaveBeenCalled();
});

it("bare /imagine toggles this conversation; on and off are explicit", async () => {
	const { mode, session } = h;
	await executeBuiltinSlashCommand("/imagine on", { ctx: mode });
	expect(session.imagineModeEnabled).toBe(true);
	await executeBuiltinSlashCommand("/imagine", { ctx: mode });
	expect(session.imagineModeEnabled).toBe(false);
	await executeBuiltinSlashCommand("/imagine", { ctx: mode });
	expect(session.imagineModeEnabled).toBe(true);
	await executeBuiltinSlashCommand("/imagine off", { ctx: mode });
	expect(session.imagineModeEnabled).toBe(false);
});

it("steers an Imagine idea into the active turn instead of aborting it", async () => {
	const { mode, session } = h;
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
	const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
	const abort = vi.spyOn(session, "abort");
	const idea = "把这间旧书店改造成雨天的社区客厅";
	const image = pngImage();
	const richText: RichTextPart[] = [`/imagine ${idea}`, { type: "image", n: 1 }];

	await executeBuiltinSlashCommand(`/imagine ${idea}`, {
		ctx: mode,
		draftDetached: true,
		input: { richText, images: [image], imageLinks: ["local://旧店.png"] },
	});

	expect(session.imagineModeEnabled).toBe(true);
	expect(prompt).toHaveBeenCalledTimes(1);
	expect(prompt).toHaveBeenCalledWith(idea, {
		streamingBehavior: "steer",
		images: [image],
		richText: [idea, { type: "image", n: 1 }],
	});
	expect(abort).not.toHaveBeenCalled();
});
