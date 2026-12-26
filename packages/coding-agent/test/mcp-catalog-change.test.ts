import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { PROMPT_NAME, RESOURCE_URI, TOOL_NAME } from "./fixtures/delayed-catalog-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "delayed-catalog-mcp.ts");
const SERVER = "catalog";

// The subprocess fixture runs on its own real clock.
async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 8_000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await Bun.sleep(15);
	}
}

describe("MCP catalog-change after connect", () => {
	let tmp: TempDir;
	let workDir = "";
	let gate = "";
	let manager: MCPManager;
	let lifecycle: string[];
	let catalogs: Array<{ kind: string; name: string }>;
	const connectedCount = () => lifecycle.filter(type => type === "connected").length;
	const connectFixture = () =>
		manager.connectServers(
			{
				[SERVER]: {
					type: "stdio",
					command: process.execPath,
					args: [FIXTURE_PATH],
					env: { DELAY_CATALOG_UNTIL: gate },
				},
			},
			{},
		);

	beforeEach(() => {
		resetSettingsForTest();
		tmp = TempDir.createSync("omp-mcp-catalog-");
		workDir = tmp.path();
		gate = tmp.join("release-catalog");
		manager = new MCPManager(workDir);
		lifecycle = [];
		catalogs = [];
		manager.addConnectionStatusListener(event => lifecycle.push(event.type));
		manager.addCatalogChangeListener(event => catalogs.push({ kind: event.kind, name: event.serverName }));
	});

	afterEach(async () => {
		resetSettingsForTest();
		await manager.disconnectAll();
		tmp.removeSync();
	});

	it("emits catalog change after delayed resources and prompts, not as another connected", async () => {
		const connect = connectFixture();
		await waitUntil(() => lifecycle.includes("connected"), "connected");
		await connect;

		expect(manager.getConnectionStatus(SERVER)).toBe("connected");
		const connection = manager.getConnection(SERVER);
		expect(connection?.tools?.some(tool => tool.name === TOOL_NAME)).toBe(true);
		expect([connection?.resources, connection?.prompts, catalogs, connectedCount()]).toEqual([
			undefined,
			undefined,
			[],
			1,
		]);

		fs.writeFileSync(gate, "go");
		await waitUntil(() => catalogs.length >= 2, "both catalog kinds");

		expect(catalogs).toEqual(
			expect.arrayContaining([
				{ kind: "resources", name: SERVER },
				{ kind: "prompts", name: SERVER },
			]),
		);
		expect(manager.getServerResources(SERVER)?.resources.map(item => item.uri)).toEqual([RESOURCE_URI]);
		expect(manager.getServerPrompts(SERVER)?.map(item => item.name)).toEqual([PROMPT_NAME]);
		expect(connectedCount()).toBe(1);
	}, 20_000);
});
