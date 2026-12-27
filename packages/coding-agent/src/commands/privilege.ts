import { getAgentDir } from "@oh-my-pi/pi-utils";
import { Args, Command } from "@oh-my-pi/pi-utils/cli";
import * as readline from "node:readline/promises";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { setCommandConfigValuesEnabled } from "../config/resolve-config-value";
import { discoverSessionAuthStorage } from "../session/auth-broker-config";
import { assertManagedAttachAvailable, createManagedInstance, getManagedLaunchOptions } from "../remote/attach-manager";
import { RemoteLaunchRuntime } from "../remote/launch-runtime";
import { fitLaunchProjectCatalogs, trustLaunchProjects, type TrustedLaunchProject } from "../remote/launch-projects";
import type { RemoteLaunchTrustedProject } from "../remote/launch-protocol";
import { authorizeLocalPrivilege, privilegePreconditionError } from "../remote/privilege-authorization";
import { readRemoteConfig } from "../remote/store";

export default class Privilege extends Command {
	static description = "Authorize an owner-phone OMP Remote launcher; explicit directories add starting shortcuts";
	static args = {
		directories: Args.string({
			description: "Add owner-phone starting shortcuts (default: current directory)",
			multiple: true,
		}),
	};

	static examples = ["omp privilege", "omp privilege ~/src/project ~/src/another-project"];

	async run(): Promise<void> {
		const { args } = await this.parse(Privilege);
		const precondition = privilegePreconditionError({
			platform: process.platform,
			uid: process.getuid?.(),
			stdinIsTTY: process.stdin.isTTY === true,
			stdoutIsTTY: process.stdout.isTTY === true,
			stderrIsTTY: process.stderr.isTTY === true,
			environment: process.env,
		});
		if (precondition) throw new Error(precondition);

		const trusted = await trustLaunchProjects(args.directories ?? []);
		const hasStartingDirectories = (args.directories?.length ?? 0) > 0;
		const directoryMode = "owner";
		assertManagedAttachAvailable();
		const config = await readRemoteConfig(getAgentDir());
		if (!config?.enabled || !config.computer?.computerId || !config.computer.enabled) {
			throw new Error("Pair this computer and enable OMP Remote before running `omp privilege`.");
		}

		const allProjects: RemoteLaunchTrustedProject[] = [];
		for (const project of trusted) {
			allProjects.push({ ...project, ...(await resolveLaunchOptions(project)) });
		}
		const catalogFit = fitLaunchProjectCatalogs(allProjects);
		const projects = catalogFit.projects;
		if (
			!(await confirmLocalScope(
				projects,
				config.computer.label,
				hasStartingDirectories ? "shortcuts" : "current",
				catalogFit.defaultOnlyProjectIds,
			))
		)
			return;
		const authorization = authorizeLocalPrivilege();
		let optionsQueue = Promise.resolve();
		const resolveDirectoryOptions = (project: TrustedLaunchProject) => {
			const result = optionsQueue.then(() => resolveLaunchOptions(project));
			optionsQueue = result.then(
				() => {},
				() => {},
			);
			return result;
		};
		const runtime = new RemoteLaunchRuntime({
			agentDir: getAgentDir(),
			projects,
			directoryMode,
			startingDirectories: hasStartingDirectories ? allProjects : [],
			initialDirectory: hasStartingDirectories ? projects[0]!.directory : process.cwd(),
			resolveDirectoryOptions,
			authorization,
			createManagedInstance,
			onStatus: message => process.stderr.write(`${message}\n`),
		});

		const stop = (): void => runtime.stop("`omp privilege` was manually stopped.");
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		process.once("SIGHUP", stop);
		process.stderr.write("Connecting to OMP Remote and registering the sessionless launcher…\n");
		try {
			await runtime.start();
		} finally {
			process.removeListener("SIGINT", stop);
			process.removeListener("SIGTERM", stop);
			process.removeListener("SIGHUP", stop);
		}
	}
}

async function confirmLocalScope(
	projects: readonly RemoteLaunchTrustedProject[],
	computerLabel: string,
	startDirectoryScope: "current" | "shortcuts",
	defaultOnlyProjectIds: readonly string[],
): Promise<boolean> {
	const defaultOnly = new Set(defaultOnlyProjectIds);
	process.stdout.write(
		`OMP Remote launcher for ${computerLabel}\n` +
			(startDirectoryScope === "current"
				? `The paired owner phone can browse, create folders and start new, empty OMP sessions in any directory accessible to this normal user (starting at ${projects[0]?.directory}).\n` +
					`Other identities may request one-time owner approval only for this launcher's original current-directory project.\n`
				: `The paired owner phone can browse, create folders and start new, empty OMP sessions in any directory accessible to this normal user. These explicit paths are starting shortcuts:\n` +
					projects
						.map(
							project =>
								`  • ${project.directory} (${project.models.length > 0 && !defaultOnly.has(project.projectId) ? `${project.models.length} model selectors` : "computer default model and effort"})\n`,
						)
						.join("")) +
			`Owner-selected directories load their current project-specific model and effort options. ` +
			`Fixed guest projects use the shown choices; the launcher never accepts arbitrary selectors, shell commands or argv.\n` +
			(defaultOnlyProjectIds.length > 0
				? `Some fixed guest projects use the computer default model and effort to fit the relay registration limits; owner-selected directories still load the full project options.\n`
				: "") +
			(startDirectoryScope === "shortcuts"
				? `Other identities can request one-time owner approval only for the listed fixed projects. OMP runs as your normal user, never as root.\n`
				: `Directory browsing and arbitrary path selection are owner-phone only; the fixed current-directory project remains available for one-time owner approval. OMP runs as your normal user, never as root.\n`) +
			`Ctrl+C stops the launcher; sessions that already started remain running. It stays available until stopped, disabled/revoked or this process exits.\n`,
	);
	const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = (await prompt.question("Continue to local polkit authorization? [y/N] ")).trim().toLowerCase();
		return answer === "y" || answer === "yes";
	} finally {
		prompt.close();
	}
}

async function resolveLaunchOptions(project: TrustedLaunchProject): Promise<{
	models: readonly string[];
	effortsByModel: Readonly<Record<string, readonly string[]>>;
}> {
	const modelRows: Model[] = [];
	setCommandConfigValuesEnabled(false);
	try {
		const settings = await Settings.init({ cwd: project.directory });
		const authStorage = await discoverSessionAuthStorage(undefined, {
			settings,
			cwd: project.directory,
		});
		try {
			modelRows.push(...new ModelRegistry(authStorage, undefined, { settings }).getAvailable("chat"));
		} finally {
			authStorage.close();
		}
	} finally {
		setCommandConfigValuesEnabled(true);
	}

	const launchOptions = getManagedLaunchOptions(modelRows);
	return {
		models: [...new Set(launchOptions.models)],
		effortsByModel: launchOptions.effortsByModel,
	};
}
