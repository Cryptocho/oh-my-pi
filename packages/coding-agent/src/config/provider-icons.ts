/**
 * Provider marks set in models.yml (`providerIcons.<id>`): an icon name the
 * terminal draws (`cpu`, `provider:openai`), or a picture, normalized to a
 * square PNG and sent as a blob.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { providerLogo } from "@oh-my-pi/pi-catalog/compat/auth";
import { signal } from "@oh-my-pi/pi-tui/reactive";
import { registerBlob } from "@oh-my-pi/pi-tui/images/blobs";
import { expandTilde, logger } from "@oh-my-pi/pi-utils";
import { icoLargestImage } from "../utils/ico";
import { squareImagePng } from "../utils/image-resize";

/** Edge (px) of the square picture a configured image becomes. */
const PROVIDER_ICON_SIDE = 64;

/** File extensions an icon value names a picture by. */
const IMAGE_EXTENSIONS: Readonly<Record<string, true>> = {
	".png": true,
	".jpg": true,
	".jpeg": true,
	".gif": true,
	".webp": true,
	".bmp": true,
	".ico": true,
	".tif": true,
	".tiff": true,
	".avif": true,
	".heic": true,
};

/**
 * Logo provider id: the provider its auth rules borrow a logo from, else the
 * provider itself (`kimi-code-global` → `kimi-code`, `llama.cpp` → `llama-cpp`).
 */
function logoId(provider: string): string {
	return (providerLogo(provider) ?? provider).replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
}

/** The icon name for `provider`'s logo (`provider:<id>`). */
export function logoIcon(provider: string): string {
	return `provider:${logoId(provider)}`;
}

/** The parts of a picker mark a configured icon supplies. */
export interface ProviderIconMark {
	icon?: string;
	blob?: string;
}

const NONE: ReadonlyMap<string, string> = new Map();
/** Configured values by models.yml (absolute path), then provider id; picture paths absolute. */
const configuredByFile = new Map<string, ReadonlyMap<string, string>>();
/**
 * The models.yml whose icons the marks show: the interactive session's. Other
 * registries in the process (an SDK caller's, a test's) publish under their own
 * file and leave the shown icons alone.
 */
let shownFile: string | undefined;
/** The icons the marks show now. */
const configured = (): ReadonlyMap<string, string> =>
	(shownFile === undefined ? undefined : configuredByFile.get(shownFile)) ?? NONE;
/** Pictures by absolute path: a blob id, `null` while loading or once unreadable. */
const pictures = new Map<string, string | null>();
/** Bumped whenever a mark {@link configuredProviderIcon} returns may have changed (config or a picture load). */
const revision = signal(0);
const bump = (): void => revision.update(value => value + 1);

/**
 * Changes whenever any provider's configured mark may have (reactive): a
 * cache of rows holding marks keys on it.
 */
export function providerIconsRevision(): number {
	return revision();
}

/** Whether `value` names a picture file (by its extension). */
function isImagePath(value: string): boolean {
	return IMAGE_EXTENSIONS[path.extname(value).toLowerCase()] === true;
}

/** `value` as an absolute path: `~` expands to the home directory, a relative path resolves against `base`. */
function resolveUserPath(value: string, base: string): string {
	return path.resolve(base, expandTilde(value));
}

/** Show the icons of the models.yml at `configPath` (the interactive session's registry file). */
export function showProviderIconsFrom(configPath: string): void {
	const file = path.resolve(configPath);
	if (shownFile === file) return;
	shownFile = file;
	bump();
}

/** Publish the icons of the models.yml at `configPath`; relative picture paths resolve against its directory. */
export function setConfiguredProviderIcons(configPath: string, icons: Readonly<Record<string, string>>): void {
	const file = path.resolve(configPath);
	const next = new Map<string, string>();
	for (const [provider, icon] of Object.entries(icons)) {
		const value = icon.trim();
		if (value) next.set(provider, isImagePath(value) ? resolveUserPath(value, path.dirname(file)) : value);
	}
	const current = configuredByFile.get(file) ?? NONE;
	if (current.size === next.size && [...next].every(([provider, value]) => current.get(provider) === value)) return;
	if (next.size === 0) configuredByFile.delete(file);
	else configuredByFile.set(file, next);
	if (file === shownFile) bump();
}

/**
 * The configured mark of `provider` (reactive): its icon name, or its picture's
 * blob once loaded. `undefined` for none, or while the picture loads or when it
 * is unreadable (the default mark shows then).
 */
export function configuredProviderIcon(provider: string): ProviderIconMark | undefined {
	revision();
	const value = configured().get(provider);
	if (value === undefined) return undefined;
	if (!isImagePath(value)) return { icon: value };
	const blob = pictures.get(value);
	if (blob === undefined) void loadPicture(value);
	return blob ? { blob } : undefined;
}

async function loadPicture(file: string): Promise<void> {
	pictures.set(file, null);
	try {
		pictures.set(file, registerBlob(await providerIconPng(await fs.readFile(file)), "image/png"));
	} catch (error) {
		logger.warn("Provider icon picture unreadable", { file, error: String(error) });
	}
	bump();
}

/** Picture `bytes` (anything `Bun.Image` decodes, or an `.ico`) as the square PNG a picker mark draws. */
export async function providerIconPng(bytes: Uint8Array): Promise<Uint8Array> {
	return squareImagePng(icoLargestImage(bytes) ?? bytes, PROVIDER_ICON_SIDE);
}
