/** Main/worker mirror for registry discovery snapshots and invalidations. */
import type { ModelRefreshStrategy } from "@oh-my-pi/pi-catalog/model-manager";
import type { ModelRegistryOwner, ModelRegistryRefreshOptions } from "../../config/model-registry";
import type { RemoteObject } from "../rpc";
import type { ModelRegistryProtocol } from "./auth-protocol";

/** Worker side: the main-thread registry a mirror forwards discovery and refresh calls to. */
export class RemoteModelRegistryOwner implements ModelRegistryOwner {
	readonly #remote: RemoteObject<ModelRegistryProtocol>;

	constructor(remote: RemoteObject<ModelRegistryProtocol>) {
		this.#remote = remote;
	}

	invalidateCommandConfigs(provider?: string): void {
		this.#remote.notify("invalidateCommandConfigs", provider);
	}

	refresh(strategy: ModelRefreshStrategy, options?: ModelRegistryRefreshOptions): Promise<void> {
		return this.#remote.call("refresh", strategy, options);
	}

	refreshProvider(
		providerId: string,
		strategy: ModelRefreshStrategy,
		options?: ModelRegistryRefreshOptions,
	): Promise<void> {
		return this.#remote.call("refreshProvider", providerId, strategy, options);
	}

	refreshDiscoverableProviders(providerIds: string[], strategy: ModelRefreshStrategy): Promise<void> {
		return this.#remote.call("refreshDiscoverableProviders", providerIds, strategy);
	}

	hydrateCredentialScopedModelCaches(providers?: ReadonlySet<string>): Promise<void> {
		return this.#remote.call("hydrateCredentialScopedModelCaches", providers && [...providers]);
	}

	reapplyModelPolicies(): Promise<void> {
		return this.#remote.call("reapplyModelPolicies");
	}

	refreshInBackground(strategy: ModelRefreshStrategy): void {
		this.#remote.notify("refreshInBackground", strategy);
	}

	isBackgroundRefreshPending(): boolean {
		return this.#remote.callSync("isBackgroundRefreshPending");
	}

	awaitBackgroundRefresh(): Promise<void> {
		return this.#remote.call("awaitBackgroundRefresh");
	}

	refreshIfStale(): Promise<boolean> {
		return this.#remote.call("refreshIfStale");
	}

	awaitInitialBackgroundRefresh(signal?: AbortSignal): Promise<void> {
		return this.#remote.call("awaitInitialBackgroundRefresh", signal);
	}
}
