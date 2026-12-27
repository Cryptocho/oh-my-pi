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
import { trustLaunchProjects, type TrustedLaunchProject } from "../remote/launch-projects";
import type { RemoteLaunchTrustedProject } from "../remote/launch-protocol";
import { authorizeLocalPrivilege, privilegePreconditionError } from "../remote/privilege-authorization";
import { readRemoteConfig } from "../remote/store";

export default class Privilege extends Command {
	static description = "Authorize an owner-phone OMP Remote launcher; explicit directories restrict session creation";
	static args = {
		directories: Args.string({
			description:
				"Restrict mobile-created sessions to these project directories (default: owner can choose any directory)",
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
		const directoryMode = (args.directories?.length ?? 0) === 0 ? "owner" : "restricted";
		assertManagedAttachAvailable();
		const config = await readRemoteConfig(getAgentDir());
		if (!config?.enabled || !config.computer?.computerId || !config.computer.enabled) {
			throw new Error("Pair this computer and enable OMP Remote before running `omp privilege`.");
		}

		const projects: RemoteLaunchTrustedProject[] = [];
		for (const project of trusted) {
			projects.push({ ...project, ...(await resolveLaunchOptions(project)) });
		}
		if (!(await confirmLocalScope(projects, config.computer.label, directoryMode))) return;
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
			initialDirectory: process.cwd(),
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
	directoryMode: "owner" | "restricted",
): Promise<boolean> {
	process.stdout.write(
		`OMP Remote launcher for ${computerLabel}\n` +
			(directoryMode === "owner"
				? `The paired owner phone can browse, create folders and start new, empty OMP sessions in any directory accessible to this normal user (starting at ${projects[0]?.directory}).\n` +
					`Other identities may request one-time owner approval only for this launcher's original current-directory project.\n`
				: `The paired mobile device can create new, empty OMP sessions in these trusted directories:\n` +
					projects
						.map(project => `  • ${project.directory} (${project.models.length} model selectors)\n`)
						.join("")) +
			`Model choices are the models currently available in each project's OMP config; effort choices are model-specific. ` +
			`The launcher does not accept arbitrary selectors, shell commands or argv.\n` +
			(directoryMode === "restricted"
				? `Created OMP runs as your normal user, never as root. Other identities require one-time approval on the owner's phone.\n`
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
