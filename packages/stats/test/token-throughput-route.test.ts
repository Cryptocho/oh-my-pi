import { describe, expect, it } from "bun:test";
import { handleApi } from "../src/server";

describe("token throughput endpoint", () => {
	it("returns the shared sample without allowing caching", async () => {
		const response = await handleApi(new Request("http://stats.test/api/stats/throughput"));
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		const sample = (await response.json()) as Record<string, unknown>;
		expect(Object.keys(sample).toSorted()).toEqual([
			"inputTokensPerSecond",
			"outputTokensPerSecond",
			"sampledAt",
			"windowSeconds",
		]);
		expect(typeof sample.sampledAt).toBe("number");
		expect(typeof sample.windowSeconds).toBe("number");
		expect(typeof sample.inputTokensPerSecond).toBe("number");
		expect(typeof sample.outputTokensPerSecond).toBe("number");
	});
});
