import { afterEach, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const MODEL = getBundledModel("openai", "gpt-4o-mini")!;

function relay(body: string): CustomMessage {
	return {
		role: "custom",
		customType: "irc:relay",
		content: `[IRC \`worker-a\` → \`worker-b\`]\n\n${body}`,
		display: true,
		details: { id: body, from: "worker-a", to: "worker-b", body },
		attribution: "agent",
		timestamp: 1,
	};
}

it("does not review or count peer-only IRC relays", async () => {
	const advisorModel = createMockModel({ handler: { content: ["reviewed"] } });
	const {
		session,
		agent,
		mock: primaryModel,
	} = createTestSession({
		model: MODEL,
		mock: { handler: { content: ["primary response"] } },
		config: { advisorStreamFn: advisorModel.stream },
	});
	session.settings.setModelRole("advisor", "openai/gpt-4o-mini");
	expect(session.setAdvisorEnabled(true)).toBe(true);

	const body =
		"Relay payload: " +
		"the worker finished the delegated implementation and reports the exact files and remaining risks. ".repeat(3);
	// The relay itself does not schedule an advisor review.
	session.emitIrcRelayObservation(relay(body));
	await Promise.resolve();
	expect(advisorModel.calls).toHaveLength(0);

	await session.prompt("Main primary turn one");
	await session.waitForIdle();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
	expect(advisorModel.calls).toHaveLength(1);
	const firstPrompt = JSON.stringify(advisorModel.calls[0]?.context.messages);
	expect(firstPrompt).not.toContain(body);
	expect(firstPrompt?.split("Main primary turn one").length).toBe(2);

	// The observation is advisor-only: it is neither persisted in Main state nor
	// included in any primary model request.
	expect(agent.state.messages.some(message => message.role === "custom" && message.customType === "irc:relay")).toBe(
		false,
	);
	expect(JSON.stringify(primaryModel.calls)).not.toContain(body);

	// A later ordinary update still cannot import the peer-only relay.
	await session.prompt("Main primary turn two");
	await session.waitForIdle();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
	expect(advisorModel.calls).toHaveLength(2);
	const secondPrompt = JSON.stringify(advisorModel.calls[1]?.context.messages);
	expect(secondPrompt).not.toContain(body);
});

it("never carries peer-only relays across advisor rebuild, reset, or disable", async () => {
	const advisorModel = createMockModel({ handler: { content: ["reviewed"] } });
	const { session } = createTestSession({
		model: MODEL,
		mock: { handler: { content: ["primary response"] } },
		config: { advisorStreamFn: advisorModel.stream },
	});
	session.settings.setModelRole("advisor", "openai/gpt-4o-mini");
	expect(session.setAdvisorEnabled(true)).toBe(true);

	const rebuiltBody = "RELAY_CARRIED_THROUGH_REBUILD";
	session.emitIrcRelayObservation(relay(rebuiltBody));
	session.setAdvisorContextPrompt("Rebuilt advisor instructions.");
	await session.prompt("Turn after advisor rebuild");
	await session.waitForIdle();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
	expect(advisorModel.calls).toHaveLength(1);
	expect(JSON.stringify(advisorModel.calls[0]?.context.messages)).not.toContain(rebuiltBody);

	const resetBody = "RELAY_DROPPED_BY_SESSION_RESET";
	session.emitIrcRelayObservation(relay(resetBody));
	expect(await session.newSession()).toBe(true);
	await session.prompt("Turn after session reset");
	await session.waitForIdle();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
	expect(advisorModel.calls).toHaveLength(2);
	expect(JSON.stringify(advisorModel.calls[1]?.context.messages)).not.toContain(resetBody);

	const disabledBody = "RELAY_DROPPED_WHILE_ADVISOR_DISABLED";
	expect(session.setAdvisorEnabled(false)).toBe(false);
	session.emitIrcRelayObservation(relay(disabledBody));
	expect(session.setAdvisorEnabled(true)).toBe(true);
	await session.prompt("Turn after advisor re-enabled");
	await session.waitForIdle();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
	expect(advisorModel.calls).toHaveLength(3);
	expect(JSON.stringify(advisorModel.calls[2]?.context.messages)).not.toContain(disabledBody);
});
