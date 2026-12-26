import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createMemoryRuntimeContext, resolveMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend";

describe("resolveMemoryBackend", () => {
	beforeEach(() => {
		resetSettingsForTest();
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it("resolves only the local and off backend selections", async () => {
		const local = Settings.isolated({ "memory.backend": "local" });
		const off = Settings.isolated({ "memory.backend": "off" });
		expect((await resolveMemoryBackend(local)).id).toBe("local");
		expect((await resolveMemoryBackend(off)).id).toBe("off");
	});

	it("maps the legacy memories.enabled flag to local or off", async () => {
		const enabled = Settings.isolated({ "memories.enabled": true });
		const disabled = Settings.isolated({ "memories.enabled": false });
		expect((await resolveMemoryBackend(enabled)).id).toBe("local");
		expect((await resolveMemoryBackend(disabled)).id).toBe("off");
	});

	it("exposes inactive status when no session is available", async () => {
		const memory = createMemoryRuntimeContext({ agentDir: "/tmp/agent", cwd: "/tmp/project" });

		await expect(memory.status()).resolves.toMatchObject({
			backend: "off",
			active: false,
			writable: false,
			searchable: false,
		});
	});

	it("reports local backend runtime status as writable (lessons) without structured search", async () => {
		const settings = Settings.isolated({ "memory.backend": "local" });
		const memory = createMemoryRuntimeContext({
			agentDir: "/tmp/agent",
			cwd: "/tmp/project",
			session: { settings } as never,
		});

		await expect(memory.status()).resolves.toMatchObject({
			backend: "local",
			active: true,
			writable: true,
			searchable: false,
		});
		await expect(memory.search("project preference")).resolves.toMatchObject({
			backend: "local",
			count: 0,
		});
	});
});
