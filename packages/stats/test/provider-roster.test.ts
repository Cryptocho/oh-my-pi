import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { buildProviderRoster, readLocalProviderIds } from "../src/provider-roster";

async function withAgentDb(run: (dbPath: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-provider-roster-"));
	try {
		await run(path.join(dir, "agent.db"));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("provider roster", () => {
	test("includes credential and local usage-history providers, including custom IDs", async () => {
		await withAgentDb(async dbPath => {
			using db = new Database(dbPath);
			db.run(`
				CREATE TABLE auth_credentials (
					provider TEXT NOT NULL,
					disabled_cause TEXT
				)
			`);
			db.run("CREATE TABLE usage_history (provider TEXT NOT NULL)");
			db.run("INSERT INTO auth_credentials (provider) VALUES ('openai-codex'), ('openai-codex'), ('custom-usage')");
			db.run("INSERT INTO auth_credentials (provider, disabled_cause) VALUES ('cursor', 'revoked')");
			db.run("INSERT INTO usage_history (provider) VALUES ('history-only-custom')");

			const providerIds = readLocalProviderIds(dbPath);
			const roster = buildProviderRoster([...providerIds, ...providerIds, "broker-history-only"]);
			expect(roster.map(entry => entry.provider).sort()).toEqual(
				["custom-usage", "cursor", "history-only-custom", "openai-codex", "broker-history-only"].sort(),
			);
			expect(roster).toContainEqual({ provider: "openai-codex", label: providerDisplayName("openai-codex") });
			expect(roster).toContainEqual({ provider: "history-only-custom", label: "history-only-custom" });
		});
	});

	test("returns an empty roster when no credential database exists", async () => {
		await withAgentDb(async dbPath => {
			expect(readLocalProviderIds(dbPath)).toEqual([]);
		});
	});

	test("returns an empty roster for an agent database without auth credentials", async () => {
		await withAgentDb(async dbPath => {
			using db = new Database(dbPath);
			db.run("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
			expect(readLocalProviderIds(dbPath)).toEqual([]);
		});
	});
});
