import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isTrustedLaunchProjectCurrent, trustLaunchProjects } from "../src/remote/launch-projects";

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
});
