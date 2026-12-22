import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { OperatorFrustration } from "@oh-my-pi/pi-coding-agent/modes/interactive/operator-frustration";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import { disposeStatusLines, lineText, statusLine, statusSession } from "./helpers/session-status-line";

const FRUSTRATION_ONLY: StatusLineSettings = {
	preset: "custom",
	leftSegments: [],
	rightSegments: ["frustration"],
	separator: "none",
};

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(() => {
	disposeStatusLines();
});

describe("operator reaction status-line segment", () => {
	it("keeps a nonempty default while enabled and accepts the new emoji result", () => {
		const line = statusLine(statusSession(), FRUSTRATION_ONLY);
		expect(lineText(line)).toContain("💬");
		line.setFrustrationStatus({ target: "assistant", level: "neutral", emoji: "🧪" });
		expect(lineText(line)).toContain("🧪");
	});

	const levels: [OperatorFrustration, string][] = [
		[{ target: "assistant", level: "neutral" }, "🙂"],
		[{ target: "assistant", level: "mild" }, "😐"],
		[{ target: "assistant", level: "annoyed" }, "😠"],
		[{ target: "assistant", level: "angry" }, "🤬"],
	];
	it.each(levels)("renders $0 independently of usage", (frustration, expected) => {
		const line = statusLine(statusSession(), FRUSTRATION_ONLY);
		line.setFrustrationStatus(frustration);

		expect(line.isFrustrationEnabled()).toBe(true);
		expect(line.settings().rightSegments).toEqual(["frustration"]);
		expect(lineText(line)).toContain(expected);
	});

	it("marks frustration aimed elsewhere with an external-target arrow", () => {
		const line = statusLine(statusSession(), FRUSTRATION_ONLY);
		line.setFrustrationStatus({ target: "external", level: "annoyed" });

		expect(lineText(line)).toContain("😠↗");
	});

	it("shows the default for unknown results and is disabled when the segment is removed", () => {
		const line = statusLine(statusSession(), FRUSTRATION_ONLY);
		line.setFrustrationStatus({ target: "assistant", level: "angry" });
		line.setFrustrationStatus({ target: "unknown" });
		expect(lineText(line)).toContain("💬");

		const optedOut = statusLine(statusSession(), {
			preset: "custom",
			leftSegments: [],
			rightSegments: [],
			separator: "none",
		});
		expect(optedOut.isFrustrationEnabled()).toBe(false);
		optedOut.setFrustrationStatus({ target: "assistant", level: "angry" });
		expect(lineText(optedOut)).not.toContain("💬");
		optedOut.previewSettings(FRUSTRATION_ONLY);
		expect(lineText(optedOut)).toContain("💬");
	});
});
