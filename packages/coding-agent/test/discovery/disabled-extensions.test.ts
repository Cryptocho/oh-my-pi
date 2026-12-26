import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { type ContextFile, contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings, loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { useTempHome } from "../helpers/tcodingagen30-discovery-plugins";

const ctx = useTempHome("omp-disabled-resource-home-");
let project = "";
let projectInstructions = "";
const projectInstructionId = "context-file:project:AGENTS.md";
let releaseSettings: (() => void) | undefined;

async function loadContextFiles(options: { disabledExtensions?: string[]; includeDisabled?: boolean } = {}) {
	return loadCapability<ContextFile>(contextFileCapability.id, { cwd: project, ...options });
}

beforeEach(async () => {
	resetSettingsForTest();
	releaseSettings = undefined;
	project = path.join(ctx.home, "project");
	projectInstructions = path.join(project, ".omp", "AGENTS.md");
	await Bun.write(projectInstructions, "# project instructions\n");
});
afterEach(() => {
	releaseSettings?.();
	releaseSettings = undefined;
	resetSettingsForTest();
});

describe("disabledExtensions resource filtering", () => {
	test("hides disabled context resources from runtime loads unless includeDisabled is requested", async () => {
		expect((await loadContextFiles({ disabledExtensions: [projectInstructionId] })).items).toHaveLength(0);
		const listed = await loadContextFiles({ disabledExtensions: [projectInstructionId], includeDisabled: true });
		expect(listed.items.map(file => file.path)).toContain(projectInstructions);
	});

	test("enabledExtensions re-enables a resource named in disabledExtensions", async () => {
		releaseSettings = initializeWithSettings(
			Settings.isolated({ disabledExtensions: [projectInstructionId], enabledExtensions: [projectInstructionId] }),
		);
		const result = await loadContextFiles();
		expect(result.items.map(file => file.path)).toContain(projectInstructions);
	});
});
