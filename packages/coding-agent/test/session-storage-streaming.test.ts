import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

it("streamed rewrite preserves the saved transcript when a pending write later fails with ENOSPC", async () => {
	using tempDir = TempDir.createSync("omp-streamed-rewrite-");
	const sessionPath = path.join(tempDir.path(), "session.jsonl");
	const storage = new FileSessionStorage();
	const saved = '{"type":"session","id":"saved"}\n';
	storage.writeTextSync(sessionPath, saved);
	const writeStarted = Promise.withResolvers<void>();
	const completeWrite = Promise.withResolvers<number>();
	const createFile = Bun.file;

	// Hold the first write to the staged `.tmp` file open until the test fails it.
	vi.spyOn(Bun, "file").mockImplementation((input, options) => {
		const file = createFile(input as string, options);
		if (typeof input !== "string" || path.dirname(input) !== tempDir.path() || !input.endsWith(".tmp")) return file;
		const createWriter = file.writer.bind(file);
		vi.spyOn(file, "writer").mockImplementation(writerOptions => {
			const sink = createWriter(writerOptions);
			const write = sink.write.bind(sink);
			vi.spyOn(sink, "write").mockImplementationOnce(chunk => {
				const pending = Promise.resolve(write(chunk)).then(() => completeWrite.promise);
				void pending.catch(() => {});
				writeStarted.resolve();
				return pending;
			});
			return sink;
		});
		return file;
	});

	const lines = (function* () {
		yield '{"type":"session","id":"replacement"}\n';
	})();
	const outcome = storage.writeLinesAtomic(sessionPath, lines).then(
		() => null,
		error => error,
	);
	await writeStarted.promise;
	completeWrite.reject(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));

	expect(await outcome).toMatchObject({ code: "ENOSPC" });
	expect(await Bun.file(sessionPath).text()).toBe(saved);
});

it("settles a pending write before advancing to the next journal record", async () => {
	using tempDir = TempDir.createSync("omp-streamed-iterator-");
	const sessionPath = path.join(tempDir.path(), "session.jsonl");
	const storage = new FileSessionStorage();
	const writeStarted = Promise.withResolvers<void>();
	const completeWrite = Promise.withResolvers<number>();
	const createFile = Bun.file;

	vi.spyOn(Bun, "file").mockImplementation((input, options) => {
		const file = createFile(input as string, options);
		if (typeof input !== "string" || path.dirname(input) !== tempDir.path() || !input.endsWith(".tmp")) return file;
		const createWriter = file.writer.bind(file);
		vi.spyOn(file, "writer").mockImplementation(writerOptions => {
			const sink = createWriter(writerOptions);
			vi.spyOn(sink, "write").mockImplementationOnce(() => {
				void completeWrite.promise.catch(() => {});
				writeStarted.resolve();
				return completeWrite.promise;
			});
			return sink;
		});
		return file;
	});

	let nextCalls = 0;
	const lines: Iterable<string> = {
		[Symbol.iterator]() {
			return {
				next() {
					nextCalls++;
					if (nextCalls === 1) return { done: false, value: `${"x".repeat(1 << 20)}\n` };
					throw new Error("next journal record failed");
				},
			};
		},
	};
	const outcome = storage.writeLinesAtomic(sessionPath, lines).then(
		() => null,
		error => error,
	);
	await writeStarted.promise;
	expect(nextCalls).toBe(1);
	completeWrite.reject(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));

	expect(await outcome).toMatchObject({ code: "ENOSPC" });
	expect(nextCalls).toBe(1);
});
