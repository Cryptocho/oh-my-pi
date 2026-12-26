import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CleanseCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/cleanse-command-controller";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { OmfgController } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-controller";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode fork placement bridge", () => {
	const h = useModeHarness({ session: () => ({ settings: Settings.isolated({ "compaction.enabled": false }) }) });

	it.each([
		["an in-place fork tears down", undefined, 1],
		["a pane fork keeps", "pane", 0],
	] as const)("%s the current session's transient controllers", async (_label, placement, disposals) => {
		const disposers = [OmfgController, CleanseCommandController].map(controller =>
			vi.spyOn(controller.prototype, "dispose"),
		);
		vi.spyOn(CommandController.prototype, "handleForkCommand").mockResolvedValue();

		await h.mode.handleForkCommand(placement);

		for (const dispose of disposers) expect(dispose).toHaveBeenCalledTimes(disposals);
	});
});
