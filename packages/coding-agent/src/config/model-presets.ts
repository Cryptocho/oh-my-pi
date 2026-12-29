/**
 * Model presets: named role assignments (`modelRoles`), a
 * `defaultThinkingLevel`, and an optional task-agent allowlist, saved and switched to by name.
 *
 * Presets persist to the global config (`modelPresets.<name>`); a project config
 * may also define presets, which are listed and applied but never copied into
 * the global file.
 *
 * A session is on a preset by name, recorded in its session file
 * (`SessionModelPreset`): the preset's roles, as it is defined now, override
 * `modelRoles` from config, so a preset edit reaches the session while a switch
 * in another session does not. A role or `defaultThinkingLevel` edit made while
 * on it (the model hub, `/settings`, `cfg://`) stays the session's own until
 * `/modelpreset save` writes it back. `modelPreset` in config names the preset
 * new sessions start on: the last one switched to, until `/modelpreset clear`.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { AUTO_THINKING, automaticThinkingLevel, parseConfiguredThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import { errorMessage, isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { cfgDefaultThinkingLevel } from "../session/settings";
import { pickDefaultAvailableModel, resolveModelRoleValue, scopeAllowList } from "./model-resolver";
import {
	cfgModelPreset,
	cfgModelPresets,
	cfgModelRoles,
	hasSessionModelPresetEdits,
	type ModelPreset,
	type SessionModelPreset,
} from "./model-settings";
import type { Settings, SettingProvenance } from "./settings";

/** Preset names: a letter, then letters, digits, `-` or `_` (the model hub's role-name rule). */
const PRESET_NAME_PATTERN = /^[a-zA-Z][\w-]*$/;

export function isValidModelPresetName(name: string): boolean {
	return PRESET_NAME_PATTERN.test(name);
}

type PresetLookup = { kind: "found"; preset: ModelPreset } | { kind: "missing" } | { kind: "invalid"; reason: string };

/** Validate one raw `modelPresets` entry; hand-edited config can hold anything. */
function parseModelPreset(raw: unknown): ModelPreset | string {
	if (!isRecord(raw)) return "it is not a mapping";
	const roles = raw.modelRoles;
	if (!isRecord(roles)) return "`modelRoles` is missing or not a mapping";
	const modelRoles: Record<string, string | null> = {};
	for (const role of Object.keys(roles)) {
		const value = roles[role];
		// `null` unsets the role for sessions on the preset, even where config assigns it.
		if (value !== null && (typeof value !== "string" || value.trim() === "")) {
			return `role \`${role}\` is not a model selector`;
		}
		modelRoles[role] = value;
	}
	let agents: string[] | undefined;
	if (raw.agents !== undefined) {
		if (!Array.isArray(raw.agents)) return "`agents` is not a list of agent names";
		const names = raw.agents.filter((agent): agent is string => typeof agent === "string");
		if (names.length !== raw.agents.length || names.some(agent => agent.trim() === "")) {
			return "`agents` is not a list of agent names";
		}
		agents = names.map(agent => agent.trim());
	}
	const level = raw.defaultThinkingLevel;
	if (level === undefined) return agents === undefined ? { modelRoles } : { modelRoles, agents };
	const thinking = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
	if (thinking === undefined || !isDefaultThinkingLevel(thinking)) {
		return "`defaultThinkingLevel` is not a thinking level";
	}
	return { modelRoles, ...(agents !== undefined ? { agents } : {}), defaultThinkingLevel: thinking };
}

function isDefaultThinkingLevel(
	level: ConfiguredThinkingLevel,
): level is NonNullable<ModelPreset["defaultThinkingLevel"]> {
	return level === AUTO_THINKING || THINKING_EFFORTS.some(effort => effort === level);
}

/** Look a preset up whole from the highest layer owning its name — same-name entries never merge. */
export function getModelPreset(settings: Settings, name: string): PresetLookup {
	const owned = settings.getOwnedModelPreset(name);
	if (!owned) return { kind: "missing" };
	const parsed = parseModelPreset(owned.entry);
	return typeof parsed === "string" ? { kind: "invalid", reason: parsed } : { kind: "found", preset: parsed };
}

/** The preset a new session starts on: `modelPreset` from config, while that preset still exists. */
export function defaultSessionModelPreset(settings: Settings): SessionModelPreset | undefined {
	const name = cfgModelPreset.get(settings);
	return name !== undefined && settings.getOwnedModelPreset(name) ? { preset: name } : undefined;
}

/**
 * The preset a starting session goes on: `requested` (`--preset`), else the one its session file
 * `recorded` (`null`: it left its preset with `/modelpreset clear`), else the configured default.
 */
export function startupSessionModelPreset(
	settings: Settings,
	recorded: SessionModelPreset | null | undefined,
	requested: string | undefined,
): SessionModelPreset | undefined {
	if (requested !== undefined) return { preset: requested };
	if (recorded === null) return undefined;
	return recorded ?? defaultSessionModelPreset(settings);
}

/**
 * The session's preset while it decides roles: one that still exists, or one the session holds
 * edits on. A session on a deleted preset with no edits is on config `modelRoles` alone.
 */
export function sessionModelPresetInEffect(settings: Settings): SessionModelPreset | undefined {
	const current = settings.sessionModelPreset;
	if (!current) return undefined;
	return hasSessionModelPresetEdits(current) || settings.getOwnedModelPreset(current.preset) ? current : undefined;
}

/** The active preset's task-agent allowlist, including any session-local edit. */
export function sessionModelPresetAgents(settings: Settings): readonly string[] | undefined {
	const current = settings.sessionModelPreset;
	if (!current) return undefined;
	if (current.agents !== undefined) return current.agents;
	const lookup = getModelPreset(settings, current.preset);
	if (lookup.kind === "found") return lookup.preset.agents;
	// An invalid active preset must not accidentally restore the unrestricted roster.
	return lookup.kind === "invalid" ? [] : undefined;
}

/**
 * The effective `defaultThinkingLevel` when the saved preset the session is on sets one: the
 * preset's, unless a `--config` overlay or runtime override above it sets another.
 */
export function sessionModelPresetThinkingLevel(settings: Settings): ConfiguredThinkingLevel | undefined {
	const current = settings.sessionModelPreset;
	if (!current) return undefined;
	if (current.defaultThinkingLevel === undefined) {
		const lookup = getModelPreset(settings, current.preset);
		if (lookup.kind !== "found" || lookup.preset.defaultThinkingLevel === undefined) return undefined;
	}
	return parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings));
}

/**
 * Whether two session model presets put a session on the same roles and thinking level; `null`
 * (recorded as left) and undefined (none) both mean no preset.
 */
export function sameSessionModelPreset(
	a: SessionModelPreset | null | undefined,
	b: SessionModelPreset | null | undefined,
): boolean {
	if (!a || !b) return !a && !b;
	if (a.preset !== b.preset || a.defaultThinkingLevel !== b.defaultThinkingLevel) return false;

	const aRoles = a.roles;
	const bRoles = b.roles;
	if ((aRoles === undefined) !== (bRoles === undefined)) return false;
	if (aRoles && bRoles) {
		const roles = Object.keys(aRoles);
		if (roles.length !== Object.keys(bRoles).length || !roles.every(role => aRoles[role] === bRoles[role]))
			return false;
	}
	const aAgents = a.agents;
	const bAgents = b.agents;
	return aAgents === undefined || bAgents === undefined
		? aAgents === bAgents
		: aAgents.length === bAgents.length && aAgents.every((agent, index) => agent === bAgents[index]);
}

/**
 * Apply a model hub role edit to a session on a preset: `role` becomes `value` for this session
 * alone (unset when undefined, even where the preset or config assigns it), replacing a launch-flag
 * override of the role, until `/modelpreset save` writes it back. False when no preset is in effect
 * ({@link sessionModelPresetInEffect}): the edit then goes to config.
 */
export function editSessionModelRole(
	settings: Settings,
	session: Pick<AgentSession, "setModelPreset">,
	role: string,
	value: string | undefined,
): boolean {
	const current = sessionModelPresetInEffect(settings);
	if (!current) return false;
	settings.clearModelRoleOverride(role);
	session.setModelPreset({ ...current, roles: { ...current.roles, [role]: value ?? null } });
	return true;
}

/** Saved preset names, sorted; names a `--config`/runtime `null` tombstone hides are left out. */
export function getModelPresetNames(settings: Settings): string[] {
	return Object.keys(cfgModelPresets.get(settings))
		.filter(name => settings.getOwnedModelPreset(name) !== undefined)
		.sort((a, b) => a.localeCompare(b));
}

/** The saved preset the session is on without role edits of its own; undefined when on none, edited, or gone. */
export function findActiveModelPreset(settings: Settings): string | undefined {
	const current = settings.sessionModelPreset;
	if (!current || hasSessionModelPresetEdits(current)) return undefined;
	return getModelPreset(settings, current.preset).kind === "found" ? current.preset : undefined;
}

/**
 * Save `name` in the global config, overwriting a preset of the same name. A session on a preset
 * saves that preset's roles under its own role edits (an unset role as `null`), its task-agent
 * allowlist, and its `defaultThinkingLevel`; a session on none saves its effective roles and level.
 * Only this entry is written, so presets defined by a project config are never copied globally.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveModelPreset(settings: Settings, name: string): ModelPreset {
	if (!isValidModelPresetName(name)) {
		throw new Error(`Invalid preset name "${name}": use a letter, then letters, digits, - or _`);
	}
	const preset = sessionModelPresetToSave(settings);
	cfgModelPresets.setEntry(settings, name, preset);
	return preset;
}

/**
 * `/modelpreset save`: {@link saveModelPreset}, then put the session on the saved preset. While a
 * layer above global config still defines `name`, the session keeps its roles, edits included,
 * rather than going onto that other preset.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveSessionModelPreset(
	settings: Settings,
	session: Pick<AgentSession, "setModelPreset">,
	name: string,
): { message: string; shadowed: boolean } {
	saveModelPreset(settings, name);
	const outcome = modelPresetSaveOutcome(settings, name);
	if (!outcome.shadowed) session.setModelPreset({ preset: name });
	return outcome;
}

function sessionModelPresetToSave(settings: Settings): ModelPreset {
	const current = sessionModelPresetInEffect(settings);
	if (!current) {
		const modelRoles: Record<string, string> = {};
		for (const [role, selector] of Object.entries(settings.getModelRoles())) {
			if (selector) modelRoles[role] = selector;
		}
		return { modelRoles, defaultThinkingLevel: cfgDefaultThinkingLevel.get(settings) };
	}

	const lookup = getModelPreset(settings, current.preset);
	const base = lookup.kind === "found" ? lookup.preset : undefined;
	const modelRoles = { ...base?.modelRoles, ...current.roles };
	const agents = current.agents ?? base?.agents;
	const defaultThinkingLevel = current.defaultThinkingLevel ?? base?.defaultThinkingLevel;
	return {
		modelRoles,
		...(agents !== undefined ? { agents } : {}),
		...(defaultThinkingLevel !== undefined ? { defaultThinkingLevel } : {}),
	};
}

export type ModelPresetDeleteResult = "deleted" | "missing" | "project";

/**
 * Delete `name` from the global config. A preset only a project (or `--config`)
 * file defines is reported as `project`: it has to be removed from that file.
 * The same applies when another layer defines the same name: the global entry is
 * removed but the preset keeps listing, so `project` is reported instead of a
 * false `deleted`. Deleting the preset new sessions start on clears `modelPreset`,
 * so a later preset of the same name is not picked up unasked.
 */
export function deleteModelPreset(settings: Settings, name: string): ModelPresetDeleteResult {
	const global = settings.getGlobalSettings().modelPresets;
	if (isRecord(global) && Object.hasOwn(global, name)) {
		cfgModelPresets.setEntry(settings, name, undefined);
		if (settings.getOwnedModelPreset(name)) return "project";
		if (settings.getGlobalSettings().modelPreset === name) cfgModelPreset.unset(settings);
		return "deleted";
	}
	return settings.getOwnedModelPreset(name) ? "project" : "missing";
}

/**
 * Layer above global config that still defines preset `name`, if any — so a
 * global save can warn that the just-saved entry is shadowed and won't apply.
 */
export function modelPresetShadowOwner(
	settings: Settings,
	name: string,
): "runtime" | "overlay" | "project" | undefined {
	const owned = settings.getOwnedModelPreset(name);
	return owned && owned.source !== "global" ? owned.source : undefined;
}

const SOURCE_LABELS: Record<SettingProvenance, string> = {
	env: "environment",
	runtime: "command line",
	overlay: "--config file",
	project: "project config",
	global: "global config",
	default: "default",
};

/** Distinguish a routine save from one that won't take effect because a higher layer still wins. */
export function modelPresetSaveOutcome(settings: Settings, name: string): { message: string; shadowed: boolean } {
	const owner = modelPresetShadowOwner(settings, name);
	if (owner === undefined) return { message: `Saved model preset "${name}"`, shadowed: false };
	return {
		message: `Saved model preset "${name}" to the global config, but the ${SOURCE_LABELS[owner]} still defines a preset of the same name, which takes precedence`,
		shadowed: true,
	};
}

/** Serialize default-role mutations with the model hub's assign/unassign paths. */
let modelRoleMutationTail: Promise<void> = Promise.resolve();
export async function acquireModelRoleMutation(): Promise<() => void> {
	const previous = modelRoleMutationTail;
	const { promise, resolve } = Promise.withResolvers<void>();
	modelRoleMutationTail = previous.then(() => promise);
	await previous;
	return resolve;
}

export type ModelPresetSwitchResult =
	| { kind: "switched"; model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string }
	/** Nothing changed: the preset's default model cannot be used right now. */
	| { kind: "unavailable"; reason: string }
	/** The session is on the preset (or on none), but the live model could not be switched. */
	| { kind: "failed"; reason: string };

/**
 * @internal
 * Check whether a named preset can take effect for this session without changing
 * its roles, model, effort, or persisted state.
 */
export function preflightModelPreset(
	settings: Settings,
	session: Pick<
		ModelPresetSession,
		"getAvailableModels" | "scopedModels" | "scopedModelsFromSettings" | "modelRegistry"
	>,
	name: string,
): ModelPresetSwitchResult {
	const lookup = getModelPreset(settings, name);
	if (lookup.kind !== "found") return lookup;
	const preview = settings.previewSessionModelPreset({ preset: name });
	const candidates = roleModelCandidates(session, preview);
	const live = resolvePresetDefault(session, candidates, settings, preview);
	if (typeof live === "string") return { kind: "unavailable", reason: live };
	return { kind: "switched", model: live.model, thinkingLevel: live.thinkingLevel };
}

export type ModelPresetSession = Pick<
	AgentSession,
	| "model"
	| "configuredThinkingLevel"
	| "sessionManager"
	| "setModelPreset"
	| "setModel"
	| "setThinkingLevel"
	| "getAvailableModels"
	| "scopedModels"
	| "scopedModelsFromSettings"
	| "refreshScopedModels"
	| "reconcileBuiltinTools"
	| "modelRegistry"
>;

/**
 * Models a role assignment may resolve to: an explicit session scope (`--models`), else the `enabledModels`
 * allowlist with role aliases read through `roleLookup`, else every available model. A scope derived from
 * `enabledModels` is skipped because a role change can outdate it.
 */
export function roleModelCandidates(
	session: Pick<ModelPresetSession, "getAvailableModels" | "scopedModels" | "scopedModelsFromSettings">,
	roleLookup?: ModelRoleLookup,
): Model[] {
	if (!session.scopedModelsFromSettings && session.scopedModels.length > 0) {
		return scopeAllowList(session.scopedModels);
	}
	return session.getAvailableModels(roleLookup);
}

/** First authed model for a preset with no `default`, mirroring startup's automatic pick. */
function pickAutomaticDefault(
	session: Pick<ModelPresetSession, "modelRegistry">,
	candidates: Model[],
): Model | undefined {
	return pickDefaultAvailableModel(
		candidates.filter(candidate => session.modelRegistry.hasConfiguredAuth(candidate)),
		provider => session.modelRegistry.hasConcreteAuth(provider),
	);
}

/**
 * Resolve the default model and thinking selector of `preview`, the settings as the switch leaves
 * them. Without an explicit `:level` on the selector, their `defaultThinkingLevel` applies: the
 * preset's own when it sets one.
 */
function resolvePresetDefault(
	session: Pick<ModelPresetSession, "modelRegistry">,
	candidates: Model[],
	settings: Settings,
	preview: Settings,
): { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined } | string {
	const options = { settings, roleLookup: preview };
	const fallbackLevel = parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(preview));
	const roleValue = preview.getModelRole("default");
	if (!roleValue) {
		const model = pickAutomaticDefault(session, candidates);
		return model
			? { model, thinkingLevel: automaticThinkingLevel(model, fallbackLevel) }
			: "no model with configured credentials is available";
	}
	const resolved = resolveModelRoleValue(roleValue, candidates, options);
	if (!resolved.model) return `default model \`${roleValue}\` is not available`;
	if (!session.modelRegistry.hasConfiguredAuth(resolved.model)) {
		return `no credentials for ${resolved.model.provider}/${resolved.model.id}`;
	}
	return {
		model: resolved.model,
		thinkingLevel: resolved.explicitThinkingLevel
			? resolved.thinkingLevel
			: automaticThinkingLevel(resolved.model, fallbackLevel),
	};
}

/**
 * Switch the session to preset `name`: record it as the session's preset (dropping
 * `--model`/`--smol` role overrides and the session's own edits), make it the preset
 * new sessions start on unless `updateDefault: false`, then switch the live model
 * and thinking level to its default.
 * Prompt preset links use `updateDefault: false` so their binding stays session-local.
 * @param options Internal controls for a session-only application.
 * With `name` undefined (`/modelpreset clear`), the session leaves its preset for config
 * `modelRoles` alone and new sessions start on none.
 *
 * The default is checked against the scope the switched roles yield before anything
 * changes. A live switch that still fails afterwards is reported as `failed`, never as
 * a completed switch.
 */
export async function applyModelPreset(
	settings: Settings,
	session: ModelPresetSession,
	name: string | undefined,
	options: { updateDefault?: boolean } = {},
): Promise<ModelPresetSwitchResult> {
	const release = await acquireModelRoleMutation();
	try {
		return await applyModelPresetLocked(settings, session, name, options);
	} finally {
		release();
	}
}

/** @internal Apply a prompt preset's model link without leaving a partial session switch on failure. */
export async function applyPromptPresetModelLink(
	settings: Settings,
	session: ModelPresetSession,
	name: string,
): Promise<ModelPresetSwitchResult> {
	const release = await acquireModelRoleMutation();
	try {
		return await applyModelPresetLocked(settings, session, name, {
			updateDefault: false,
			rollbackOnFailure: true,
		});
	} finally {
		release();
	}
}

async function applyModelPresetLocked(
	settings: Settings,
	session: ModelPresetSession,
	name: string | undefined,
	options: { updateDefault?: boolean; rollbackOnFailure?: boolean },
): Promise<ModelPresetSwitchResult> {
	const preflight =
		name === undefined ? preflightModelPresetClear(settings, session) : preflightModelPreset(settings, session, name);
	if (preflight.kind !== "switched") return preflight;
	const target = name === undefined ? undefined : { preset: name };
	if (options.rollbackOnFailure === true) {
		return applyModelPresetWithRollback(settings, session, target, preflight);
	}

	cfgModelRoles.clearOverride(settings);
	session.setModelPreset(target);
	if (options.updateDefault !== false) {
		if (name === undefined) cfgModelPreset.unset(settings);
		else cfgModelPreset.set(settings, name);
	}
	if (session.scopedModelsFromSettings) await session.refreshScopedModels();
	try {
		await session.setModel(preflight.model, "default", { persist: false });
	} catch (error) {
		try {
			await session.reconcileBuiltinTools();
		} catch (refreshError) {
			return {
				kind: "failed",
				reason: `${errorMessage(error)} (tool refresh failed: ${errorMessage(refreshError)})`,
			};
		}
		return { kind: "failed", reason: errorMessage(error) };
	}
	// setModel re-applies the model's default or keeps the current level; the preset decides instead.
	// `:inherit` means "no explicit level": leave what setModel applied rather than clearing the session level.
	if (preflight.thinkingLevel !== undefined && preflight.thinkingLevel !== ThinkingLevel.Inherit) {
		session.setThinkingLevel(preflight.thinkingLevel);
	}
	try {
		await session.reconcileBuiltinTools();
	} catch (error) {
		return { kind: "failed", reason: `tool refresh failed: ${errorMessage(error)}` };
	}
	return preflight;
}

async function applyModelPresetWithRollback(
	settings: Settings,
	session: ModelPresetSession,
	target: SessionModelPreset | undefined,
	preflight: Extract<ModelPresetSwitchResult, { kind: "switched" }>,
): Promise<ModelPresetSwitchResult> {
	const previousModel = session.model;
	const previousModelRole = session.sessionManager.getLastModelChangeRole() ?? "default";
	const previousThinkingLevel = session.configuredThinkingLevel();
	const previousSessionPreset = settings.sessionModelPreset;
	const previousRecordedPreset = session.sessionManager.getModelPreset();
	const previousRoleOverrides = settings.ownOverrideValue(cfgModelRoles);

	try {
		cfgModelRoles.clearOverride(settings);
		settings.setSessionModelPreset(target);
		if (session.scopedModelsFromSettings) await session.refreshScopedModels();
		await session.setModel(preflight.model, "default", { persist: false });
		if (preflight.thinkingLevel !== undefined && preflight.thinkingLevel !== ThinkingLevel.Inherit) {
			session.setThinkingLevel(preflight.thinkingLevel);
		}
		session.setModelPreset(target);
		await session.reconcileBuiltinTools();
		return preflight;
	} catch (error) {
		const rollbackErrors: string[] = [];
		const attemptRollback = async (action: () => void | Promise<void>): Promise<void> => {
			try {
				await action();
			} catch (rollbackError) {
				rollbackErrors.push(errorMessage(rollbackError));
			}
		};

		await attemptRollback(() => settings.setSessionModelPreset(previousSessionPreset));
		await attemptRollback(() => {
			cfgModelRoles.clearOverride(settings);
			if (isRecord(previousRoleOverrides)) {
				cfgModelRoles.override(settings, previousRoleOverrides as Record<string, string>);
			}
		});
		if (session.scopedModelsFromSettings) {
			await attemptRollback(() => session.refreshScopedModels());
		}
		if (previousModel && !routedModelsAreEqual(session.model, previousModel)) {
			await attemptRollback(async () => {
				await session.setModel(previousModel, previousModelRole, { persist: false });
			});
		}
		if (session.configuredThinkingLevel() !== previousThinkingLevel) {
			await attemptRollback(() => session.setThinkingLevel(previousThinkingLevel));
		}

		const recordedPreset = session.sessionManager.getModelPreset();
		if (!sameSessionModelPreset(recordedPreset, previousRecordedPreset)) {
			const restoreRecord =
				previousRecordedPreset !== undefined ? previousRecordedPreset : (previousSessionPreset ?? null);
			await attemptRollback(() => session.sessionManager.appendModelPreset(restoreRecord));
		}
		await attemptRollback(() => session.reconcileBuiltinTools());

		const reason = errorMessage(error);
		return {
			kind: "failed",
			reason: rollbackErrors.length > 0 ? `${reason} (rollback incomplete: ${rollbackErrors.join("; ")})` : reason,
		};
	}
}

function preflightModelPresetClear(settings: Settings, session: ModelPresetSession): ModelPresetSwitchResult {
	const preview = settings.previewSessionModelPreset(undefined);
	const candidates = roleModelCandidates(session, preview);
	const live = resolvePresetDefault(session, candidates, settings, preview);
	if (typeof live === "string") return { kind: "unavailable", reason: live };
	return { kind: "switched", model: live.model, thinkingLevel: live.thinkingLevel };
}

/**
 * Warning for a session holding edits to its preset that were never saved back, for hosts to
 * show when they resume, fork or rewind it; undefined when the session holds none.
 */
export function unsavedModelPresetWarning(settings: Settings): string | undefined {
	const current = settings.sessionModelPreset;
	if (!current || !hasSessionModelPresetEdits(current)) return undefined;
	// The name comes from a session file, which may hold any config key or be written elsewhere.
	const preset = sanitizeText(current.preset);
	return `Session is on unsaved edits to model preset "${preset}": /modelpreset save ${preset} keeps them, /modelpreset switch ${preset} drops them`;
}

/** Short summary of a switch outcome (`name` undefined: `/modelpreset clear`) for status lines and command output. */
export function formatModelPresetSwitch(name: string | undefined, result: ModelPresetSwitchResult): string {
	if (name === undefined) {
		switch (result.kind) {
			case "unavailable":
				return `Model preset not cleared: ${result.reason}`;
			case "failed":
				return `Session left its model preset, but the model was not switched: ${result.reason}`;
			case "switched": {
				const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
				return `Left model preset; on config roles (${result.model.provider}/${result.model.id}${thinking})`;
			}
			default:
				return `Model preset not cleared`;
		}
	}
	switch (result.kind) {
		case "missing":
			return `Preset not found: ${name}`;
		case "invalid":
			return `Preset "${name}" is malformed: ${result.reason}`;
		case "unavailable":
			return `Preset "${name}" not applied: ${result.reason}`;
		case "failed":
			return `Session is on preset "${name}", but the live switch did not finish: ${result.reason}`;
		case "switched": {
			const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
			return `Switched to preset "${name}" (${result.model.provider}/${result.model.id}${thinking})`;
		}
	}
}
