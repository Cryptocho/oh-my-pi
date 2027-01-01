/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type MessageFaceEnv, messageFace } from "../../../src/modes/interactive/messages";
import { BTW_INJECT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import "@oh-my-pi/pi-coding-agent/ui/styles/messages/index";
import { nodeText } from "../../helpers/btw-ui";

describe("a /btw request in main's transcript", () => {
	it("reads as `btw → main`, not as a user bubble", () => {
		const message: AgentMessage = {
			role: "custom",
			customType: BTW_INJECT_MESSAGE_TYPE,
			content: "Also add the new arrivals.",
			display: true,
			attribution: "user",
			timestamp: 1,
		};
		// The btw face reads nothing from the environment.
		const face = messageFace(message, {} as MessageFaceEnv);
		if (!face) throw new Error("Expected a face");
		const text = nodeText(face.face() as never, 80);
		const rows = text.split("\n").filter(row => row.trim());
		expect(text).toContain("Also add the new arrivals.");
		for (const row of rows) expect(row.startsWith("▎")).toBe(true);
	});
});
