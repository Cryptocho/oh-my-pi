/**
 * Video reads through system ffmpeg: a bare read returns a contact-sheet
 * preview grid plus metadata; `:frame` / `:timestamp` extract a frame and
 * `:start-end` reads a selected clip. Requires ffmpeg + ffprobe on PATH.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { VideoReadTool } from "@oh-my-pi/pi-coding-agent/tools/video-read";
import { probeVideo } from "@oh-my-pi/pi-coding-agent/utils/video";
import { $which, removeWithRetries } from "@oh-my-pi/pi-utils";

const hasFfmpeg = Boolean($which("ffmpeg") && $which("ffprobe"));

function makeSession(testDir: string, textOnlyModel = false): ToolSession {
	const sessionFile = path.join(testDir, "session.jsonl");
	const model = createMockModel({ id: textOnlyModel ? "text-only" : "vision" });
	if (!textOnlyModel) model.input.push("image");
	return {
		cwd: testDir,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getArtifactsDir: () => sessionFile.slice(0, -6),
		getSessionSpawns: () => null,
		getActiveModel: () => model,
		settings: Settings.isolated({ "images.noAutoResize": true }),
	} as unknown as ToolSession;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(c => (c.type === "text" ? [c.text ?? ""] : [])).join("\n");
}

const hasImage = (result: { content: Array<{ type: string }> }) => result.content.some(c => c.type === "image");
const errorOf = (promise: Promise<unknown>) =>
	promise.then(
		() => "",
		(error: unknown) => String(error),
	);

/** Runs ffmpeg with `args` (space-separated), returning its stdout. */
async function ffmpeg(args: string): Promise<Buffer> {
	const child = Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", ...args.split(" ")], { stdout: "pipe" });
	const [stdout, exit] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
	expect(exit).toBe(0);
	return Buffer.from(stdout);
}

async function pixelAt(imagePath: string, x: number, y: number): Promise<[number, number, number]> {
	const pixel = await ffmpeg(
		`-i ${imagePath} -vf crop=1:1:${x}:${y},format=rgb24 -frames:v 1 -f rawvideo -pix_fmt rgb24 pipe:1`,
	);
	return [pixel[0]!, pixel[1]!, pixel[2]!];
}

async function videoPixelAt(videoPath: string, time: number): Promise<[number, number, number]> {
	const pixel = await ffmpeg(
		`-ss ${time} -i ${videoPath} -vf scale=1:1 -frames:v 1 -f rawvideo -pix_fmt rgb24 pipe:1`,
	);
	return [pixel[0]!, pixel[1]!, pixel[2]!];
}

async function createColorClip(filePath: string): Promise<void> {
	await ffmpeg(
		`-y -f lavfi -i color=c=red:s=64x64:r=2:d=2 -f lavfi -i color=c=blue:s=64x64:r=2:d=6 -f lavfi -i color=c=lime:s=64x64:r=2:d=4 -filter_complex [0:v][1:v][2:v]concat=n=3:v=1:a=0[outv] -map [outv] -c:v libx264 -pix_fmt yuv420p ${filePath}`,
	);
}

function colorName([red, green, blue]: [number, number, number]): string {
	return red > green * 1.5 && red > blue * 1.5
		? "red"
		: green > red * 1.5 && green > blue * 1.5
			? "green"
			: blue > red * 1.5 && blue > green * 1.5
				? "blue"
				: "other";
}

describe.skipIf(!hasFfmpeg)("read video", () => {
	let testDir: string;
	let clipPath: string;
	let tool: ReadTool;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-video-"));
		clipPath = path.join(testDir, "clip.mp4");
		await ffmpeg(`-y -f lavfi -i testsrc=duration=12:size=320x240:rate=30 -pix_fmt yuv420p -c:v libx264 ${clipPath}`);
		tool = new ReadTool(makeSession(testDir));
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	it("returns a preview grid tiling every extracted frame plus metadata for a bare read", async () => {
		// A live, non-aborted signal must not stop the preview from finishing.
		const result = await tool.execute("call", { path: clipPath }, new AbortController().signal);
		const text = textOf(result);
		for (const part of ["Video preview grid", "320x240", "h264", "FPS"]) expect(text).toContain(part);
		const image = result.content.find(c => c.type === "image");
		if (image?.type !== "image") throw new Error("expected a preview image");
		expect(image.mimeType).toBe("image/png");
		const sheetPath = path.join(testDir, "sheet.png");
		await Bun.write(sheetPath, Buffer.from(image.data, "base64"));
		// The second cell of the top row must hold a real frame, not tile padding: feeding still inputs straight to
		// `tile` fills only the first cell and leaves the rest black.
		const pixels = await ffmpeg(
			`-i ${sheetPath} -vf crop=320:240:320:0 -frames:v 1 -f rawvideo -pix_fmt gray pipe:1`,
		);
		expect(pixels.length).toBe(320 * 240);
		expect(pixels.reduce((sum, pixel) => sum + pixel, 0) / pixels.length).toBeGreaterThan(5);
	});

	it("extracts a single frame for a timestamp, a bare frame index, or a unique workspace suffix", async () => {
		const timestamp = await tool.execute("call", { path: `${clipPath}:0:05` });
		expect(textOf(timestamp)).toContain("Video frame");
		expect(textOf(timestamp)).toContain("320x240");
		expect(hasImage(timestamp)).toBe(true);

		const frame = await tool.execute("call", { path: `${clipPath}:100` });
		expect(textOf(frame)).toContain("frame 100");
		expect(hasImage(frame)).toBe(true);

		await fs.mkdir(path.join(testDir, "assets"));
		await fs.copyFile(clipPath, path.join(testDir, "assets", "nested-clip.mp4"));
		const suffixed = await tool.execute("call", { path: "nested-clip.mp4:2s" });
		expect(textOf(suffixed)).toContain("Video frame");
		expect(textOf(suffixed)).toContain("via suffix match");
		expect(hasImage(suffixed)).toBe(true);
	});

	it("routes numeric and clock range selectors to video and keeps image questions unsupported", async () => {
		expect(await errorOf(tool.execute("call", { path: `${clipPath}:90-95` }))).toContain("starts past the end");
		expect(await errorOf(tool.execute("call", { path: `${clipPath}:1:30-1:35` }))).toContain("starts past the end");
		expect(await errorOf(tool.execute("call", { path: `${clipPath}?q=Describe this video` }))).toContain(
			"The ?q= selector only supports images",
		);
	});

	it("returns metadata without pixels for text-only models", async () => {
		const result = await new ReadTool(makeSession(testDir, true)).execute("call", { path: clipPath });
		expect(textOf(result)).toContain("320x240");
		expect(hasImage(result)).toBe(false);
	});

	it("sends an image model an ordered contact sheet drawn only from the requested range", async () => {
		const colorClip = path.join(testDir, "colors.mp4");
		await createColorClip(colorClip);
		const result = await tool.execute("call", { path: `${colorClip}:2-10` });
		expect(textOf(result)).toContain("Video clip preview");
		expect(textOf(result)).toContain("Selected range: 2-10 (8.0s)");
		const image = result.content.find(block => block.type === "image");
		if (image?.type !== "image") throw new Error("expected a range preview image");
		const sheetPath = path.join(testDir, "range-sheet.png");
		await Bun.write(sheetPath, Buffer.from(image.data, "base64"));

		const colors = await Promise.all(
			[
				[160, 160],
				[480, 160],
				[800, 160],
				[160, 480],
				[480, 480],
				[800, 480],
			].map(([x, y]) => pixelAt(sheetPath, x!, y!)),
		);
		expect(colors.map(colorName)).toEqual(["blue", "blue", "blue", "blue", "blue", "green"]);
	});

	it("keeps native video_read references pointed at a durable clip bounded to the selection", async () => {
		const colorClip = path.join(testDir, "native-colors.mp4");
		await createColorClip(colorClip);
		const nativeModel = {
			id: "native-video-read",
			input: ["text", "image"],
			compat: { supportsVideoRead: true },
		};
		const session = {
			...makeSession(testDir),
			getActiveModel: () => nativeModel,
			keepMediaFile: async (sourcePath: string) => {
				const keptPath = path.join(testDir, "kept-range.mp4");
				await fs.copyFile(sourcePath, keptPath);
				return { url: keptPath, filePath: keptPath };
			},
		} as unknown as ToolSession;
		const result = await new ReadTool(session).execute("call", { path: `${colorClip}:2-10` });
		const reference = result.content.find(block => block.type === "video");
		if (reference?.type !== "video") throw new Error("expected a native video reference");
		expect(reference.sourcePath).not.toBe(colorClip);
		const clipMeta = await probeVideo(reference.sourcePath);
		expect(clipMeta.durationSec).toBeGreaterThanOrEqual(7.5);
		expect(clipMeta.durationSec).toBeLessThanOrEqual(8.5);
		expect(colorName(await videoPixelAt(reference.sourcePath, 0.5))).toBe("blue");
		expect(colorName(await videoPixelAt(reference.sourcePath, 7.5))).toBe("green");

		const videoRead = new VideoReadTool({
			resolveVideoAttachment: (videoId: string) =>
				videoId === reference.videoId ? reference.sourcePath : undefined,
		} as unknown as ToolSession);
		const inspected = await videoRead.execute("inspect", { action: "metadata", video_id: reference.videoId });
		expect(textOf(inspected)).toContain("8s");
	});

	it("describes the selected interval for a text-only model", async () => {
		const result = await new ReadTool(makeSession(testDir, true)).execute("call", { path: `${clipPath}:0-5` });
		expect(textOf(result)).toContain("Selected range: 0-5 (5.0s)");
		expect(hasImage(result)).toBe(false);
	});

	it("keeps the first low-fps frame and excludes the frame at the half-open range end", async () => {
		const lowFpsPath = path.join(testDir, "low-fps.mp4");
		await ffmpeg(
			`-y -f lavfi -i color=c=red:s=64x64:r=1:d=1 -f lavfi -i color=c=lime:s=64x64:r=1:d=2 -filter_complex [0:v][1:v]concat=n=2:v=1:a=0[outv] -map [outv] -c:v libx264 -pix_fmt yuv420p ${lowFpsPath}`,
		);
		const result = await tool.execute("call", { path: `${lowFpsPath}:0-0.9` });
		expect(textOf(result)).toContain("1 ordered frames");
		const image = result.content.find(block => block.type === "image");
		if (image?.type !== "image") throw new Error("expected the one in-range frame");
		const sheetPath = path.join(testDir, "low-fps-range.png");
		await Bun.write(sheetPath, Buffer.from(image.data, "base64"));
		const colors = await Promise.all(
			[
				[160, 160],
				[480, 160],
				[800, 160],
				[160, 480],
				[480, 480],
				[800, 480],
			].map(([x, y]) => pixelAt(sheetPath, x!, y!)),
		);
		expect(colors.map(colorName)).toEqual(["red", "other", "other", "other", "other", "other"]);

		const emptyError = await errorOf(tool.execute("call", { path: `${lowFpsPath}:0.1-0.9` }));
		expect(emptyError).toContain("No frames fall within video range '0.1-0.9'");
	});
});

// Routing errors surface before any ffmpeg/ffprobe call, so these run everywhere.
describe("read video target routing", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-video-routing-"));
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	it("names the video path, not a colon-mangled one, when a timestamp target is missing or not a video", async () => {
		const tool = new ReadTool(makeSession(testDir));
		const missing = await errorOf(tool.execute("call", { path: "missing.mp4:01:23" }));
		expect(missing).toContain("missing.mp4");
		expect(missing).not.toContain("missing.mp4:01");

		await Bun.write(path.join(testDir, "assets", "nested-clip.mp4"), "not a video");
		const notVideo = await errorOf(tool.execute("call", { path: "nested-clip.mp4:2s" }));
		expect(notVideo).not.toContain(":2s");
		expect(notVideo).toMatch(/ffprobe|nested-clip\.mp4/);
	});
});
