import { type MessagePort, parentPort } from "node:worker_threads";
import type { ModelRegistry } from "../../src/config/model-registry";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { authService } from "../../src/thread/services/auth";

/** Worker-side reads and calls on a decoded registry mirror. */
export interface MirrorProbe {
	/** JSON of the mirror's models of `provider` (functions dropped), in `getAll("all")` order. */
	providerModels(registry: ModelRegistry, provider: string): Promise<string>;
	/** JSON of `find(provider, id)`, or undefined. */
	find(registry: ModelRegistry, provider: string, id: string): Promise<string | undefined>;
	available(registry: ModelRegistry, provider: string, id: string): Promise<boolean>;
	apiKey(registry: ModelRegistry, provider: string): Promise<string | undefined>;
	/** `hasConfiguredAuth` of `provider/id` on the mirror. */
	hasConfiguredAuth(registry: ModelRegistry, provider: string, id: string): Promise<boolean>;
	/** Request-time headers of `provider/id` on the mirror, resolving `!command` values in this worker. */
	resolveHeaders(registry: ModelRegistry, provider: string, id: string): Promise<Record<string, string> | undefined>;
	/** Read credential-scoped cache rows through the owner, adopting the roster before returning. */
	hydrateCredentialScopedModelCaches(registry: ModelRegistry, providers?: readonly string[]): Promise<void>;
}

function isTestGlobals(value: unknown): value is { ready(probe: MirrorProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probe: MirrorProbe = {
	providerModels: async (registry, provider) =>
		JSON.stringify(registry.getAll("all").filter(model => model.provider === provider)),
	find: async (registry, provider, id) => {
		const model = registry.find(provider, id);
		return model ? JSON.stringify(model) : undefined;
	},
	available: async (registry, provider, id) =>
		registry.getAvailable("all").some(model => model.provider === provider && model.id === id),
	apiKey: (registry, provider) => registry.getApiKeyForProvider(provider),
	hasConfiguredAuth: async (registry, provider, id) => {
		const model = registry.find(provider, id);
		if (!model) throw new Error(`mirror has no ${provider}/${id}`);
		return registry.hasConfiguredAuth(model);
	},
	resolveHeaders: async (registry, provider, id) => {
		const model = registry.find(provider, id);
		if (!model) throw new Error(`mirror has no ${provider}/${id}`);
		return registry.resolveModelHeaders(model);
	},
	hydrateCredentialScopedModelCaches: (registry, providers) =>
		registry.hydrateCredentialScopedModelCaches(providers === undefined ? undefined : new Set(providers)),
};

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "model-registry-mirror-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	authService.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await authService.boot?.(globals[authService.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("model registry mirror fixture: missing test globals");
		await test.ready(probe);
	});
});
port.postMessage({ ready: true });
