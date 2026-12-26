import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity";
import type { ModelRegistry } from "../config/model-registry";
import { pickDefaultAvailableModel, resolveRoleChain } from "../config/model-resolver";
import { cfgModelProviderOrder } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { resolveConfiguredModelTarget } from "../session/role-models";

const XAI_PROVIDERS: ReadonlySet<string> = new Set(["xai", "xai-oauth"]);

/**
 * Available xAI models for reading X URLs. This is independent of the web
 * search tool's backend allowlist: fetch still supports Grok's X reader.
 */
export function xaiModelChain(modelRegistry: ModelRegistry, settings: Settings): Model<Api>[] {
	const grounded = modelRegistry
		.getAvailableForProviders(XAI_PROVIDERS, "all")
		.filter(model => model.webSearch === "xai");
	const chain = resolveRoleChain("web", settings, grounded)
		.map(candidate => candidate.model)
		.filter(model => model.webSearch === "xai");
	const fallback = pickDefaultAvailableModel(grounded);
	const runner = fallback && (resolveConfiguredModelTarget(fallback.webSearchModel, fallback, grounded) ?? fallback);
	const models =
		runner && !chain.some(model => model.provider === runner.provider && model.id === runner.id)
			? [...chain, runner]
			: chain;
	const priority = buildModelProviderPriorityRank(cfgModelProviderOrder.get(settings));
	const rank = (model: Model<Api>) => priority.get(model.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
	return models.sort((a, b) => rank(a) - rank(b));
}
