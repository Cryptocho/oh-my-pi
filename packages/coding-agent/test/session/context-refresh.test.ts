import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	changedContextPaths,
	contextPathSignatures,
	contextSourceBaselineValue,
	contextSourceFingerprint,
	contextSourceStateValue,
	renderContextSourceDelta,
	settleContextPathSignatures,
} from "@oh-my-pi/pi-coding-agent/session/context-refresh";

describe("hot context source deltas", () => {
	it("keeps later disjoint edits cumulative without copying unchanged document text", () => {
		const baseline = [
			"# Team instructions",
			"Preserve this first paragraph.",
			"alpha",
			"beta",
			"gamma",
			"delta",
			"epsilon",
			"zeta",
			"eta",
			"theta",
			"iota",
			"kappa",
			"lambda",
			"mu",
			"nu",
			"xi",
			"omicron",
			"pi",
			"rho",
			"End of document.",
		].join("\n");
		const first = baseline.replace("beta", "BETA");
		const second = first.replace("pi", "PI");

		const firstDelta = renderContextSourceDelta("AGENTS.md", baseline, first);
		const secondCumulativeDelta = renderContextSourceDelta("AGENTS.md", baseline, second);

		expect(firstDelta).toContain("+BETA");
		expect(secondCumulativeDelta).toContain("+BETA");
		expect(secondCumulativeDelta).toContain("+PI");
		expect(secondCumulativeDelta).not.toContain("lambda");
	});

	it("distinguishes source removal from returning to the session baseline", () => {
		expect(renderContextSourceDelta("WATCHDOG.md", "old", null)).toContain("source was removed");
		expect(renderContextSourceDelta("RULES.md", "current", "current")).toContain("back to its version");
	});

	it("keeps only one durable raw baseline and rebuilds cumulative edits after resume", () => {
		const baseline = ["first", ...Array.from({ length: 30 }, (_, index) => `line-${index}`), "last"].join("\n");
		const source = {
			key: "context:/repo/AGENTS.md",
			label: "AGENTS.md",
			content: baseline,
			audience: "both" as const,
		};
		const changed = source.content.replace("line-2", "BETA");
		const afterResume = changed.replace("line-27", "THETA");
		const baselineEntry = contextSourceBaselineValue(source, "main");
		const firstState = contextSourceStateValue({ ...source, content: changed }, "main");
		const latestState = contextSourceStateValue({ ...source, content: afterResume }, "main");

		expect(baselineEntry).toBe(source.content);
		expect(firstState).toBe(contextSourceFingerprint(changed));
		expect(firstState).not.toBe(changed);
		expect(latestState).not.toBe(firstState);
		const resumedCumulativeDelta = renderContextSourceDelta("AGENTS.md", baselineEntry, afterResume);
		expect(resumedCumulativeDelta).toContain("+BETA");
		expect(resumedCumulativeDelta).toContain("+THETA");
		expect(resumedCumulativeDelta).not.toContain("line-15");
		const foldedBaseline = contextSourceBaselineValue({ ...source, content: changed }, "main");
		const afterFoldDelta = renderContextSourceDelta("AGENTS.md", foldedBaseline, afterResume);
		expect(afterFoldDelta).not.toContain("+BETA");
		expect(afterFoldDelta).toContain("+THETA");

		const template = { ...source, key: "system-template:/repo/SYSTEM_TEMPLATE.md" };
		expect(contextSourceBaselineValue(template, "main")).toBe(contextSourceFingerprint(template.content));
	});

	it("invalidates only changed candidate paths for edit, creation, and removal", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-context-refresh-"));
		const file = path.join(directory, "AGENTS.md");
		try {
			const missing = await contextPathSignatures([file]);
			expect(changedContextPaths(undefined, missing)).toEqual([file]);

			await Bun.write(file, "first");
			const created = await contextPathSignatures([file]);
			expect(changedContextPaths(missing, created)).toEqual([file]);

			await Bun.write(file, "first version with a longer body");
			const edited = await contextPathSignatures([file]);
			expect(changedContextPaths(created, edited)).toEqual([file]);

			await fs.rm(file);
			const removed = await contextPathSignatures([file]);
			expect(changedContextPaths(edited, removed)).toEqual([file]);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("rechecks paths first discovered during a refresh and files changed during the scan", () => {
		const started = new Map([["/repo/AGENTS.md", "old-signature"]]);
		const completed = new Map([
			["/repo/AGENTS.md", "new-signature"],
			["/repo/imported.md", "first-signature"],
		]);

		const settled = settleContextPathSignatures(started, completed);

		expect(settled.unstable).toBe(true);
		expect(settled.signatures.get("/repo/AGENTS.md")).toBe("dirty:old-signature");
		expect(settled.signatures.get("/repo/imported.md")).toBe("dirty:unobserved");
	});
});
