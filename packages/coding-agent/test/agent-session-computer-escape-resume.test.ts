import { expect, it } from "bun:test";
import { registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

it("resumes computer use on the user's prompt, steer and follow-up, never on agent-sent or synthetic ones", async () => {
	const { session, mock } = h.create({
		mock: {
			responses: ["stopped", "budget", "steered", "followed", "continued"].map(text => ({
				content: [text],
			})),
		},
	});
	let resumes = 0;
	h.defer(
		registerComputerController(session.getEvalKernelOwnerId(), {
			run: async () => ({ displays: [], returnValue: undefined, screenshots: [] }),
			capabilities: async () => undefined,
			reset: async () => {},
			close: async () => {},
			resumeAfterEscape: () => {
				resumes += 1;
			},
		}),
	);
	const atYield: number[] = [];
	const inject = [
		// A subagent's request-budget notice is a user-role steer the agent sends.
		() => session.sendUserMessage("request budget low", { deliverAs: "steer", attribution: "agent" }),
		() => session.steer("keep going"),
		() => session.followUp("then save"),
	];
	session.agent.setOnBeforeYield(async () => {
		atYield.push(resumes);
		await inject.shift()?.();
	});
	await session.prompt("click the button");
	await session.waitForIdle();
	expect(atYield).toEqual([1, 1, 2, 3]);

	await session.prompt("Continue.", { synthetic: true });
	await session.waitForIdle();
	expect(mock.calls.length).toBe(5);
	expect(resumes).toBe(3);
});
