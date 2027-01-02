import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { parseArgs } from "../../src/cli/args";
import { ModelRegistry } from "../../src/config/model-registry";
import { runRootCommand } from "../../src/main";

// Simulate catalog changes with config files; no shared dashboard or provider is needed.
Bun.serve = () => {
	throw new Error("test network disabled");
};
globalThis.fetch = Object.assign(async () => new Response(null, { status: 404 }), { preconnect() {} });
const providers = ["startup-fixture-a", "startup-fixture-b"];
let discoveryPasses = 0;
const refresh = ModelRegistry.prototype.refresh;
ModelRegistry.prototype.refresh = function (this: ModelRegistry, strategy, options) {
	if (strategy !== "offline" && this.isBackgroundRefreshPending() && ++discoveryPasses === 1) {
		let landed = false;
		const unsubscribe = this.onCatalogLanded(() => {
			landed = true;
		});
		fs.writeFileSync(
			path.join(getAgentDir(), "models.yml"),
			JSON.stringify({
				providers: Object.fromEntries(
					providers.map(provider => [
						provider,
						{
							api: "openai-completions",
							baseUrl: `https://${provider}.invalid/v1`,
							auth: "none",
							models: [{ id: "late", name: "Late model" }],
						},
					]),
				),
			}),
		);
		void this.awaitInitialBackgroundRefresh().then(() => {
			unsubscribe();
			const models = providers.map(provider => this.find(provider, "late")?.id);
			process.stderr.write(`\nSTARTUP_DISCOVERY_RESULT:${JSON.stringify({ discoveryPasses, models, landed })}\n`);
		});
	}
	return refresh.call(this, strategy, options);
};

await runRootCommand(
	parseArgs(["--no-session", "--no-skills", "--no-rules", "--no-tools", "--no-title", ...process.argv.slice(2)]),
);
