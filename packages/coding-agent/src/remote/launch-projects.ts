import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { RemoteLaunchProject } from "./launch-protocol";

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
