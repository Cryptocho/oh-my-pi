import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { RemoteLaunchProject, RemoteLaunchProjectOptions, RemoteLaunchTrustedProject } from "./launch-protocol";

const MAX_LAUNCH_REGISTRATION_BYTES = 60 * 1024;
const MAX_LAUNCH_MODELS = 1024;
const MAX_LAUNCH_EFFORTS = 128;
const MAX_LAUNCH_OPTION_BYTES = 512;

export interface TrustedLaunchProject extends RemoteLaunchProject {
	directory: string;
	identity: { dev: number; ino: number };
}

/** Canonicalize and fingerprint only directories supplied by the local operator. */
export async function trustLaunchProjects(
	directories: readonly string[],
	cwd = process.cwd(),
): Promise<TrustedLaunchProject[]> {
	const candidates = directories.length > 0 ? directories : [cwd];
	const projects: TrustedLaunchProject[] = [];
	const seen = new Set<string>();

	for (const candidate of candidates) {
		if (!candidate.trim()) throw new Error("Project directories cannot be empty.");
		const resolved = path.resolve(cwd, candidate);
		const directory = await fs.realpath(resolved).catch(() => {
			throw new Error(`Project directory does not exist: ${candidate}`);
		});
		const stat = await fs.stat(directory).catch(() => {
			throw new Error(`Could not inspect project directory: ${candidate}`);
		});
		if (!stat.isDirectory()) throw new Error(`Project path is not a directory: ${candidate}`);
		if (seen.has(directory)) continue;
		seen.add(directory);

		const name = path.basename(directory) || path.parse(directory).root;
		projects.push({
			projectId: randomUUID(),
			label: name,
			directory,
			identity: { dev: stat.dev, ino: stat.ino },
		});
	}

	return disambiguateProjectLabels(projects);
}

/** Reject project path replacement, symlink swaps, and rename/recreate races. */
export async function isTrustedLaunchProjectCurrent(project: TrustedLaunchProject): Promise<boolean> {
	try {
		const [canonical, metadata] = await Promise.all([fs.realpath(project.directory), fs.stat(project.directory)]);
		return (
			canonical === project.directory &&
			metadata.isDirectory() &&
			metadata.dev === project.identity.dev &&
			metadata.ino === project.identity.ino
		);
	} catch {
		return false;
	}
}

/**
 * Keep complete fixed-project catalogs when they fit the relay frame. When
 * they do not, the project falls back to the computer's default model and
 * effort. Earlier project catalogs have priority; owner-selected directories
 * still resolve their full catalog.
 */
export function fitLaunchProjectCatalogs(projects: readonly RemoteLaunchTrustedProject[]): {
	projects: RemoteLaunchTrustedProject[];
	defaultOnlyProjectIds: string[];
	registrationBytes: number;
} {
	const fitted = projects.map(project => ({
		...project,
		models: [] as string[],
		effortsByModel: {} as Record<string, readonly string[]>,
	}));
	const registrationBytes = (): number =>
		Buffer.byteLength(
			JSON.stringify({
				v: 1,
				type: "launch_register",
				id: "00000000-0000-4000-8000-000000000000",
				directoryMode: "owner",
				projects: fitted.map(project => ({
					projectId: project.projectId,
					label: project.label,
					models: [...project.models],
					effortsByModel: Object.fromEntries(
						Object.entries(project.effortsByModel).map(([model, efforts]) => [model, [...efforts]]),
					),
				})),
			}),
			"utf8",
		);
	let size = registrationBytes();
	if (size > MAX_LAUNCH_REGISTRATION_BYTES) {
		throw new Error("The fixed project list is too large for the OMP Remote launcher.");
	}

	const defaultOnlyProjectIds: string[] = [];
	for (let index = 0; index < projects.length; index++) {
		const project = projects[index]!;
		if (!isCatalogValid(project)) {
			if (project.models.length > 0) defaultOnlyProjectIds.push(project.projectId);
			continue;
		}
		fitted[index] = {
			...project,
			models: [...project.models],
			effortsByModel: Object.fromEntries(
				Object.entries(project.effortsByModel).map(([model, efforts]) => [model, [...efforts]]),
			),
		};
		const candidateSize = registrationBytes();
		if (candidateSize <= MAX_LAUNCH_REGISTRATION_BYTES) {
			size = candidateSize;
		} else {
			fitted[index] = {
				...project,
				models: [],
				effortsByModel: {},
			};
			if (project.models.length > 0) defaultOnlyProjectIds.push(project.projectId);
		}
	}
	return { projects: fitted, defaultOnlyProjectIds, registrationBytes: size };
}

function isCatalogValid(project: RemoteLaunchProjectOptions): boolean {
	const models = new Set(project.models);
	return (
		project.models.length <= MAX_LAUNCH_MODELS &&
		project.models.every(isLaunchOption) &&
		models.size === project.models.length &&
		Object.keys(project.effortsByModel).length <= project.models.length &&
		Object.entries(project.effortsByModel).every(
			([model, efforts]) =>
				models.has(model) && efforts.length <= MAX_LAUNCH_EFFORTS && efforts.every(isLaunchOption),
		)
	);
}

function isLaunchOption(value: string): boolean {
	return value.length > 0 && Buffer.byteLength(value, "utf8") <= MAX_LAUNCH_OPTION_BYTES && !/\p{Cc}/u.test(value);
}

function disambiguateProjectLabels(projects: TrustedLaunchProject[]): TrustedLaunchProject[] {
	const counts = new Map<string, number>();
	for (const project of projects) counts.set(project.label, (counts.get(project.label) ?? 0) + 1);
	if ([...counts.values()].every(count => count === 1)) return projects;

	return projects.map(project => {
		if ((counts.get(project.label) ?? 0) === 1) return project;
		const parent = path.basename(path.dirname(project.directory));
		return { ...project, label: `${project.label} (${parent || project.directory})` };
	});
}
