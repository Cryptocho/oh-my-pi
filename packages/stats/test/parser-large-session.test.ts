import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-large-session-");

afterEach(() => {
	vi.restoreAllMocks();
});

async function writeLargeSessionFile(): Promise<string> {
	const sessionDir = path.join(getSessionsDir(), "--tmp--large-session");
	await fs.mkdir(sessionDir, { recursive: true });
	const sessionFile = path.join(sessionDir, "session.jsonl");
	const timestamp = new Date().toISOString();
	const payload = "x".repeat(16 * 1024);
	const lines: string[] = [];
	for (let i = 0; i < 256; i++) {
		lines.push(
			JSON.stringify({
				type: "message",
				id: `assistant-${i}`,
				parentId: null,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "text", text: payload }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5.4",
					usage: {
						input: 1,
						output: 2,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 3,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now() + i,
					duration: 10,
					ttft: 5,
				},
			}),
		);
	}
	await Bun.write(sessionFile, `${lines.join("\n")}\n`);
	return sessionFile;
}

async function writeLargeToolResult(size: number): Promise<{ file: string; header: string }> {
	const dir = path.join(getSessionsDir(), "--tmp--large-session");
	await fs.mkdir(dir, { recursive: true });
	const file = path.join(dir, "large-tool-result.jsonl");
	const header = `${JSON.stringify({ type: "session", id: "large-result", timestamp: new Date().toISOString(), cwd: "/tmp" })}\n`;
	const result = `${JSON.stringify({
		type: "message",
		id: "result-entry",
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "call",
			content: [{ type: "text", text: "x".repeat(size) }],
		},
	})}\n`;
	await fs.writeFile(file, header + result);
	return { file, header };
}

describe("large session parsing", () => {
	it("parses large JSONL with bounded reads and an exact cursor", async () => {
		const dir = path.join(getSessionsDir(), "--tmp--large-session");
		await fs.mkdir(dir, { recursive: true });
		const sessionFile = path.join(dir, "large.jsonl");
		const entry = `${JSON.stringify({ type: "session", id: "s", timestamp: "2026-06-28T00:00:00.000Z", cwd: "/tmp" })}\n`;
		const entryCount = 700_000;
		await fs.writeFile(sessionFile, entry.repeat(entryCount));
		const realHandle = await fs.open(sessionFile, "r");
		const realRead = realHandle.read.bind(realHandle);
		let bytesRead = 0;
		const trackedHandle = {
			stat: () => realHandle.stat(),
			read: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
				const result = await realRead(buffer, offset, length, position);
				bytesRead += result.bytesRead;
				return result;
			},
			close: () => realHandle.close(),
		} as unknown as fs.FileHandle;
		vi.spyOn(fs, "open").mockResolvedValue(trackedHandle);

		const result = await parseSessionFile(sessionFile);

		// The lenient line scanner consumes the entire file (every line is `\n`-terminated),
		// so the resume offset is the full byte length rather than the byte before the final newline.
		expect(result.newOffset).toBe(entry.length * entryCount);
		expect(result.stats).toEqual([]);
		expect(result.userStats).toEqual([]);
		expect(result.userLinks).toEqual([]);
		const fileSize = (await fs.stat(sessionFile)).size;
		// The bounded marker pre-scan plus parse each read the file once; only chunk-edge lines and the checkpoint
		// add a small amount. Keeping this explicit protects legacy tan-boundary detection from a whole-file buffer.
		expect(bytesRead).toBeGreaterThan(fileSize * 2);
		expect(bytesRead).toBeLessThan(fileSize * 2 + 32 * 1024);
	});

	it("parses multi-megabyte JSONL without entering Bun.JSONL.parseChunk", async () => {
		const sessionFile = await writeLargeSessionFile();
		vi.spyOn(Bun.JSONL, "parseChunk").mockImplementation(() => {
			throw new Error("native JSONL parser unavailable");
		});

		const result = await parseSessionFile(sessionFile);

		expect(result.stats).toHaveLength(256);
		expect(result.newOffset).toBeGreaterThan(4 * 1024 * 1024);
	});

	it("retries short reads while parsing one JSONL line across several chunks", async () => {
		const { file } = await writeLargeToolResult(2 * 1024 * 1024);
		const realHandle = await fs.open(file, "r");
		const realRead = realHandle.read.bind(realHandle);
		let reads = 0;
		const shortReadHandle = {
			stat: () => realHandle.stat(),
			read: (buffer: Uint8Array, offset: number, length: number, position: number) => {
				reads++;
				return realRead(buffer, offset, Math.min(length, 128 * 1024), position);
			},
			close: () => realHandle.close(),
		} as unknown as fs.FileHandle;
		vi.spyOn(fs, "open").mockResolvedValue(shortReadHandle);

		const result = await parseSessionFile(file);

		expect(reads).toBeGreaterThan(20);
		expect(result.newOffset).toBe((await fs.stat(file)).size);
		expect(result.toolResults).toMatchObject([{ toolCallId: "call", resultChars: 2 * 1024 * 1024 }]);
	});

	it("does not advance the cursor when a split line is truncated before its single-buffer reread", async () => {
		const { file, header } = await writeLargeToolResult(2 * 1024 * 1024);
		const realHandle = await fs.open(file, "r");
		const realRead = realHandle.read.bind(realHandle);
		let truncated = false;
		const changingHandle = {
			stat: () => realHandle.stat(),
			read: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
				if (!truncated && length > 1024 * 1024) {
					truncated = true;
					await fs.truncate(file, Buffer.byteLength(header));
				}
				return realRead(buffer, offset, length, position);
			},
			close: () => realHandle.close(),
		} as unknown as fs.FileHandle;
		vi.spyOn(fs, "open").mockResolvedValue(changingHandle);

		const result = await parseSessionFile(file);

		expect(truncated).toBe(true);
		expect(result.newOffset).toBe(Buffer.byteLength(header));
		expect(result.toolResults).toEqual([]);
	});
});
