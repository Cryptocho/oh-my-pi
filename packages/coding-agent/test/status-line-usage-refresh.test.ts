import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { cfgUsageRefreshInterval } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import { cfgTuiCodexResetFireworks } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { CodexResetFireworksEvent } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/codex-reset-fireworks";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import type { AgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	disposeStatusLines,
	flushStatus,
	lineText,
	type StatusSessionStub,
	statusLine,
	statusSession,
} from "./helpers/session-status-line";

/** The status line waits this long after a paint before it fetches usage (startup paints first). */
const FETCH_DELAY_MS = 1_500;
const HOUR = 3_600_000;
const USAGE_ONLY: Partial<StatusLineSettings> = {
	preset: "custom",
	leftSegments: ["usage"],
	rightSegments: [],
	separator: "powerline-thin",
};

type Fetch = (signal?: AbortSignal, background?: boolean) => Promise<unknown>;
type Identity = { accountId: string; email?: string; orgId?: string };

function session(fetchUsageReports: Fetch, provider = "anthropic", extra: StatusSessionStub = {}): AgentViewSession {
	const model = { id: "model", provider, contextWindow: 200_000, input: ["text"] };
	return statusSession({
		fetchUsageReports,
		state: { messages: [], model },
		model,
		sessionManager: { getSessionName: () => "test", getSessionId: () => "conversation-1" },
		...extra,
	});
}

function withIdentity(identity: () => object): StatusSessionStub {
	return { modelRegistry: { isUsingSubscription: () => false, authStorage: { oauth: { identity } } } };
}

function codexSession(
	fetch: Fetch,
	identity: () => Identity = () => ({ accountId: "account-1", email: "codex@example.com" }),
	extra: StatusSessionStub = {},
): AgentViewSession {
	return session(fetch, "openai-codex", { sessionId: "session-1", ...withIdentity(identity), ...extra });
}

function limit(provider: string, windowId: string, percent: number, resetsAt: number, scope: object = {}) {
	return {
		id: `${provider}:${windowId}`,
		label: windowId,
		scope: { provider, windowId, ...scope },
		window: { id: windowId, label: windowId, resetsAt },
		amount: { unit: "percent", usedFraction: percent / 100 },
	};
}

function claudeReport(percent: number, extra: Record<string, unknown> = {}) {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [limit("anthropic", "5h", percent, Date.now() + 60_000)],
		...extra,
	};
}

function grant(id: string, clears: string[], hours: number, extra: object = {}) {
	return {
		id,
		program: `${id}_program`,
		remainingCount: 1,
		usable: true,
		requiresLimit: false,
		clears,
		blocking: [],
		usedFractions: {},
		expiresAt: new Date(Date.now() + hours * HOUR).toISOString(),
		status: "available",
		...extra,
	};
}

interface CodexUsageState {
	sevenDayPercent: number;
	sevenDayResetAt: number;
	savedResets?: number;
	/** Expiry (epoch ms) of each saved reset, when the report lists them. */
	creditExpiresAt?: number[];
	omitFetchedAt?: boolean;
	tier?: string;
	plan?: string;
}

function codexReport(state: CodexUsageState, accountId = "account-1", email = "codex@example.com", orgId?: string) {
	return {
		provider: "openai-codex",
		...(state.omitFetchedAt ? {} : { fetchedAt: Date.now() }),
		metadata: { accountId, email, ...(orgId ? { orgId } : {}), ...(state.plan ? { planType: state.plan } : {}) },
		...(state.savedResets === undefined
			? {}
			: {
					resetCredits: {
						availableCount: state.savedResets,
						credits: state.creditExpiresAt?.map(at => ({
							expiresAt: new Date(at).toISOString(),
							status: "available",
						})),
					},
				}),
		limits: [
			{
				...limit("openai-codex", "7d", state.sevenDayPercent, state.sevenDayResetAt, {
					accountId,
					...(state.tier ? { tier: state.tier } : {}),
				}),
				id: "openai-codex:secondary",
			},
		],
	};
}

/** A session event and the repaint after it, then the fetch delay: reading the facts starts a due usage fetch. */
async function refresh(line: SessionStatusLine, advanceMs = 0): Promise<void> {
	if (advanceMs > 0) vi.advanceTimersByTime(advanceMs);
	line.refresh();
	line.facts();
	vi.advanceTimersByTime(FETCH_DELAY_MS);
	await flushStatus();
}

/** A refresh whose fetch hangs past the startup timeout. */
async function refreshTimingOut(line: SessionStatusLine): Promise<void> {
	await refresh(line);
	vi.advanceTimersByTime(2_000);
	await flushStatus();
}

const observers: Array<() => void> = [];

/** Keeps `line`'s facts observed, as the painted bar does, until `afterEach`: nothing else reads them. */
function observe(line: SessionStatusLine): void {
	observers.push(
		createRoot(dispose => {
			effect(() => {
				line.facts();
			});
			return dispose;
		}),
	);
}

function fireworkEvents(line: SessionStatusLine): CodexResetFireworksEvent[] {
	const events: CodexResetFireworksEvent[] = [];
	line.onCodexResetFireworks = event => events.push(event);
	return events;
}

describe("status line usage refresh", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		vi.useFakeTimers();
	});

	afterEach(() => {
		for (const stop of observers.splice(0)) stop();
		disposeStatusLines();
		vi.useRealTimers();
		resetSettingsForTest();
	});

	it("fetches usage only after the post-paint delay, never after disposal", async () => {
		let calls = 0;
		const line = statusLine(
			session(async () => {
				calls++;
				return [];
			}),
		);
		line.refresh();
		line.facts();
		expect(calls).toBe(0);
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushStatus();
		expect(calls).toBe(1);

		let disposedCalls = 0;
		const disposed = statusLine(
			session(async () => {
				disposedCalls++;
				return [];
			}),
		);
		disposed.dispose();
		lineText(disposed, 120);
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushStatus();
		expect(disposedCalls).toBe(0);
	});

	it.each(["google-ai-ultra", "anthropic"])(
		"only allows Ultra probes after an Ultra turn while viewing %s",
		async provider => {
			let emit!: (event: { type: string }) => void;
			let probes = 0;
			const line = statusLine(
				session(
					async (_signal, background) => {
						if (!background) probes++;
						return [];
					},
					provider,
					{
						subscribe(listener: typeof emit) {
							emit = listener;
							return () => {};
						},
					},
				),
			);
			await refresh(line);
			await refresh(line, HOUR);
			expect(probes).toBe(0);
			emit({ type: "turn_end" });
			await refresh(line);
			await refresh(line, HOUR);
			expect(probes).toBe(provider === "google-ai-ultra" ? 1 : 0);
		},
	);

	it("backs off after the startup timeout when usage fetching hangs", async () => {
		let calls = 0;
		const line = statusLine(
			session(() => {
				calls++;
				return Promise.withResolvers<unknown>().promise;
			}),
		);
		await refreshTimingOut(line);
		await refresh(line);
		expect(calls).toBe(1);
	});

	it("applies late usage reports that resolve after the startup timeout", async () => {
		const late = Promise.withResolvers<unknown>();
		const line = statusLine(
			session(() => late.promise),
			USAGE_ONLY,
		);
		await refreshTimingOut(line);
		expect(lineText(line, 120)).not.toContain("5h");
		late.resolve([claudeReport(42)]);
		await flushStatus();
		expect(lineText(line, 120)).toContain("5h 42%");
	});

	it("shows Claude's banked count, current availability, and expiry in the usage segment", async () => {
		const resetCredits = {
			availableCount: 3,
			redeemableCount: 0,
			reason: "weekly cooldown",
			credits: [
				grant("cedar", ["anthropic:5h", "anthropic:7d"], 48, {
					remainingCount: 3,
					usable: false,
					requiresLimit: true,
				}),
			],
		};
		const line = statusLine(
			session(async () => [claudeReport(25, { resetCredits })]),
			USAGE_ONLY,
		);
		await refresh(line);
		const output = lineText(line, 120);
		expect(output).toContain("✦ 3 (0 usable)");
		expect(output).toContain("exp 2d");
		expect(output).toContain("weekly cooldown");
	});

	it("counts down to the warned Claude grant, not an earlier one clearing only a quiet window", async () => {
		const report = claudeReport(10, {
			resetCredits: {
				availableCount: 2,
				redeemableCount: 1,
				nextCreditId: "juniper",
				eligible: true,
				credits: [grant("juniper", ["anthropic:5h"], 1), grant("cedar", ["anthropic:7d"], 6)],
			},
		});
		report.limits.push(limit("anthropic", "7d", 80, Date.now() + 80 * HOUR));
		const line = statusLine(
			session(async () => [report]),
			USAGE_ONLY,
		);
		await refresh(line);
		expect(lineText(line, 120)).toContain("▲ 1 exp 6h");
	});

	it.each([
		{ expiresInHours: 8 * 24, text: "✦ 1 exp 8d" },
		{ expiresInHours: 5 * 24, text: "✦ 1 ▲ 1 exp 5d" },
		{ expiresInHours: 6, text: "✦ 1 ▲ 1 exp 6h" },
	])("flags a Codex reset expiring in $expiresInHours h as $text", async ({ expiresInHours, text }) => {
		const state = {
			sevenDayPercent: 60,
			sevenDayResetAt: Date.now() + 80 * HOUR,
			savedResets: 1,
			creditExpiresAt: [Date.now() + expiresInHours * HOUR],
		};
		const line = statusLine(
			codexSession(async () => [codexReport(state)]),
			USAGE_ONLY,
		);
		await refresh(line);
		expect(lineText(line, 120)).toContain(text);
	});

	describe("saved-reset expiry notifications", () => {
		let noticeDir: TempDir | undefined;

		afterEach(async () => {
			AgentStorage.close();
			await noticeDir?.remove();
			noticeDir = undefined;
		});

		it("keeps Claude expiry warnings but leaves Codex expiry passive", async () => {
			noticeDir ??= TempDir.createSync("omp-reset-notice-");
			const storage = await AgentStorage.open(noticeDir.join("agent.db"));
			const notices: string[] = [];
			const noticeLine = (provider: string, fetch: Fetch) => {
				const line = statusLine(
					session(fetch, provider, { settings: Settings.isolated({}, { storage }) }),
					USAGE_ONLY,
				);
				line.onResetExpiryNotice = notice => notices.push(notice);
				return line;
			};

			const codex = noticeLine("openai-codex", async () => [
				codexReport({
					sevenDayPercent: 60,
					sevenDayResetAt: Date.now() + 80 * HOUR,
					savedResets: 1,
					creditExpiresAt: [Date.now() + 5 * HOUR],
				}),
			]);
			await refresh(codex);
			expect(notices).toEqual([]);
			expect(lineText(codex, 120)).toContain("▲ 1 exp 5h");

			const claude = noticeLine("anthropic", async () => [
				claudeReport(60, {
					resetCredits: {
						availableCount: 1,
						redeemableCount: 0,
						credits: [grant("cedar", ["anthropic:5h"], 5)],
					},
				}),
			]);
			await refresh(claude);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("Saved Anthropic reset");
		});
	});

	it("re-fetches usage immediately when the session rotates to another org under the same email", async () => {
		let calls = 0;
		let orgId = "org-team";
		const fetch = async () => {
			calls++;
			return [claudeReport(10)];
		};
		// Same provider + email + account throughout — only the org rotates.
		const line = statusLine(
			session(
				fetch,
				"anthropic",
				withIdentity(() => ({ email: "shared@example.com", accountId: "account-shared", orgId })),
			),
		);
		await refresh(line);
		// Same org within the cache TTL: served from cache, no refetch.
		await refresh(line);
		expect(calls).toBe(1);
		orgId = "org-max";
		await refresh(line);
		expect(calls).toBe(2);
	});

	/**
	 * A painted bar whose model switches from `model-a` to `model-b` while `model-a`'s usage fetch (`first`) is
	 * pending; every later fetch answers 77%. No event or repaint request follows the switch.
	 */
	async function switchModelMidFetch(
		first: Promise<unknown>,
	): Promise<{ line: SessionStatusLine; calls: () => number }> {
		let calls = 0;
		const model = { id: "model-a", provider: "anthropic", contextWindow: 200_000, input: ["text"] };
		const line = statusLine(
			session(
				() => {
					calls++;
					return calls === 1 ? first : Promise.resolve([claudeReport(77)]);
				},
				"anthropic",
				{ state: { messages: [], model }, model },
			),
			USAGE_ONLY,
		);
		observe(line);
		await refresh(line);
		expect(calls).toBe(1);
		// The usage key changes while the first model's fetch is still pending.
		model.id = "model-b";
		await refresh(line);
		expect(calls).toBe(1);
		return { line, calls: () => calls };
	}

	it("fetches the new model's usage when the model switches while a fetch is in flight", async () => {
		const first = Promise.withResolvers<unknown>();
		const { line, calls } = await switchModelMidFetch(first.promise);
		first.resolve([claudeReport(10)]);
		await flushStatus();
		// No time passes beyond the fetch delay: the superseded fetch must not start the new key's TTL.
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushStatus();
		expect(calls()).toBe(2);
		expect(lineText(line, 120)).toContain("5h 77%");
	});

	it("fetches the new model's usage after a model switch when usage polling is off", async () => {
		cfgUsageRefreshInterval.set(Settings.instance, "off");
		const first = Promise.withResolvers<unknown>();
		const { line, calls } = await switchModelMidFetch(first.promise);
		first.resolve([claudeReport(10)]);
		await flushStatus();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushStatus();
		expect(calls()).toBe(2);
		expect(lineText(line, 120)).toContain("5h 77%");
	});

	it("fetches the new model's usage once the superseded fetch passes its deadline", async () => {
		const { line, calls } = await switchModelMidFetch(Promise.withResolvers<unknown>().promise);
		vi.advanceTimersByTime(2_000);
		await flushStatus();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushStatus();
		expect(calls()).toBe(2);
		expect(lineText(line, 120)).toContain("5h 77%");
	});

	describe("reset fireworks", () => {
		const resetAt = Date.now() + 80 * HOUR;
		const nextResetAt = resetAt + 7 * 24 * HOUR;

		/** Events emitted while the active account's reports move through `states`, five minutes apart. */
		async function eventsFor(states: CodexUsageState[], enabled = true): Promise<CodexResetFireworksEvent[]> {
			if (enabled) cfgTuiCodexResetFireworks.set(Settings.instance, true);
			let state = states[0]!;
			const line = statusLine(codexSession(async () => [codexReport(state)]));
			const events = fireworkEvents(line);
			await refresh(line);
			for (const next of states.slice(1)) {
				state = next;
				await refresh(line, 5 * 60_000);
			}
			return events;
		}

		/** A weekly-window snapshot: used percent, saved-reset balance (undefined: unavailable), extras. */
		const wk = (sevenDayPercent: number, savedResets?: number, extra: Partial<CodexUsageState> = {}) => ({
			sevenDayPercent,
			sevenDayResetAt: resetAt,
			savedResets,
			...extra,
		});
		const next = { sevenDayResetAt: nextResetAt };
		const spark = { tier: "spark", plan: "pro" };

		it.each<{ name: string; states: CodexUsageState[]; enabled?: boolean; events?: CodexResetFireworksEvent[] }>([
			{ name: "stays opt-in while advancing the disabled baseline", states: [wk(42, 0), wk(0, 0)], enabled: false },
			{
				name: "emits distinct events for an unscheduled weekly reset and a newly banked reset",
				states: [wk(42, 0), wk(41, 0), wk(2, 0, next), wk(25, 0, next), wk(25.2, 1, next)],
				events: [{ kind: "unscheduled-weekly-reset" }, { kind: "saved-reset-banked", added: 1, available: 1 }],
			},
			{
				name: "compares weekly reset drops only within the same Codex quota tier",
				states: [wk(42, 0, spark), wk(2, 0, { plan: "pro" }), wk(42, 0, spark), wk(2, 0, { ...spark, ...next })],
				events: [{ kind: "unscheduled-weekly-reset" }],
			},
			{
				name: "keeps an unavailable saved-reset count unknown across refreshes",
				states: [wk(18, 1), wk(18.1), wk(18.1, 1)],
			},
			{
				name: "suppresses an early weekly drop when a prior saved-reset balance becomes unavailable",
				states: [wk(42, 1), wk(0)],
			},
			{
				name: "does not infer an observation time when the provider omits fetchedAt",
				states: [wk(42, 0), wk(0, 0, { omitFetchedAt: true })],
			},
		])("$name", async ({ states, enabled = true, events = [] }) => {
			expect(cfgTuiCodexResetFireworks.get(Settings.instance)).toBe(false);
			expect(await eventsFor(states, enabled)).toEqual(events);
		});

		it("binds each reset snapshot to the account identity used to normalize it", async () => {
			cfgTuiCodexResetFireworks.set(Settings.instance, true);
			const reports = [codexReport(wk(18, 0), "account-a"), codexReport(wk(22, 1), "account-b")];
			const identityLookups: string[] = [];
			const line = statusLine(
				codexSession(
					async () => reports,
					() => ({ accountId: identityLookups.shift() ?? "account-a" }),
				),
			);
			const events = fireworkEvents(line);
			await refresh(line);
			// The refresh starts under A, but B is active when its report is normalized.
			// A later identity lookup must not attribute B's saved reset to A.
			identityLookups.push("account-a", "account-b", "account-a");
			await refresh(line, 5 * 60_000);
			expect(events).toEqual([]);
		});

		it("does not attribute a workspace sibling's saved resets to the active credential", async () => {
			cfgTuiCodexResetFireworks.set(Settings.instance, true);
			const ws = "workspace-1";
			let bobSavedResets = 0;
			const fetch = async () => [
				codexReport(wk(18, 0), ws, "alice@example.com", ws),
				codexReport(wk(22, bobSavedResets), ws, "bob@example.com", ws),
			];
			const line = statusLine(codexSession(fetch, () => ({ accountId: ws, email: "alice@example.com", orgId: ws })));
			const events = fireworkEvents(line);
			await refresh(line);
			bobSavedResets = 1;
			await refresh(line, 5 * 60_000);
			expect(events).toEqual([]);
		});

		it("discards a timed-out report after a newer refresh applies", async () => {
			cfgTuiCodexResetFireworks.set(Settings.instance, true);
			const stale = Promise.withResolvers<unknown>();
			let calls = 0;
			const line = statusLine(
				codexSession(async () => {
					calls++;
					return calls === 1 ? stale.promise : [codexReport(wk(0, 0))];
				}),
			);
			const events = fireworkEvents(line);
			await refreshTimingOut(line);
			await refresh(line, 5 * 60_000);
			stale.resolve([codexReport(wk(42, 1))]);
			await flushStatus();
			await refresh(line, 5 * 60_000);
			expect(calls).toBe(3);
			expect(events).toEqual([]);
		});
	});
});
