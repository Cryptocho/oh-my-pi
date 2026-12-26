import { describe, expect, it } from "bun:test";
import {
	dragFileReference,
	formatFileReference,
	insertFileReferenceAt,
	PROJECT_FILE_REFERENCE_MIME,
	readDraggedFileReference,
} from "./file-reference";

describe("file locations copied and dragged into a project composer", () => {
	it("formats whole files, single lines, and ranges without losing Unicode paths", () => {
		expect(formatFileReference("src/配置.ts")).toBe("src/配置.ts");
		expect(formatFileReference("src/配置.ts", 12)).toBe("src/配置.ts:L12-12");
		expect(formatFileReference("src/配置.ts", 12, 28)).toBe("src/配置.ts:L12-28");
	});

	it("marks internal drags with their owning project without touching the system clipboard", () => {
		const values = new Map<string, string>();
		const transfer = {
			effectAllowed: "none",
			setData(type: string, value: string) {
				values.set(type, value);
			},
			getData(type: string) {
				return values.get(type) ?? "";
			},
		} as DataTransfer;
		dragFileReference(transfer, "project-a", "src/配置.ts", 12, 28);
		expect(values).toEqual(
			new Map([
				[PROJECT_FILE_REFERENCE_MIME, "project-a"],
				["text/plain", "src/配置.ts:L12-28"],
			]),
		);
		expect(transfer.effectAllowed).toBe("copy");
		expect(readDraggedFileReference(transfer, "project-a")).toBe("src/配置.ts:L12-28");
		expect(readDraggedFileReference(transfer, "project-b")).toBeUndefined();
		expect(readDraggedFileReference(transfer, undefined)).toBeUndefined();
	});

	it("rejects empty or multiline dragged locations before a composer or tab inserts them", () => {
		const data = new Map<string, string>([
			[PROJECT_FILE_REFERENCE_MIME, "project-a"],
			["text/plain", "src/file.ts\nother-project/secret.ts"],
		]);
		const transfer = {
			getData(type: string) {
				return data.get(type) ?? "";
			},
		} as DataTransfer;
		expect(readDraggedFileReference(transfer, "project-a")).toBeUndefined();
		data.set("text/plain", "");
		expect(readDraggedFileReference(transfer, "project-a")).toBeUndefined();
	});

	it("separates inserted paths from touching Chinese text but reuses existing boundary spaces", () => {
		const location = "src/配置.ts:L12-28";
		expect(insertFileReferenceAt("检查", 2, 2, location)).toEqual({
			text: `检查 ${location}`,
			caret: 3 + location.length,
		});
		expect(insertFileReferenceAt("检查再看", 2, 2, location)).toEqual({
			text: `检查 ${location} 再看`,
			caret: 3 + location.length + 1,
		});
		expect(insertFileReferenceAt("检查  再看", 2, 4, location)).toEqual({
			text: `检查 ${location} 再看`,
			caret: 3 + location.length + 1,
		});
	});
});
