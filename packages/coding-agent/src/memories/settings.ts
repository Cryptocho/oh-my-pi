import { register } from "../config/registry";

// Legacy local-memory enable flag kept only for config migration.
export const cfgMemoriesEnabled = register({
	id: "memories.enabled",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: false,
});

// Retain the established setting id so existing user budgets keep applying to
// the combined global/project document snapshot.
export const cfgMemoriesSummaryInjectionTokenLimit = register({
	id: "memories.summaryInjectionTokenLimit",
	type: "number",
	default: 5000,
});
