import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { memoryDocumentPath } from "@oh-my-pi/pi-coding-agent/memories";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";

let tempDir: TempDir | undefined;
afterEach(() => {
	tempDir?.removeSync();
	tempDir = undefined;
});

describe("local memory backend save", () => {
	it("durably queues the requested scope without claiming the document was already edited", async () => {
		tempDir = TempDir.createSync("memory-backend-save-");
		const agentDir = tempDir.join("agent");
		const cwd = tempDir.join("project");
		const result = await localBackend.save?.({ agentDir, cwd }, { content: "A global change.", scope: "global" });
		if (!result) throw new Error("Local backend did not expose save");

		const db = new Database(getAgentDbPath(agentDir));
		try {
			const queued = db.prepare("SELECT document_path, memory FROM memory_queue_changes").all() as {
				document_path: string;
				memory: string;
			}[];
			expect(queued).toEqual([
				{ document_path: memoryDocumentPath(agentDir, cwd, "global"), memory: "A global change." },
			]);
			expect(result).toMatchObject({ backend: "local", stored: 0, queued: true });
			expect(result.message).toContain("has not been applied yet");
		} finally {
			db.close();
		}
	});
});
