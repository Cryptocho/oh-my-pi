import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	arbitrateMentions,
	ChatMentionSource,
	FilesMentionSource,
	MATCH_TIER,
	IntegrationsMentionSource,
	SshMentionSource,
	type MatchTier,
	type MentionItem,
	type MentionQuery,
	type MentionSource,
	type MentionSourceMeta,
	type MentionSourceResult,
	parseMentionQuery,
	UnifiedMentionEngine,
} from "../../src/autocomplete/mentions";
import { type MentionMesh, PeerMentions } from "../../src/autocomplete/mentions/sources/agents";
import { GithubMentionPart } from "../../src/autocomplete/mentions/sources/forge";
import type { SlashCommand } from "../../src/autocomplete/autocomplete";
import { createPromptActionAutocompleteProvider } from "../../src/autocomplete/prompt-actions";
import * as ghCommon from "../../src/tools/gh-common";
import { KeybindingsManager } from "../../src/config/keybindings/keybindings";
import type { MeshPeer } from "../../src/irc/mesh-protocol";
import * as sessionIndex from "../../src/session/session-index";
import * as sessionPaths from "../../src/session/session-paths";
import * as githubCache from "../../src/tools/github-cache";
import { Composer } from "../../src/ui/composer/composer";
import { key, sendKey } from "../ui/composer/harness";

type Category = MentionItem["category"];

function fakeItem(
	category: Category,
	id: string,
	label: string,
	tier: MatchTier,
	extra?: Partial<MentionItem>,
): MentionItem {
	return {
		category,
		tier,
		value: id,
		insertText: id,
		appendSpace: true,
		label,
		pickerItem: { id: `${category}:${id}`, label },
		...extra,
	};
}

/** A source result over `items`: best tier and total derived from them unless overridden. */
function res(category: Category, items: MentionItem[], extra?: Partial<MentionSourceResult>): MentionSourceResult {
	const bestTier = items.reduce<MatchTier>((best, item) => (item.tier < best ? item.tier : best), MATCH_TIER.None);
	return { category, items, bestTier, total: items.length, available: true, ...extra };
}

/** A synchronous source that always answers `items`. */
function staticSource(
	id: Category,
	label: string,
	items: MentionItem[],
	extra?: Partial<MentionSourceResult>,
): MentionSource {
	return { id, label, querySync: () => res(id, items, extra) };
}

const opusEffort = (supported: Effort[]) => ({
	modelEffort: {
		selector: "anthropic/claude-opus-4-6",
		displayName: "Claude Opus 4.6",
		supported,
		selected: "auto" as const,
		provider: "anthropic",
	},
});
const ask = (text: string): MentionQuery => parseMentionQuery(text)!;
const inserts = (r: { items: readonly MentionItem[] } | null | undefined) => r?.items.map(item => item.insertText);
const signal = () => new AbortController().signal;

/**
 * Runs `body` against a session bucket holding one header-only transcript per entry of
 * `sessions`, with only the `indexed` ones in the title index.
 */
async function withSessionBucket(
	sessions: readonly { id: string; title: string; indexed?: boolean }[],
	body: (cwd: string) => Promise<void>,
): Promise<void> {
	const temp = TempDir.createSync("pi-session-mentions-");
	const cwd = temp.path();
	const titles = new Map(sessions.filter(s => s.indexed).map((s): [string, string] => [s.id, s.title]));
	const spies = [
		spyOn(sessionPaths, "sessionDirForCwd").mockReturnValue(cwd),
		spyOn(sessionIndex, "listSessionTitles").mockReturnValue(titles),
		spyOn(sessionIndex, "recordSessionTitles").mockImplementation(() => {}),
	];
	try {
		const timestamp = "2026-06-27T00:00:00.000Z";
		for (const { id, title } of sessions) {
			await Bun.write(
				path.join(cwd, `2026-06-27T00-00-00-000Z_${id}.jsonl`),
				`${JSON.stringify({ type: "session", id, cwd, title, timestamp })}\n`,
			);
		}
		await body(cwd);
	} finally {
		for (const spy of spies) spy.mockRestore();
		await temp.remove();
	}
}

it("lists cross-project peers before indexed and unindexed history, even when history matches better", async () => {
	const indexed = "01900000-0000-7000-8000-000000000001";
	const unindexed = "01900000-0000-7000-8000-000000000002";
	await withSessionBucket(
		[
			{ id: indexed, title: "Indexed session", indexed: true },
			{ id: unindexed, title: "Unindexed session" },
		],
		async cwd => {
			const other: MeshPeer = {
				pid: 4812,
				project: "/work/other",
				title: "Reindexed",
				sessionFile: null,
				status: "idle",
				agents: [],
			};
			const source = new ChatMentionSource({
				getCwd: () => cwd,
				mesh: () => ({ project: cwd, peers: ({ allProjects } = {}) => (allProjects ? [other] : []) }),
			});
			await source.warm();
			const query = ask("@chat:Indexed");
			expect(inserts(source.querySync(query))).toEqual(["agent://4812", `session://${indexed}`]);
			expect(inserts(await source.queryAsync(query, signal()))).toEqual([
				"agent://4812",
				`session://${indexed}`,
				`session://${unindexed}`,
			]);
			expect(inserts(source.querySync(ask("@chat:Unindexed")))).toEqual([`session://${unindexed}`]);
		},
	);
});

it("lists a live peer's session once, as the peer, and as history again once the peer is not listed", async () => {
	const id = "01900000-0000-7000-8000-000000000003";
	await withSessionBucket([{ id, title: "PROF: Investigate slowness", indexed: true }], async cwd => {
		const peer: MeshPeer = {
			pid: 5150,
			project: cwd,
			title: "PROF: Investigate slowness",
			sessionId: id,
			sessionFile: null,
			status: "running",
			agents: [],
		};
		const source = new ChatMentionSource({ getCwd: () => cwd, mesh: () => ({ project: cwd, peers: () => [peer] }) });
		await source.warm();
		const query = ask("@PROF");
		expect(inserts(source.querySync(query))).toEqual(["agent://5150"]);
		expect(inserts(await source.queryAsync(query, signal()))).toEqual(["agent://5150"]);
		// A plain `@` lists only running and idle peers: a parked one's session stays reachable as history.
		peer.status = "parked";
		expect(inserts(source.querySync(query))).toEqual([`session://${id}`]);
	});
});

describe("parseMentionQuery", () => {
	const hints = {
		isKnownProvider: (head: string) => head === "anthropic",
		isKnownDir: (head: string) => head === "src",
	};

	it.each<[string, Partial<MentionQuery>]>([
		["ask @", { trigger: "@", prefix: "@", query: "" }],
		[
			"ask ^opus:h",
			{
				trigger: "^",
				prefix: "^opus:h",
				query: "opus",
				syntaxLock: "models",
				modelSuffix: { typed: "h", literal: "opus:h" },
			},
		],
		[
			"ask ^opus:high:f",
			{
				query: "opus",
				modelSuffix: { typed: "f", fixed: { kind: "effort", effort: Effort.High }, literal: "opus:high:f" },
			},
		],
		["ask ^qwen3:8b:fa", { query: "qwen3:8b", modelSuffix: { typed: "fa", literal: "qwen3:8b:fa" } }],
		["see #3164", { trigger: "#", prefix: "#3164", query: "3164", syntaxLock: "vcs", subKind: "github" }],
		["see pr #42", { trigger: "#", prefix: "pr #42", query: "42", syntaxLock: "vcs", subKind: "pr" }],
		["@chat:auth", { syntaxLock: "chat", query: "auth" }],
		["@m:opus:high", { syntaxLock: "models", query: "opus", modelSuffix: { typed: "high", literal: "opus:high" } }],
		["@git:main", { syntaxLock: "vcs", query: "main" }],
		["@git:branch:feat/x", { syntaxLock: "vcs", subKind: "branch", query: "feat/x" }],
		["@git:diff:", { syntaxLock: "vcs", subKind: "diff", query: "" }],
		["@git:pr:opus", { syntaxLock: "vcs", subKind: "pr", query: "opus" }],
		["@git:#12", { syntaxLock: "vcs", subKind: "github", query: "12" }],
		["@#99", { syntaxLock: "vcs", subKind: "github", query: "99" }],
		["@int:notes", { syntaxLock: "integrations", query: "notes" }],
		["@ssh:prod", { syntaxLock: "ssh", query: "prod" }],
		["@s:", { syntaxLock: "secrets", query: "" }],
		["see (@S:Demo", { prefix: "@S:Demo", syntaxLock: "secrets", query: "Demo" }],
		['@"folder @s:demo', { syntaxLock: "files", query: "folder @s:demo" }],
		["@composer.tsx:42-80", { syntaxLock: "files", query: "composer.tsx", fileLineSuffix: ":42-80" }],
		["@a1b2c3d", { syntaxLock: "vcs", query: "a1b2c3d" }],
		["@./x", { syntaxLock: "files", query: "./x" }],
	])("parses %p", (text, expected) => {
		expect(parseMentionQuery(text)).toMatchObject(expected);
	});

	it("leaves removed or unknown tokens unlocked, disambiguates slashes by hints, and ignores prose", () => {
		// `@pr:`/`@iss:` moved into Git; `@f:` gave way to path syntax.
		for (const text of ["ask @", "@p2p:auth", "@ses:auth", "@pr:", "@iss:", "@f:"])
			expect(parseMentionQuery(text)?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("@anthropic/opus", hints)?.syntaxLock).toBe("models");
		expect(parseMentionQuery("@src/ui", hints)?.syntaxLock).toBe("files");
		expect(parseMentionQuery("@feat/auth", hints)?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("user@example.com")).toBeNull();
		expect(parseMentionQuery("just typing prose")).toBeNull();
	});
});

describe("arbitrateMentions (Intent Arbiter & Anti-Noise Budgeting)", () => {
	const metas: MentionSourceMeta[] = [
		{ id: "files", label: "Files" },
		{ id: "models", label: "Models" },
		{ id: "chat", label: "Chat" },
		{ id: "vcs", label: "Git" },
		{ id: "integrations", label: "Integrations" },
		{ id: "ssh", label: "SSH" },
		{ id: "secrets", label: "Secrets" },
	];

	it("lists what Files predicts on a bare @ without locking it, beside every registered scope", () => {
		const files = Array.from({ length: 50 }, (_, i) => fakeItem("files", `@f${i}.ts`, `f${i}.ts`, MATCH_TIER.Medium));
		const models = Array.from({ length: 20 }, (_, i) =>
			fakeItem("models", `^m/${i}`, `Model ${i}`, MATCH_TIER.Medium),
		);
		const out = arbitrateMentions(
			{ trigger: "@", prefix: "@", query: "", rawBody: "" },
			[
				res("files", files, { total: 150 }),
				res("models", models),
				res("chat", [fakeItem("chat", "session://abc", "Auth debug", MATCH_TIER.Medium)]),
				res("vcs", [], { available: false }),
			],
			metas,
		);
		expect(inserts(out)).toEqual(files.map(item => item.insertText));
		expect(out.palette.scope).toBeUndefined();
		expect(out.palette.lockedScope).toBeUndefined();
		// Ids, labels and icons in Tab order, a count only for 1..99 matches.
		expect(out.palette.scopes).toEqual([
			{ id: "files", label: "Files", icon: "file" },
			{ id: "models", label: "Models", icon: "cpu", count: 20 },
			{ id: "chat", label: "Chat", icon: "message", count: 1 },
			{ id: "git", label: "Git", icon: "git-branch" },
			{ id: "integrations", label: "Integrations", icon: "link" },
			{ id: "ssh", label: "SSH", icon: "host" },
			{ id: "secrets", label: "Secrets", icon: "lock" },
		]);
	});

	it("reports the scope a mention's syntax names and what is typed after the scope token", () => {
		const palette = (text: string, sources = metas) => {
			const { scope, typed } = arbitrateMentions(ask(text), [], sources).palette;
			return { scope, typed };
		};
		expect(palette("@m:opus:high")).toEqual({ scope: "models", typed: "opus:high" });
		expect(palette("@git:branch:feat")).toEqual({ scope: "git", typed: "branch:feat" });
		expect(palette("@./src")).toEqual({ scope: "files", typed: "./src" });
		expect(palette("^opus:h")).toEqual({ scope: "models", typed: "opus:h" });
		expect(palette("see #3164")).toEqual({ scope: "git", typed: "3164" });
		expect(palette("see issue #42")).toEqual({ scope: "git", typed: "42" });
		expect(palette("@s:demo")).toEqual({ scope: "secrets", typed: "demo" });
		// A category without a registered source has no scope to light.
		expect(palette("^opus", [{ id: "files", label: "Files" }])).toEqual({ scope: undefined, typed: "opus" });

		// Every GitHub reference narrows the same Git scope, which shows the merged match count.
		const git = res("vcs", [fakeItem("vcs", "pr://7", "#7", MATCH_TIER.Medium)], { total: 7 });
		for (const text of ["@git:", "@#7", "@git:#7"]) {
			const { scope, scopes } = arbitrateMentions(ask(text), [git], metas).palette;
			expect({ scope, count: scopes.find(view => view.id === "git")?.count }).toEqual({ scope: "git", count: 7 });
		}
	});

	it("advertises the saved secret shortcut only when the Secrets source is enabled", () => {
		const query = ask("@s");
		const available = arbitrateMentions(query, [res("secrets", [])], metas);
		expect(available.items).toMatchObject([
			{ insertText: "@s:", description: "Tag a saved secret", isNamespaceShortcut: true },
		]);

		const unavailable = arbitrateMentions(query, [res("secrets", [], { available: false })], metas);
		expect(unavailable.items).toEqual([]);
		expect(unavailable.palette.scopes.map(scope => scope.id)).not.toContain("secrets");
	});

	it("suppresses weak cross-category noise and auto-focuses a clear winner", () => {
		const out = arbitrateMentions(
			{ trigger: "@", prefix: "@opus", query: "opus", rawBody: "opus" },
			[
				res("models", [
					fakeItem("models", "^anthropic/claude-opus-4-6", "Claude Opus 4.6", MATCH_TIER.Strong),
					fakeItem("models", "^anthropic/claude-opus-4-5", "Claude Opus 4.5", MATCH_TIER.Strong),
				]),
				res("files", [fakeItem("files", "@src/policy/utils/state.ts", "state.ts", MATCH_TIER.Weak)]),
			],
			metas,
		);
		expect(out.items.map(i => i.category)).toEqual(["models", "models"]);
		expect(out.palette.lockedScope).toBe("models");
		expect(out.palette.scope).toBeUndefined();
	});

	it("keeps Files on top when tied with another strong category", () => {
		const out = arbitrateMentions(
			{ trigger: "@", prefix: "@main", query: "main", rawBody: "main" },
			[
				res("vcs", [fakeItem("vcs", "git://branch/main", "main", MATCH_TIER.Exact)]),
				res("files", [fakeItem("files", "@src/main.ts", "main.ts", MATCH_TIER.Exact)]),
			],
			metas,
		);
		expect(out.items.map(i => i.category)).toEqual(["files", "vcs"]);
		expect(out.palette.lockedScope).toBeUndefined();
	});
});

it("FilesMentionSource lists every entry of a directory a path names, past a search's depth", async () => {
	const temp = TempDir.createSync("pi-file-mentions-");
	try {
		const names = Array.from({ length: 40 }, (_, i) => `d${String(i).padStart(2, "0")}`);
		for (const name of names) fs.mkdirSync(path.join(temp.path(), "crates", name), { recursive: true });
		const query = parseMentionQuery("@crates/", { isKnownDir: head => head === "crates" })!;
		const listed = await new FilesMentionSource({ getBasePath: () => temp.path() }).queryAsync(
			query,
			signal(),
			() => {},
		);
		const out = arbitrateMentions(query, [listed!], [{ id: "files", label: "Files" }]);
		expect(out.items.map(item => item.label)).toEqual(names.map(name => `${name}/`));
	} finally {
		await temp.remove();
	}
});

describe("PeerMentions", () => {
	const longTitle = "COMMIT: Very long session title that would truncate away subagent names";
	const peers: MeshPeer[] = [
		{
			pid: 4812,
			project: "/work/app",
			title: longTitle,
			sessionFile: null,
			status: "idle",
			agents: [
				{ id: "WorkerA", status: "running", sessionFile: "/tmp/worker-a.jsonl" },
				{ id: "ParkedOld", status: "parked", sessionFile: "/tmp/parked.jsonl" },
			],
		},
		{ pid: 7001, project: "/work/stencil", title: "MENT", sessionFile: null, status: "running", agents: [] },
		{ pid: 7100, project: "/work/stencil", title: "Gone", sessionFile: null, status: "parked", agents: [] },
	];
	const mesh: MentionMesh = {
		project: "/work/app",
		peers: options => (options?.allProjects ? peers : peers.filter(peer => peer.project === "/work/app")),
	};
	const source = new PeerMentions({ mesh: () => mesh });

	it("lists only this project's live peer sessions (never subagents) on plain @, every project's in @chat:", () => {
		const all = source.querySync({ trigger: "@", prefix: "@", query: "", rawBody: "" });
		expect(inserts(all)).toEqual(["agent://4812"]);
		expect(all.items[0]!.label).toBe(longTitle);
		expect(all.items[0]!.pickerItem.badges?.some(b => b.text === "peer")).toBe(true);

		const locked = source.querySync(ask("@chat:"));
		expect(inserts(locked)).toEqual(["agent://4812", "agent://7001", "agent://7100"]);
		expect(locked.items[1]!.pickerItem.facts?.right).toBe("stencil · pid 7001");
	});

	it("finds live peers of every project by title once a query is typed", () => {
		expect(inserts(source.querySync(ask("@ment")))).toEqual(["agent://7001"]);
		expect(inserts(source.querySync(ask("@gone")))).toEqual([]);
	});
});

describe("GithubMentionPart (the GitHub half of Git)", () => {
	afterEach(() => vi.restoreAllMocks());

	it("identifies a known number's kind from the prefetched index and narrows @git:pr:/@git:issue:", async () => {
		vi.spyOn(vcs, "git").mockReturnValue({ info: () => ({}) } as never);
		vi.spyOn(ghCommon, "tryResolveCurrentRepo").mockResolvedValue("owner/repo");
		vi.spyOn(githubCache, "resolveGithubCacheAuthKey").mockReturnValue("key");
		vi.spyOn(githubCache, "readForgeIndexSync").mockReturnValue([
			{
				kind: "issue",
				number: 12,
				title: "Crash on resume",
				state: "open",
				author: "tester",
				updatedAt: "",
				fetchedAt: 0,
			},
		]);
		const part = new GithubMentionPart(() => "/repo");
		// One async pass resolves the repo and reads the index; sync queries are deterministic after.
		await part.queryAsync(ask("@git:#12"), signal(), () => {});
		expect(inserts(part.querySync(ask("@git:#12")))).toEqual(["issue://12"]);
		// Unknown to the index: both kinds stay candidates.
		expect(inserts(part.querySync(ask("@git:#99")))).toEqual(["pr://99", "issue://99"]);
		expect(inserts(part.querySync(ask("@git:pr:")))).toEqual([]);
		expect(inserts(part.querySync(ask("@git:issue:")))).toEqual(["issue://12"]);
	});
});

describe("IntegrationsMentionSource & SshMentionSource", () => {
	it("lists mentionable preludes, then concrete MCP resources (not templates), loading unloaded catalogs async", async () => {
		const catalogs = new Map<string, { resources: { uri: string; name: string }[]; templates: never[] }>([
			["notes", { resources: [{ uri: "test://notes/today", name: "Today" }], templates: [] }],
		]);
		const ensured: string[] = [];
		const manager = {
			getConnectedServers: () => ["notes", "ibkr"],
			getServerResources: (name: string) => catalogs.get(name),
			ensureServerResources: async (name: string) => {
				ensured.push(name);
				catalogs.set(name, {
					resources: [{ uri: "ibkr://portfolio/positions", name: "Positions" }],
					templates: [],
				});
			},
		};
		const source = new IntegrationsMentionSource({ manager: () => manager as never });
		const sync = source.querySync(ask("@int:"));
		expect(inserts(sync)).toEqual(["help://eval/computer", "help://eval/browser", "mcp://test://notes/today"]);
		expect(sync.loading).toBe(true);
		const final = await source.queryAsync(ask("@int:"), signal(), () => {});
		expect(ensured).toEqual(["ibkr"]);
		expect(inserts(final)).toEqual([
			"help://eval/computer",
			"help://eval/browser",
			"mcp://test://notes/today",
			"mcp://ibkr://portfolio/positions",
		]);
		// Unlocked `@`: only strong label/uri matches surface, never fuzzy noise.
		expect(source.querySync(ask("@pos")).items.map(i => i.label)).toEqual(["Positions"]);
		expect(source.querySync(ask("@tsn")).items).toEqual([]);
	});

	it("offers computer use on a bare @computer even without MCP", () => {
		const source = new IntegrationsMentionSource({ manager: () => undefined });
		const result = source.querySync(ask("@computer"));
		expect(inserts(result)).toEqual(["help://eval/computer"]);
		expect(result.bestTier).toBe(MATCH_TIER.Exact);
		expect(inserts(source.querySync(ask("@int:use")))).toEqual(["help://eval/computer", "help://eval/browser"]);
	});

	it("ranks configured SSH hosts and inserts ssh://<host>/", async () => {
		const source = new SshMentionSource({
			getCwd: () => "/repo",
			loadHosts: async () =>
				[
					{ name: "prod-db", host: "10.0.0.5", username: "deploy" },
					{ name: "staging", host: "staging.example.com" },
				] as never,
		});
		expect(source.querySync(ask("@ssh:")).loading).toBe(true);
		const loaded = await source.queryAsync(ask("@ssh:"), signal(), () => {});
		expect(inserts(loaded)).toEqual(["ssh://prod-db/", "ssh://staging/"]);
		expect(loaded!.items[0]!.description).toBe("deploy@10.0.0.5");
		expect(source.querySync(ask("@stag")).items.map(i => i.label)).toEqual(["staging"]);
	});
});

describe("UnifiedMentionEngine async streaming", () => {
	it("never dispatches a locked secret query to non-secret sources, even without a Secrets source", async () => {
		const querySync = vi.fn(() => res("files", []));
		const engine = new UnifiedMentionEngine({
			getBasePath: () => process.cwd(),
			sources: [{ id: "files", label: "Files", querySync }],
		});
		const text = "@S:unknown";
		const result = await engine.queryAsync([text], 0, text.length, undefined);
		expect(result?.mention.lockedScope).toBe("secrets");
		expect(result?.items).toEqual([]);
		expect(querySync).not.toHaveBeenCalled();
	});

	it("paints a continued query with the last hits that still match until the async pass refines them", async () => {
		const files: MentionSource = {
			id: "files",
			label: "Files",
			querySync: () =>
				res("files", [fakeItem("files", "@crates/tern/CHANGELOG.md", "CHANGELOG.md", MATCH_TIER.Weak)], {
					loading: true,
				}),
			queryAsync: async () =>
				res("files", [
					fakeItem("files", "@crates/", "crates/", MATCH_TIER.Strong),
					fakeItem("files", "@crate/", "crate/", MATCH_TIER.Strong),
					fakeItem("files", "@crumbs/", "crumbs/", MATCH_TIER.Medium),
				]),
		};
		const engine = new UnifiedMentionEngine({ getBasePath: () => process.cwd(), sources: [files] });
		await engine.queryAsync(["@cr"], 0, 3, undefined);
		const labels = (text: string) => engine.querySync([text], 0, text.length)?.items.map(i => i.label);
		// Typing on narrows what showed; backspacing keeps it until the async pass widens it.
		expect(labels("@cra")).toEqual(["crates/", "crate/"]);
		expect(labels("@cr")).toEqual(["crates/", "crate/"]);
		// An unrelated query has nothing to carry: the sync tier's own rows show.
		expect(labels("@zz")).toEqual(["CHANGELOG.md"]);
	});

	it("returns Tier 0 sync results immediately while slow async source streams later", async () => {
		const slow = Promise.withResolvers<MentionSourceResult>();
		const opus = fakeItem(
			"models",
			"^anthropic/claude-opus-4-6",
			"Claude Opus 4.6",
			MATCH_TIER.Strong,
			opusEffort([Effort.Low, Effort.High]),
		);
		const engine = new UnifiedMentionEngine({
			getBasePath: () => process.cwd(),
			sources: [
				staticSource("models", "Models", [opus]),
				{ ...staticSource("files", "Files", [], { loading: true }), queryAsync: () => slow.promise },
			],
		});
		const syncSnap = engine.querySync(["@op"], 0, 3)!;
		expect(syncSnap.items[0]!.insertText).toBe("^anthropic/claude-opus-4-6");
		expect(syncSnap.hasAsyncPending).toBe(true);
		expect(syncSnap.mention.loading).toBe(true);

		const partials: number[] = [];
		const task = engine.queryAsync(["@op"], 0, 3, undefined, snap => partials.push(snap.items.length));
		slow.resolve(res("files", [fakeItem("files", "@src/op.ts", "op.ts", MATCH_TIER.Exact)]));
		const final = (await task)!;
		expect(final.items.map(i => i.category)).toContain("files");
		expect(final.mention.loading).toBe(false);
		expect(partials.length).toBeGreaterThanOrEqual(1);
	});
});

describe("mention scope controls in Composer", () => {
	const fileSource = staticSource("files", "Files", [
		fakeItem("files", "@src/index.ts", "index.ts", MATCH_TIER.Exact),
	]);
	const modelSource = staticSource("models", "Models", [
		fakeItem(
			"models",
			"^anthropic/claude-opus-4-6",
			"Claude Opus 4.6",
			MATCH_TIER.Exact,
			opusEffort([Effort.Low, Effort.High, Effort.Max]),
		),
	]);
	const chatSource = staticSource("chat", "Chat", [], { available: false });
	/** A composer over `sources`: by default one file, one model with thinking levels, and an empty Chat scope. */
	function mentionComposer(
		sources: readonly MentionSource[] = [fileSource, modelSource, chatSource],
		commands: SlashCommand[] = [],
	) {
		const noop = () => {};
		const provider = createPromptActionAutocompleteProvider({
			commands,
			basePath: process.cwd(),
			unifiedMentions: new UnifiedMentionEngine({ getBasePath: () => process.cwd(), sources }),
			keybindings: KeybindingsManager.inMemory(),
			copyCurrentLine: noop,
			copyPrompt: noop,
			undo: noop,
			moveCursorToMessageEnd: noop,
			moveCursorToMessageStart: noop,
			moveCursorToLineStart: noop,
			moveCursorToLineEnd: noop,
		});
		const composer = new Composer({ autocomplete: provider });
		composer.setRichTextParser({
			resolveModel: selector =>
				selector.startsWith("anthropic/claude-opus-4-6") ? { name: "Claude Opus 4.6", selector } : undefined,
		});
		const env = corpusEnvironment("dark");
		paintNode(env, composer.node, 80);
		const press = (id: string, raw = "") => composer.handleDraftKey({ id, kind: "press", raw });
		return {
			composer,
			press,
			type: (text: string) => {
				for (const char of text) sendKey(composer.node, composer.field, key(char));
			},
			retype: (text: string) => {
				composer.setText("");
				for (const char of text) sendKey(composer.node, composer.field, key(char));
			},
			tab: () => press("tab", "\t"),
			shiftTab: () => press("shift+tab", "\x1b[Z"),
			backspace: () => sendKey(composer.node, composer.field, key("\x7f")),
			/** The rows painted under the field: the scope strip, then the list. */
			popup: (width = 80) => plainRows(paintNode(env, composer.node, width).rows).slice(2),
			/** The visible draft and whether its completion popup is open. */
			state: () => ({ text: composer.text(), open: composer.completing() }),
		};
	}

	it("predicts files on a bare @, searches every category once typed, and Tab then completes the row", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			const bare = ui.popup();
			for (const label of ["Files", "Models", "Chat"]) expect(bare[0]).toContain(label);
			expect(bare.slice(1).join("\n")).toContain("index.ts");
			expect(bare.join("\n")).not.toContain("Claude Opus 4.6");
			// Too narrow for its labels, the strip keeps a line of glyphs over the same list.
			const narrow = ui.popup(24);
			expect(narrow[0]).not.toContain("Files");
			expect(narrow[0]?.trim()).not.toBe("");
			expect(narrow.slice(1).join("\n")).toContain("index.ts");

			ui.type("i");
			const typed = ui.popup().join("\n");
			expect(typed).toContain("index.ts");
			expect(typed).toContain("Claude Opus 4.6");
			ui.tab();
			expect(ui.composer.text()).toBe("@src/index.ts ");
		});
	});

	it("walks the scopes with Tab and Shift+Tab while nothing is typed, one undo step each", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			expect(ui.state()).toEqual({ text: "@", open: true });
			const steps: [() => void, string][] = [
				[ui.tab, "@"], // Files has no token: the `@` itself is pinned to it.
				[ui.tab, "@m:"],
				[ui.tab, "@chat:"], // A scope that lists nothing stays open.
				[ui.tab, "@"],
				[ui.shiftTab, "@chat:"],
				[ui.shiftTab, "@m:"],
			];
			for (const [step, text] of steps) {
				step();
				expect(ui.state()).toEqual({ text, open: true });
				if (text === "@chat:") expect(ui.popup().join("\n")).toContain("No matching mentions");
			}
			ui.composer.undo();
			expect(ui.composer.text()).toBe("@chat:");
			// From no scope, Shift+Tab enters the last.
			ui.retype("@");
			ui.shiftTab();
			expect(ui.state()).toEqual({ text: "@chat:", open: true });
		});
	});

	it("picks with Tab once a row is highlighted by hand, though nothing is typed", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			ui.press("down", "\x1b[B");
			ui.tab();
			expect(ui.state()).toEqual({ text: "@src/index.ts ", open: false });
		});
	});

	it("inserts the secret row's structured ephemeral reference, not its visible label or text fallback", () => {
		createRoot(() => {
			const secretAtom = { type: "secret", id: "pasted-opaque", n: 7, ephemeral: true } as const;
			const source = staticSource("secrets", "Secrets", [
				{ ...fakeItem("secrets", "@s:pasted-opaque", "Ephemeral #7", MATCH_TIER.Exact), secretAtom },
			]);
			const ui = mentionComposer([fileSource, source]);
			ui.type("@s:pasted");
			ui.tab();
			expect(ui.composer.richText()).toEqual([secretAtom, " "]);
			expect(ui.composer.chips()).toEqual([]);
		});
	});

	it("completes with Tab inside a scope once something is typed, stepping thinking effort first", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			ui.tab();
			ui.tab();
			ui.type("c");
			expect(ui.composer.text()).toBe("@m:c");
			// A default model mention shows no Thinking bar until Shift+Right opts into a level.
			const painted = ui.popup().join("\n");
			expect(painted).toContain("Claude Opus 4.6");
			expect(painted).not.toContain("Thinking:");
			ui.press("shift+right");
			ui.press("shift+right");
			expect(ui.popup().join("\n")).toContain("Thinking:");
			ui.tab();
			expect(ui.composer.richText()).toEqual([
				expect.objectContaining({ type: "model", selector: "anthropic/claude-opus-4-6:high" }),
				" ",
			]);
		});
	});

	it("completes a /model or /switch argument from the model palette with the bare selector", () => {
		createRoot(() => {
			const ui = mentionComposer(undefined, [
				{ name: "model", allowArgs: true, modelArgument: true },
				{ name: "switch", allowArgs: true, modelArgument: true },
			]);
			ui.type("/switch c");
			expect(ui.popup().join("\n")).toContain("Claude Opus 4.6");
			// Model-argument completions have no `@` scope controls.
			expect(ui.popup().join("\n")).not.toContain("Files");
			ui.press("shift+right");
			ui.press("shift+right");
			ui.tab();
			expect(ui.composer.text()).toBe("/switch anthropic/claude-opus-4-6:high ");
			ui.retype("/model ^c");
			ui.tab();
			expect(ui.composer.text()).toBe("/model anthropic/claude-opus-4-6 ");
		});
	});

	it("drops the scope on Backspace when nothing is typed after it, keeping the popup open", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			ui.tab();
			ui.tab();
			ui.type("c");
			const steps: [() => void, string, boolean][] = [
				[ui.backspace, "@m:", true],
				[ui.backspace, "@", true],
				// The files lock has no token to delete: one press clears it, the next deletes the `@`.
				[ui.tab, "@", true],
				[ui.backspace, "@", true],
				[ui.backspace, "", false],
			];
			for (const [step, text, open] of steps) {
				step();
				expect(ui.state()).toEqual({ text, open });
			}
		});
	});

	it("keeps a scope whose rows are still loading open without calling it empty", async () => {
		const hosts = Promise.withResolvers<MentionSourceResult>();
		const sshSource: MentionSource = {
			...staticSource("ssh", "SSH", [], { loading: true }),
			queryAsync: () => hosts.promise,
		};
		const ui = createRoot(() => mentionComposer([fileSource, sshSource]));
		ui.type("@");
		ui.tab();
		ui.tab();
		expect(ui.state()).toEqual({ text: "@ssh:", open: true });
		expect(ui.popup().join("\n")).not.toContain("No matching mentions");

		hosts.resolve(res("ssh", [fakeItem("ssh", "ssh://prod/", "prod", MATCH_TIER.Medium)]));
		// The rows reach the popup over promise hops alone: yield to those, no clock involved.
		for (let i = 0; i < 100 && !ui.popup().join("\n").includes("prod"); i++) await Promise.resolve();
		expect(ui.popup().join("\n")).toContain("prod");
	});

	it("follows a keystroke in the picker's query while its rows are still being looked up", () => {
		const slowFiles: MentionSource = {
			...fileSource,
			querySync: query => ({ ...fileSource.querySync(query), loading: true }),
			queryAsync: () => new Promise<MentionSourceResult>(() => {}),
		};
		createRoot(() => {
			const ui = mentionComposer([slowFiles]);
			ui.type("@");
			for (const typed of ["i", "in", "ind"]) {
				ui.type(typed.at(-1)!);
				expect(ui.composer.text()).toBe(`@${typed}`);
				expect(ui.popup().join("\n")).toContain("index.ts");
			}
		});
	});
});
