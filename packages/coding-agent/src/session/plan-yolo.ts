import type { Agent, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { Settings } from "../config/settings";
import type { LocalProtocolOptions } from "../internal-urls";
import { resolveApprovedPlan } from "../plan-mode/approved-plan";
import { autosaveApprovedPlan } from "../plan-mode/plan-autosave";
import { listPlanFiles, readPlanFile } from "../plan-mode/plan-files";
import { enterPlanTools, leavePlanTools, type PlanToolHost, type PlanToolSnapshot } from "../plan-mode/plan-tools";
import planYoloHandoffPrompt from "../prompts/system/plan-yolo-handoff.md" with { type: "text" };
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { shortenEmbeddedPaths, shortenPath, TRUNCATE_LENGTHS } from "../utils/render-utils";
import type { PlanProposalHandler } from "../tools/resolve";
import { ToolError } from "../tools/tool-errors";
import type { PlanYolo } from "./agent-session-types";
import type { SessionManager } from "./session-manager";

const PLAN_YOLO_HANDOFF_MESSAGE_TYPE = "plan-yolo-handoff";

/** The session capabilities used by plan-yolo. */
export interface PlanYoloCoordinatorHost extends PlanToolHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	model(): Model | undefined;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	getPlanReferencePath(): string;
	setModelTemporary(model: Model, thinkingLevel?: ConfiguredThinkingLevel): Promise<boolean>;
	setPlanProposalHandler(handler: PlanProposalHandler | null): void;
	localProtocolOptions(): LocalProtocolOptions;
}

export interface PlanYoloCoordinatorOptions {
	planYolo?: PlanYolo;
}

/** Runs plan-yolo's plan phase, autosaves approval, then moves to implementation. */
export class PlanYoloCoordinator {
	readonly #host: PlanYoloCoordinatorHost;
	#planYolo: PlanYolo | undefined;
	#previousNonMCPPresentation: PlanToolSnapshot | undefined;
	#armed = false;

	constructor(host: PlanYoloCoordinatorHost, options: PlanYoloCoordinatorOptions = {}) {
		this.#host = host;
		this.#planYolo = options.planYolo;
	}

	/** Whether the session is currently configured to run plan-yolo. */
	get planYoloConfigured(): boolean {
		return this.#planYolo !== undefined;
	}

	/** Lazily enables plan-yolo's plan phase before the first prompt is built. */
	async armIfNeeded(): Promise<void> {
		if (!this.#planYolo || this.#armed) return;
		this.#armed = true;
		// PlanYolo's injected write drafts the plan file; it is not a user grant.
		try {
			this.#previousNonMCPPresentation = await enterPlanTools(this.#host, {
				enabled: true,
				planFilePath: this.#host.getPlanReferencePath() || "local://PLAN.md",
				workflow: "parallel",
			});
		} catch (error) {
			this.#armed = false;
			throw error;
		}
		this.#host.setPlanProposalHandler(title => this.#finalizeProposal(title));
	}

	async #finalizeProposal(title: string): Promise<AgentToolResult<unknown>> {
		const planYolo = this.#planYolo;
		const state = this.#host.getPlanModeState();
		if (!planYolo || !state?.enabled) throw new ToolError("Plan mode is not active.");
		if (cfgOffline.get(this.#host.settings) && planYolo.target.provider !== this.#host.model()?.provider) {
			throw new ToolError("Offline mode restricts plan handoffs to the active provider.");
		}
		const {
			planFilePath,
			planContent,
			title: resolvedTitle,
		} = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url =>
				readPlanFile(url, {
					localProtocolOptions: this.#host.localProtocolOptions(),
					cwd: this.#host.sessionManager.getCwd(),
				}),
			listPlanFiles: () => listPlanFiles({ localProtocolOptions: this.#host.localProtocolOptions() }),
		});
		try {
			const autosavedPlan = await autosaveApprovedPlan({
				settings: this.#host.settings,
				cwd: this.#host.sessionManager.getCwd(),
				title: resolvedTitle,
				planContent,
			});
			if (autosavedPlan) {
				const displayPath = truncateToWidth(replaceTabs(shortenPath(autosavedPlan)), TRUNCATE_LENGTHS.CONTENT);
				this.#host.emitNotice("info", `Plan autosaved to ${displayPath}.`, "plan-yolo");
			}
		} catch (error) {
			logger.warn("Failed to autosave approved plan", { error });
			const detail = truncateToWidth(
				shortenEmbeddedPaths(
					replaceTabs(error instanceof Error ? error.message : String(error))
						.replace(/[\r\n]+/g, " ")
						.trim(),
				),
				TRUNCATE_LENGTHS.CONTENT,
			);
			this.#host.emitNotice(
				"warning",
				`Plan autosave failed: ${detail} Continuing with implementation.`,
				"plan-yolo",
			);
		}
		const previousPresentation = this.#previousNonMCPPresentation;
		if (previousPresentation) await leavePlanTools(this.#host, previousPresentation);
		else this.#host.setPlanModeState(undefined);
		this.#host.setPlanProposalHandler(null);
		this.#planYolo = undefined;
		this.#previousNonMCPPresentation = undefined;
		await this.#host.setModelTemporary(planYolo.target, planYolo.thinkingLevel);
		this.#host.emitNotice(
			"info",
			`Plan-yolo: plan approved, switched to ${planYolo.target.provider}/${planYolo.target.id} to implement "${resolvedTitle}".`,
			"plan-yolo",
		);
		this.#host.agent.steer({
			role: "custom",
			customType: PLAN_YOLO_HANDOFF_MESSAGE_TYPE,
			content: prompt.render(planYoloHandoffPrompt, { planFilePath, title: resolvedTitle }),
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		});
		return {
			content: [{ type: "text", text: `Plan approved. Implementing now with ${planYolo.target.id}.` }],
			details: { planFilePath, title: resolvedTitle, planExists: true },
		};
	}
}
