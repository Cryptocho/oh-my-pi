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
	static description = "Authorize a local OMP Remote launcher for explicitly trusted project directories";
	static args = {
		directories: Args.string({
			description: "Project directories to trust for mobile-created sessions (default: current directory)",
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
		assertManagedAttachAvailable();
		const config = await readRemoteConfig(getAgentDir());
		if (!config?.enabled || !config.computer?.computerId || !config.computer.enabled) {
			throw new Error("Pair this computer and enable OMP Remote before running `omp privilege`.");
		}

		const projects: RemoteLaunchTrustedProject[] = [];
		for (const project of trusted) {
			projects.push({ ...project, ...(await resolveLaunchOptions(project)) });
		}
		if (!(await confirmLocalScope(projects, config.computer.label))) return;
		const authorization = authorizeLocalPrivilege();
		const runtime = new RemoteLaunchRuntime({
			agentDir: getAgentDir(),
			projects,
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
): Promise<boolean> {
	process.stdout.write(
		`OMP Remote launcher for ${computerLabel}\n` +
			`The paired mobile device can create new, empty OMP sessions in these trusted directories:\n` +
			projects.map(project => `  • ${project.directory} (${project.models.length} model selectors)\n`).join("") +
			`Model choices are the models currently available in each project's OMP config; effort choices are model-specific. ` +
			`The launcher does not accept arbitrary selectors, shell commands or argv.\n` +
			`Created OMP runs as your normal user, never as root. Other identities require one-time approval on the owner's phone.\n` +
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
