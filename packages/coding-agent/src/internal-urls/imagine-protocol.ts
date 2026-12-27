import { MAIN_AGENT_ID } from "../registry/agent-registry";
import type { InternalResource, InternalUrl, ProtocolHandler, SchemeSpec, WriteContext } from "./types";

/** The single explicit handoff from Imagine discussion to ordinary implementation. */
export class ImagineProtocolHandler implements ProtocolHandler {
	readonly scheme = "imagine";
	readonly spec: SchemeSpec = {
		backing: "device",
		selectors: "none",
		immutable: true,
		write: { via: "handler", payload: "verbatim", scope: "coordination", tier: () => "read" },
	};

	async resolve(url: InternalUrl): Promise<InternalResource> {
		throw new Error(`${url.href} is a write-only handoff; use write imagine://build to leave Imagine mode.`);
	}

	async write(url: InternalUrl, content: string, context?: WriteContext) {
		if (
			url.hostname.toLowerCase() !== "build" ||
			(url.pathname !== "" && url.pathname !== "/") ||
			url.search !== "" ||
			url.hash !== "" ||
			url.port !== ""
		) {
			throw new Error("The only supported Imagine handoff is imagine://build.");
		}
		const session = context?.session;
		if (!session || session.getAgentId?.() !== MAIN_AGENT_ID) {
			throw new Error("imagine://build is available only to the active Main session.");
		}
		const agentSession = session.getAgentSession?.() as
			| { imagineModeEnabled: boolean; setImagineMode(enabled: boolean): Promise<void> }
			| undefined;
		if (!agentSession?.imagineModeEnabled) {
			throw new Error("imagine://build is available only while Imagine mode is active.");
		}
		const intent = content.trim();
		if (!intent) throw new Error("imagine://build requires a concise implementation-intent handoff.");

		context.signal?.throwIfAborted();
		await agentSession.setImagineMode(false);
		return {
			content: [
				{
					type: "text" as const,
					text: `Imagine mode ended. Continue in ordinary mode with this implementation intent:\n\n${intent}`,
				},
			],
		};
	}
}
