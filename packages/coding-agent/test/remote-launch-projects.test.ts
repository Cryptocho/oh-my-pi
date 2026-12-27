import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	fitLaunchProjectCatalogs,
	isTrustedLaunchProjectCurrent,
	trustLaunchProjects,
} from "../src/remote/launch-projects";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-launch-project-"));
	roots.push(root);
	return root;
}

describe("trusted launch projects", () => {
	test("defaults to the canonical current directory and removes duplicate paths", async () => {
		const root = await makeRoot();
		const directory = path.join(root, "project");
		await fs.mkdir(directory);
		const defaultProjects = await trustLaunchProjects([], directory);
		const projects = await trustLaunchProjects([directory, path.join(directory, ".")], root);

		expect(defaultProjects[0]).toMatchObject({ directory, label: "project" });
		expect(projects).toHaveLength(1);
		expect(projects[0]).toMatchObject({ directory, label: "project" });
		expect(await isTrustedLaunchProjectCurrent(projects[0]!)).toBe(true);
	});

	test("rejects a renamed directory replaced by a symlink to an untrusted directory", async () => {
		const root = await makeRoot();
		const directory = path.join(root, "trusted");
		await fs.mkdir(directory);
		const [project] = await trustLaunchProjects([directory], root);
		await fs.rename(directory, `${directory}.old`);
		await fs.symlink("/etc", directory);

		expect(await isTrustedLaunchProjectCurrent(project!)).toBe(false);
	});

	test("rejects file paths", async () => {
		const root = await makeRoot();
		const file = path.join(root, "not-a-directory");
		await fs.writeFile(file, "fixture");

		await expect(trustLaunchProjects([file], root)).rejects.toThrow("not a directory");
	});

	test("keeps complete large catalogs within the relay budget, defaulting later projects atomically", async () => {
		const root = await makeRoot();
		const firstDirectory = path.join(root, "first");
		const secondDirectory = path.join(root, "second");
		await fs.mkdir(firstDirectory);
		await fs.mkdir(secondDirectory);
		const [first, second] = await trustLaunchProjects([firstDirectory, secondDirectory], root);
		const efforts = ["off", "auto", "low", "medium", "high", "xhigh"];
		const catalogs = [first!, second!].map((project, index) => {
			const prefix = index === 0 ? "openai/gpt-5-codex-variant-" : "anthropic/claude-sonnet-4-variant-";
			const models = Array.from(
				{ length: 517 },
				(_, modelIndex) => `${prefix}${modelIndex.toString().padStart(3, "0")}`,
			);
			return {
				...project,
				models,
				effortsByModel: Object.fromEntries(models.map(model => [model, efforts])),
			};
		});
		const fullFrameBytes = Buffer.byteLength(
			JSON.stringify({
				v: 1,
				type: "launch_register",
				id: "00000000-0000-4000-8000-000000000000",
				directoryMode: "owner",
				projects: catalogs.map(({ projectId, label, models, effortsByModel }) => ({
					projectId,
					label,
					models,
					effortsByModel,
				})),
			}),
			"utf8",
		);
		expect(fullFrameBytes).toBeGreaterThan(60 * 1024);

		const fitted = fitLaunchProjectCatalogs(catalogs);
		expect(fitted.projects[0]?.models).toHaveLength(517);
		expect(fitted.projects[1]?.models).toEqual([]);
		expect(fitted.projects[1]?.effortsByModel).toEqual({});
		expect(fitted.defaultOnlyProjectIds).toEqual([second!.projectId]);
		expect(fitted.registrationBytes).toBeLessThanOrEqual(60 * 1024);
	});
});
