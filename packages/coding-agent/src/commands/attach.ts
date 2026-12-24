import { Args, Command } from "@oh-my-pi/pi-utils/cli";
import { flattenLine, sanitizeText } from "@oh-my-pi/pi-utils";
import * as path from "node:path";
import { selectSession } from "../cli/session-picker";
import { attachManagedInstance, listManagedInstances, runManagedInstanceChild } from "../remote/attach-manager";
import type { SessionSelectorEntry } from "../modes/view-model/overlays/session-selector";

export default class Attach extends Command {
	static description = "Attach to a live managed OMP instance";
	static args = {
		instance: Args.string({
			description: "Instance ID (or unique prefix); omit to choose from live instances",
		}),
	};

	static examples = ["omp attach", "omp attach 6be1c3f2"];

	async run(): Promise<void> {
		const childIndex = this.argv.indexOf("--__managed-child");
		if (childIndex !== -1) {
			if (childIndex !== 0 || this.argv.length !== 2) throw new Error("Invalid internal managed-child invocation.");
			await runManagedInstanceChild(this.argv[1]!);
			return;
		}

		const { args } = await this.parse(Attach);
		if (this.argv.length > 1) throw new Error("Usage: omp attach [instance ID]");
		if (args.instance) {
			await attachManagedInstance(args.instance);
			return;
		}

		const instances = await listManagedInstances();
		if (instances.length === 0) {
			process.stdout.write("No live managed OMP instances.\n");
			return;
		}
		if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
			throw new Error("Use `omp attach <id>` when no interactive terminal is available.");
		}

		const rows: SessionSelectorEntry[] = instances.map(instance => {
			const projectDir = flattenLine(sanitizeText(instance.projectDir));
			const projectName = flattenLine(sanitizeText(path.basename(projectDir) || projectDir));
			const title = flattenLine(sanitizeText(instance.title || "Managed OMP session"));
			const model = instance.model ? flattenLine(sanitizeText(instance.model)) : undefined;
			const effort = instance.effort ? flattenLine(sanitizeText(instance.effort)) : undefined;
			const detail = [
				`Project ${projectName}`,
				projectDir,
				instance.status,
				model,
				effort,
				`ID ${instance.instanceId.slice(0, 8)}`,
			]
				.filter(Boolean)
				.join(" · ");
			return {
				path: `managed:${instance.instanceId}`,
				id: instance.instanceId,
				cwd: projectDir,
				title,
				modified: new Date(instance.createdAt),
				size: 0,
				firstMessage: "Managed OMP session",
				allMessagesText: detail,
				status: instance.status,
				model,
				effort,
				pickerDetail: detail,
			};
		});
		const selected = await selectSession(rows, {
			title: "Attach to managed OMP instance",
			historySearch: false,
			allowDelete: false,
		});
		if (selected) await attachManagedInstance(selected.id);
	}
}
