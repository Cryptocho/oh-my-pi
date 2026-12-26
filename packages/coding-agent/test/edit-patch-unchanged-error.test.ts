import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import * as fileWriteFallback from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { resultText, toolSession } from "./helpers/Ucodingagen27";

let tempDir: string;

beforeEach(async () => {
	resetSettingsForTest();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-patch-unchanged-"));
	await Settings.init({ inMemory: true, cwd: tempDir });
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	await removeWithRetries(tempDir);
});

function patchTool() {
	return new EditTool(
		toolSession(tempDir, {
			settings: Settings.isolated({
				"edit.mode": "patch",
			}),
		}),
		"patch",
	);
}

describe("EditTool patch post-write verification", () => {
	test("returns the caller-facing path when a reported write leaves disk unchanged", async () => {
		const relPath = "deep/nested/foo.txt";
		await fs.mkdir(path.join(tempDir, "deep", "nested"), { recursive: true });
		await fs.writeFile(path.join(tempDir, relPath), "a\n");

		vi.spyOn(fileWriteFallback, "writeFileWithFallback").mockImplementation(async () => {});
		const result = await patchTool().execute("unchanged", {
			path: relPath,
			edits: [{ op: "update", diff: "@@\n-a\n+b" }],
		});
		const text = resultText(result);

		expect(result.isError).toBe(true);
		expect(text).toContain(`edit appeared successful but file content did not change on disk: ${relPath}`);
		expect(text).not.toContain(tempDir);
		expect(await Bun.file(path.join(tempDir, relPath)).text()).toBe("a\n");
	});
});
