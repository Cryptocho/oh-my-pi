import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { getRecordedProviderIds, getUsageHistoryProviderIds } from "./aggregator";

export interface ProviderRosterEntry {
	provider: string;
	label: string;
}

export function readLocalProviderIds(agentDbPath: string): string[] {
	if (!fs.existsSync(agentDbPath)) return [];

	using db = new Database(agentDbPath, { readonly: true });
	db.run("PRAGMA busy_timeout = 5000");
	const providers: string[] = [];

	for (const table of ["auth_credentials", "usage_history"] as const) {
		const columns = new Set(
			db
				.query<{ name: string }, []>(`PRAGMA table_info(${table})`)
				.all()
				.map(column => column.name),
		);
		if (!columns.has("provider")) continue;
		providers.push(
			...db
				.query<{ provider: string }, []>(`SELECT DISTINCT provider FROM ${table}`)
				.all()
				.map(row => row.provider),
		);
	}
	return providers;
}

export function buildProviderRoster(providerIds: Iterable<string>): ProviderRosterEntry[] {
	return [...new Set(providerIds)]
		.map(provider => ({ provider, label: providerDisplayName(provider) }))
		.sort((a, b) => a.label.localeCompare(b.label) || a.provider.localeCompare(b.provider));
}

/**
 * Combine local credentials/history and recorded local requests with the default
 * seven-day usage-history window. Broker history is fetched from the broker,
 * never from upstream provider usage endpoints.
 */
export async function getProviderRoster(agentDbPath = getAgentDbPath()): Promise<ProviderRosterEntry[]> {
	const [recordedProviders, historyProviders] = await Promise.all([
		getRecordedProviderIds(),
		getUsageHistoryProviderIds(),
	]);
	return buildProviderRoster([...readLocalProviderIds(agentDbPath), ...recordedProviders, ...historyProviders]);
}
