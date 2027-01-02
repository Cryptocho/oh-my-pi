import { describe, expect, test } from "bun:test";
import { buildModel } from "../src/build";
import { getBundledModelReferenceIndex } from "../src/identity/bundled";
import { buildModelReferenceIndex, inheritReferenceThinking, resolveModelReference } from "../src/identity/reference";
import { spec } from "./helpers/ucatalog2";

// An isolated reference keeps suffix recovery testable without restoring excluded Claude rows to the bundle.
const markerIndex = buildModelReferenceIndex([buildModel(spec("openai-completions", "openrouter", "claude-opus-4-6"))]);
const bundledIndex = getBundledModelReferenceIndex();

describe("Bundled model references", () => {
	test("excludes providers isolated from cross-provider bare-id enrichment", () => {
		const reference = resolveModelReference("glm-5.3-flash", bundledIndex);
		expect(reference).toBeDefined();
		expect(reference?.provider).not.toBe("cline-pass");
	});

	test("Portkey @modal ids do not fuzzy-match unrelated catalog entries", () => {
		expect(resolveModelReference("@modal/GLM-5-2-FP8", bundledIndex)).toBeUndefined();
	});

	test.each(["fp8", "search", "thinking", "free"])("strips the compiled -%s marker for proxy recovery", marker => {
		expect(resolveModelReference(`claude-opus-4-6-${marker}`, markerIndex)?.id).toBe("claude-opus-4-6");
	});

	test("cross-provider references do not inherit wire routing thinking", () => {
		const kiloGigaPotato = resolveModelReference("giga-potato", bundledIndex);
		expect(kiloGigaPotato?.provider).toBe("kilo");
		expect(kiloGigaPotato?.thinking?.effortRouting).toBeDefined();
		expect(inheritReferenceThinking(undefined, kiloGigaPotato, "gateway")).toBeUndefined();
	});
});

test.each(["openai-completions", "openai-responses"] as const)(
	"resolves %s Vercel cache controls only for the Vercel endpoint",
	api => {
		const routing = { only: ["anthropic"], caching: "auto" as const, cacheAnchorItems: 1, cacheTtl: "1h" as const };
		const build = (provider: string, baseUrl: string) =>
			buildModel(
				spec(api, provider, "anthropic/claude-sonnet-4.6", { baseUrl, compat: { vercelGatewayRouting: routing } }),
			);
		const vercel = build("vercel-ai-gateway", "https://ai-gateway.vercel.sh/v1");
		expect(vercel.compat.isVercelGatewayHost).toBe(true);
		expect(vercel.compat.vercelGatewayRouting).toEqual(routing);
		expect(build("custom", "https://api.example.com/v1").compat.isVercelGatewayHost).toBe(false);
	},
);
