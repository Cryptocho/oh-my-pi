import { afterEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { fakeModelRegistry, selectorOf, spawnWith, taskAgent } from "../helpers/ucodingagen9";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("live model-role overlays for task children", () => {
	it("keeps role edits live through advisor and retry-fallback overlays, including nested children", async () => {
		const primary = createMockModel({ id: "role-primary" });
		const backup = createMockModel({ id: "role-backup" });
		const settings = Settings.isolated({
			modelRoles: { task: selectorOf(primary), advisor: selectorOf(backup) },
			"retry.fallbackChains": { task: [selectorOf(backup)] },
		});
		const { forwarded } = await spawnWith({
			agent: { ...taskAgent, model: ["@task"], advisor: "@advisor" },
			settings,
			modelRegistry: fakeModelRegistry([primary, backup]),
		});
		const childSettings = forwarded?.settings;
		if (!childSettings) throw new Error("Expected child settings");
		expect(childSettings.getModelRole("advisor")).toBe(selectorOf(backup));
		expect(cfgRetryFallbackChains.get(childSettings).task).toEqual([selectorOf(backup)]);

		settings.setModelRole("task", selectorOf(backup));
		expect(childSettings.getModelRole("task")).toBe(selectorOf(backup));

		const { forwarded: nested } = await spawnWith({
			agent: { ...taskAgent, model: ["@task"] },
			settings: childSettings,
			modelRegistry: fakeModelRegistry([primary, backup]),
			taskDepth: 1,
		});
		if (!nested?.settings) throw new Error("Expected nested child settings");
		settings.setModelRole("task", selectorOf(primary));
		expect(nested.settings.getModelRole("task")).toBe(selectorOf(primary));
	});
});
