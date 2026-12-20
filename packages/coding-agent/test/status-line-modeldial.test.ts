import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	getModelDialCurrentWindowRates,
	modelDialCurrentWindowRate,
	modelDialProductForSubscription,
	MODELDIAL_RATE_MAX_AGE_MS,
	MODELDIAL_REFRESH_MS,
} from "@oh-my-pi/pi-coding-agent/modes/interactive/status-modeldial";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import type { StatusFacts } from "@oh-my-pi/pi-coding-agent/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import { getAgentCacheDir, getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { FG_DEFAULT, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { blendHex } from "../src/ui/styles/status/status-line";
import { asGlobalFetch } from "./helpers/fetch-mock";
import {
	disposeStatusLines,
	flushStatus,
	lineText,
	statusFacts,
	statusLine,
	statusRows,
	statusText,
	statusSession,
} from "./helpers/session-status-line";

const BRAIN = "\u{F09D1}";
const LINK = "https://modeldial.com/status";
const SUMMARY = "https://modeldial.com/api/status/summary";
const USAGE_ONLY: StatusLineSettings = {
	preset: "custom",
	leftSegments: ["usage"],
	rightSegments: [],
	separator: "none",
	sessionAccent: false,
};

let agentDir: string;
let tempDir: TempDir | undefined;
let xdgCacheHome: string | undefined;

beforeEach(async () => {
	agentDir = getAgentDir();
	xdgCacheHome = process.env.XDG_CACHE_HOME;
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	disposeStatusLines();
	if (xdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
	else process.env.XDG_CACHE_HOME = xdgCacheHome;
	if (agentDir) setAgentDir(agentDir);
	await tempDir?.remove().catch(() => {});
	tempDir = undefined;
	resetSettingsForTest();
});

async function isolateCache(): Promise<void> {
	tempDir = TempDir.createSync("omp-modeldial-");
	const xdg = path.join(tempDir.path(), "xdg-cache");
	await fs.mkdir(path.join(xdg, "omp"), { recursive: true });
	process.env.XDG_CACHE_HOME = xdg;
	setAgentDir(tempDir.path());
}

function summary(rate: number, status = "normal", stale = false): object {
	const currentWindow = {
		status,
		confidence: "high",
		insufficientReason: status === "insufficient" ? "not enough samples" : null,
		trend: "stable",
		windowHours: 2,
		rate,
		smoothedRate: 0.1268,
		baselineRate: 0.1536,
	};
	return {
		fingerprintSignal: {
			stale,
			products: {
				claude_code: { currentWindow },
				codex: { currentWindow },
				gemini: { currentWindow },
			},
		},
	};
}

function product(rate: number, status = "normal") {
	return {
		currentWindow: {
			status,
			insufficientReason: status === "insufficient" ? "not enough samples" : null,
			rate,
		},
	};
}

function summaryFor(products: Record<string, unknown>, stale = false): object {
	return { fingerprintSignal: { stale, products } };
}

async function writeSharedCache(value: object): Promise<void> {
	const filePath = path.join(getAgentCacheDir(), "modeldial-status.json");
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, `${JSON.stringify(value)}\n`);
}

describe("ModelDial usage status", () => {
	it("maps only known first-party active subscriptions to their public products", () => {
		expect(modelDialProductForSubscription("openai-codex", true)).toBe("codex");
		expect(modelDialProductForSubscription("anthropic", true)).toBe("claude_code");
		expect(modelDialProductForSubscription("google-ai-ultra", true)).toBe("gemini");
		expect(modelDialProductForSubscription("anthropic", false)).toBeUndefined();
		expect(modelDialProductForSubscription("google", true)).toBeUndefined();
	});

	it("accepts only fresh, non-insufficient current windows with a bounded numeric rate", () => {
		expect(modelDialCurrentWindowRate(summary(0.125), "claude_code")).toBe(0.125);
		expect(modelDialCurrentWindowRate(summary(0.4, "alert"), "claude_code")).toBe(0.4);
		expect(modelDialCurrentWindowRate(summary(0.125, "insufficient"), "claude_code")).toBeUndefined();
		expect(modelDialCurrentWindowRate(summary(0.125, "normal", true), "claude_code")).toBeUndefined();
		expect(modelDialCurrentWindowRate({ fingerprintSignal: { products: {} } }, "claude_code")).toBeUndefined();
		expect(
			modelDialCurrentWindowRate(
				{
					fingerprintSignal: {
						stale: false,
						products: {
							codex: { currentWindow: { status: "normal", rate: 0.2, insufficientReason: "few samples" } },
						},
					},
				},
				"codex",
			),
		).toBeUndefined();
		expect(
			modelDialCurrentWindowRate(
				{
					fingerprintSignal: {
						stale: false,
						products: { codex: { currentWindow: { status: "normal", rate: 1.01 } } },
					},
				},
				"codex",
			),
		).toBeUndefined();
	});

	it.each([
		[0, "100%", "success", "success"],
		[0.09, "91%", "success", "warning-success"],
		[0.18, "82%", "warning", "warning"],
		[0.27, "73%", "warning", "error-warning"],
		[0.36, "64%", "error", "error"],
		[0.5, "50%", "error", "error"],
		[1, "0%", "error", "error"],
	] as const)("renders rate %s with a continuously blended truecolor health", (rate, text, color, expected) => {
		const facts = statusFacts({
			quota: { fiveHour: { percent: 42 } },
			fingerprintSignalRate: rate,
		});
		const row = statusRows(USAGE_ONLY, facts, 88, true)[0]!;
		const plain = statusText(USAGE_ONLY, facts, 88);
		const links = row.match(/\x1b\]8;;https:\/\/modeldial\.com\/status\x07/g) ?? [];
		const iconSpans = usageSpans(facts).filter(span => span.href === LINK);
		const theme = currentTheme();
		const error = theme.hex("error");
		const warning = theme.hex("warning");
		const success = theme.hex("success");
		const fg =
			expected === "error"
				? error
				: expected === "warning"
					? warning
					: expected === "success"
						? success
						: expected === "warning-success"
							? `#${blendHex(warning, success, 0.5)}`
							: `#${blendHex(error, warning, 0.5)}`;

		expect(theme.depth).toBe("truecolor");
		expect(plain).toContain(`${BRAIN} ${text}`);
		expect(plain).toContain("5h 42%");
		expect(links).toHaveLength(1);
		expect(visibleWidth(row)).toBeLessThanOrEqual(88);
		expect(iconSpans).toEqual([{ t: `${BRAIN} ${text}`, s: color, href: LINK, fg }]);
		expect(row).toContain(`\x1b]8;;${LINK}\x07${fgSgr(fg, "truecolor")}${BRAIN} ${text}${FG_DEFAULT}\x1b]8;;\x07`);
	});

	it("keeps quota alone when ModelDial samples are insufficient, with no extra separator", () => {
		const rate = modelDialCurrentWindowRate(summary(0, "insufficient"), "codex");
		expect(statusText(USAGE_ONLY, statusFacts({ fingerprintSignalRate: rate }), 88)).toBe("");
		const quotaOnly = statusText(
			USAGE_ONLY,
			statusFacts({ quota: { fiveHour: { percent: 42 } }, fingerprintSignalRate: rate }),
			88,
		);
		expect(quotaOnly).toContain("5h 42%");
		expect(quotaOnly).not.toContain("·");
	});

	it("renders the complete clickable 88-column subscription fixture", () => {
		const facts = statusFacts({
			quota: { fiveHour: { percent: 42 } },
			fingerprintSignalRate: 0.125,
		});
		expect(statusText(USAGE_ONLY, facts, 88)).toBe(" ⏱️ 5h 42% · 󰧑 87.5% ");
		const row = statusRows(USAGE_ONLY, facts, 88, true)[0]!;
		const linkStart = row.indexOf(`\x1b]8;;${LINK}\x07`) + `\x1b]8;;${LINK}\x07`.length;
		const linkEnd = row.indexOf("\x1b]8;;\x07", linkStart);
		expect(Bun.stripANSI(row.slice(linkStart, linkEnd))).toBe(`${BRAIN} 87.5%`);
		expect(visibleWidth(row)).toBeLessThanOrEqual(88);
	});

	it("coalesces public GETs across callers and reuses the shared 15-minute snapshot", async () => {
		await isolateCache();
		let calls = 0;
		const response = Promise.withResolvers<Response>();
		const firstRequest = Promise.withResolvers<void>();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				calls++;
				expect(String(input)).toBe(SUMMARY);
				expect(init?.method).toBe("GET");
				expect(init?.body).toBeUndefined();
				expect(init?.headers).toBeUndefined();
				if (calls === 1) {
					firstRequest.resolve();
					return response.promise;
				}
				return Response.json(summary(0.125));
			}),
		);

		const firstPromise = getModelDialCurrentWindowRates();
		await firstRequest.promise;
		const secondPromise = getModelDialCurrentWindowRates();
		response.resolve(Response.json(summary(0.125)));
		const [first, second] = await Promise.all([firstPromise, secondPromise]);
		const cached = await getModelDialCurrentWindowRates();

		expect(calls).toBe(1);
		expect(first?.rates.claude_code).toBe(0.125);
		expect(second?.rates.codex).toBe(0.125);
		expect(cached?.rates.gemini).toBe(0.125);

		setSystemTime(Date.now() + MODELDIAL_REFRESH_MS);
		const refreshed = await getModelDialCurrentWindowRates();
		expect(calls).toBe(2);
		expect(refreshed?.rates.codex).toBe(0.125);
	});

	it("quietly caches network failures instead of polling them repeatedly", async () => {
		await isolateCache();
		let calls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				calls++;
				throw new Error("network unavailable");
			}),
		);

		const first = await getModelDialCurrentWindowRates();
		const second = await getModelDialCurrentWindowRates();

		expect(calls).toBe(1);
		expect(first?.rates).toEqual({});
		expect(second?.rates).toEqual({});
	});

	it("retains valid product samples through failed and stale refreshes without extending their age", async () => {
		await isolateCache();
		let calls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				calls++;
				if (calls === 1) return Response.json(summary(0.125));
				if (calls === 2) throw new Error("network unavailable");
				return Response.json(summary(0.9, "normal", true));
			}),
		);

		const initial = await getModelDialCurrentWindowRates();
		const initialSampleAt = initial?.rateFetchedAt.claude_code;
		setSystemTime(Date.now() + MODELDIAL_REFRESH_MS);
		const failed = await getModelDialCurrentWindowRates();
		expect(failed?.rates).toEqual({ codex: 0.125, claude_code: 0.125, gemini: 0.125 });
		expect(failed?.rateFetchedAt.claude_code).toBe(initialSampleAt);
		expect(failed?.fetchedAt).toBeGreaterThan(initial?.fetchedAt ?? 0);
		expect(await getModelDialCurrentWindowRates()).toEqual(failed);

		setSystemTime(Date.now() + MODELDIAL_REFRESH_MS);
		const stale = await getModelDialCurrentWindowRates();
		expect(calls).toBe(3);
		expect(stale?.rates).toEqual(failed?.rates);
		expect(stale?.rateFetchedAt).toEqual(failed?.rateFetchedAt);
	});

	it("updates products independently and expires a retained sample despite other-product updates", async () => {
		await isolateCache();
		let calls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				calls++;
				switch (calls) {
					case 1:
						return Response.json(summary(0.1));
					case 2:
						return Response.json(summaryFor({ codex: product(0.2) }));
					case 3:
						return Response.json(summaryFor({ gemini: product(0.3) }));
					case 4:
						return Response.json(summaryFor({ claude_code: product(0.8, "insufficient") }));
					default:
						return Response.json(summaryFor({ gemini: product(0.4) }));
				}
			}),
		);

		const initial = await getModelDialCurrentWindowRates();
		const initialSampleAt = initial?.rateFetchedAt.claude_code;
		setSystemTime(Date.now() + MODELDIAL_REFRESH_MS);
		const codexUpdated = await getModelDialCurrentWindowRates();
		expect(codexUpdated?.rates).toEqual({ codex: 0.2, claude_code: 0.1, gemini: 0.1 });
		expect(codexUpdated?.rateFetchedAt.claude_code).toBe(initialSampleAt);
		expect(codexUpdated?.rateFetchedAt.codex).toBeGreaterThanOrEqual(codexUpdated?.fetchedAt ?? 0);

		setSystemTime(Date.now() + MODELDIAL_REFRESH_MS);
		const geminiUpdated = await getModelDialCurrentWindowRates();
		expect(geminiUpdated?.rates).toEqual({ codex: 0.2, claude_code: 0.1, gemini: 0.3 });
		expect(geminiUpdated?.rateFetchedAt.claude_code).toBe(initialSampleAt);
		expect(geminiUpdated?.rateFetchedAt.codex).toBe(codexUpdated?.rateFetchedAt.codex);

		setSystemTime(Date.now() + MODELDIAL_REFRESH_MS);
		const insufficient = await getModelDialCurrentWindowRates();
		expect(insufficient?.rates).toEqual(geminiUpdated?.rates);
		expect(insufficient?.rateFetchedAt.claude_code).toBe(initialSampleAt);

		setSystemTime(Date.now() + MODELDIAL_REFRESH_MS - 60_000);
		const beforeExpiry = await getModelDialCurrentWindowRates();
		expect(beforeExpiry?.rates.claude_code).toBe(0.1);
		expect(Date.now() - initialSampleAt!).toBeLessThan(MODELDIAL_RATE_MAX_AGE_MS);

		setSystemTime(Date.now() + 61_000);
		const expired = await getModelDialCurrentWindowRates();
		expect(calls).toBe(5);
		expect(expired?.rates.claude_code).toBeUndefined();
		expect(expired?.rates.codex).toBe(0.2);
		expect(expired?.rates.gemini).toBe(0.4);
		expect(expired?.rateFetchedAt.claude_code).toBeUndefined();
		expect(Date.now() - initialSampleAt!).toBeGreaterThan(MODELDIAL_RATE_MAX_AGE_MS);
	});

	it("throttles failed refreshes for 15 minutes from the failed attempt", async () => {
		await isolateCache();
		let calls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				calls++;
				throw new Error("network unavailable");
			}),
		);

		const first = await getModelDialCurrentWindowRates();
		expect(first?.fetchedAt).toBeGreaterThan(0);
		expect((await getModelDialCurrentWindowRates())?.fetchedAt).toBe(first?.fetchedAt);
		setSystemTime(Date.now() + MODELDIAL_REFRESH_MS - 60_000);
		expect((await getModelDialCurrentWindowRates())?.fetchedAt).toBe(first?.fetchedAt);
		expect(calls).toBe(1);
		setSystemTime(Date.now() + 60_000);
		const second = await getModelDialCurrentWindowRates();
		expect(calls).toBe(2);
		expect(second?.fetchedAt).toBeGreaterThan(first?.fetchedAt ?? 0);
	});

	it("keeps the last valid rate visible while a refresh is pending", async () => {
		await isolateCache();
		const now = Date.now();
		const requestStarted = Promise.withResolvers<void>();
		const response = Promise.withResolvers<Response>();
		const reports = [
			{ provider: "anthropic", limits: [{ scope: { windowId: "5h" }, amount: { usedFraction: 0.42 } }] },
		];
		await writeSharedCache({
			fetchedAt: now - MODELDIAL_REFRESH_MS + 3_000,
			rates: { codex: 0.125, claude_code: 0.125, gemini: 0.125 },
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				requestStarted.resolve();
				return response.promise;
			}),
		);
		const model = { id: "claude-model", provider: "anthropic", contextWindow: 200_000, input: ["text"] };
		const line = statusLine(
			statusSession({
				model,
				state: { messages: [], model },
				modelRegistry: { isUsingSubscription: () => true },
				fetchUsageReports: async () => reports,
			}),
			USAGE_ONLY,
		);
		line.refresh();
		line.facts();
		await Bun.sleep(1_600);
		await flushStatus();
		expect(effectiveStatusSettings(line.settings()).leftSegments).toContain("usage");
		expect(line.facts().fingerprintSignalRate).toBe(0.125);
		expect(lineText(line)).toContain("87.5%");

		await requestStarted.promise;
		expect(lineText(line)).toContain("87.5%");
		response.resolve(new Response(null, { status: 503 }));
		await Bun.sleep(20);
		await flushStatus();
		expect(lineText(line)).toContain("87.5%");
	});

	it("hides an expired cached rate while an otherwise idle session waits between polls", async () => {
		await isolateCache();
		const now = Date.now();
		const reports = [
			{ provider: "anthropic", limits: [{ scope: { windowId: "5h" }, amount: { usedFraction: 0.42 } }] },
		];
		await writeSharedCache({
			fetchedAt: now,
			rates: { codex: 0.125, claude_code: 0.125, gemini: 0.125 },
			rateFetchedAt: {
				codex: now - MODELDIAL_RATE_MAX_AGE_MS + 4_000,
				claude_code: now - MODELDIAL_RATE_MAX_AGE_MS + 4_000,
				gemini: now - MODELDIAL_RATE_MAX_AGE_MS + 4_000,
			},
		});
		let calls = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				calls++;
				return new Response(null, { status: 503 });
			}),
		);
		const model = { id: "claude-model", provider: "anthropic", contextWindow: 200_000, input: ["text"] };
		const line = statusLine(
			statusSession({
				model,
				state: { messages: [], model },
				modelRegistry: { isUsingSubscription: () => true },
				fetchUsageReports: async () => reports,
			}),
			USAGE_ONLY,
		);
		line.refresh();
		line.facts();
		await Bun.sleep(1_700);
		await flushStatus();
		expect(line.facts().fingerprintSignalRate).toBe(0.125);
		expect(lineText(line)).toContain("87.5%");
		await Bun.sleep(2_700);
		await flushStatus();
		expect(lineText(line)).not.toContain("87.5%");
		expect(calls).toBe(0);
	});

	it("does not request ModelDial until the usage segment is enabled", async () => {
		await isolateCache();
		vi.useFakeTimers();
		let calls = 0;
		const fetchStarted = Promise.withResolvers<void>();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async () => {
				calls++;
				fetchStarted.resolve();
				return Response.json(summary(0.125));
			}),
		);
		const model = { id: "claude-model", provider: "anthropic", contextWindow: 200_000, input: ["text"] };
		const line = statusLine(
			statusSession({
				model,
				state: { messages: [], model },
				modelRegistry: { isUsingSubscription: () => true },
				fetchUsageReports: async () => [],
			}),
			{ preset: "custom", leftSegments: ["model"], rightSegments: [], separator: "none" },
		);
		line.facts();
		vi.advanceTimersByTime(3_000);
		await flushStatus();
		expect(calls).toBe(0);

		line.previewSettings(USAGE_ONLY);
		line.refresh();
		line.facts();
		expect(line.facts().usingSubscription).toBe(true);
		expect(line.facts().model?.provider).toBe("anthropic");
		expect(effectiveStatusSettings(line.settings()).leftSegments).toContain("usage");
		vi.advanceTimersByTime(1_500);
		vi.useRealTimers();
		await Bun.sleep(20);
		await flushStatus();
		await fetchStarted.promise;
		expect(calls).toBe(1);
	});
});

function usageSpans(facts: StatusFacts) {
	return segmentView("usage", facts, effectiveStatusSettings(USAGE_ONLY))?.spans ?? [];
}
