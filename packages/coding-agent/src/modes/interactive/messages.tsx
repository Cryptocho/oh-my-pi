/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Transcript faces of the session's non-assistant messages: prompts, summaries,
 * file mentions, and custom messages OMP persists
 * (background job events, IRC traffic, advisor notes, skill prompts, handoffs).
 * Assistant replies and `!`/`$` runs have their own components.
 */
import type { GlowingKeyword } from "../../ui/composer/magic-keywords";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type Accessor, type JSXNode, type Signal, signal } from "@oh-my-pi/pi-tui";
import type { AdvisorMessageDetails } from "../../advisor";
import { legacyTextToRichText, richTextToPlainCopy } from "../../atoms";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "../../session/launch-completion";
import {
	BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
	BTW_INJECT_MESSAGE_TYPE,
	type SkillPromptDetails,
	TAN_RESULT_MESSAGE_TYPE,
	type TanResultDetails,
} from "../../session/messages";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE, isIdleCompactionMarkerInfo } from "../../session/compaction/labels";
import {
	ASYNC_NOTIFY_MESSAGE_TYPE,
	type AsyncNotifyDetails,
	type CustomMessage,
} from "../../session/transcript/messages";
import { imageContent, textContent } from "../../session/transcript/transcript-entry";
import { BtwToMain, shownInAsideCard } from "../../ui/transcript/btw-aside";
import { AdvisorMessage } from "../../ui/transcript/messages/advisor-message";
import {
	AsyncNotify,
	AsyncResult,
	IrcMessageBlock,
	isIrcMessageType,
	LaunchCompletion,
	type LaunchCompletionDetails,
	ParentIrcMessage,
	type AsyncResultDetails,
} from "../../ui/transcript/messages/async-cards";
import { FileMentions } from "../../ui/transcript/messages/file-mention";
import { CustomMessageBlock } from "../../ui/transcript/messages/frame";
import { IdleCompactionMarker } from "../../ui/transcript/messages/markers";
import { TangentDispatch, TangentResult } from "../../ui/transcript/messages/notices";
import { SkillMessage } from "../../ui/transcript/messages/skill-message";
import {
	BranchSummaryBlock,
	CompactionSummaryBlock,
	HandoffSummaryBlock,
} from "../../ui/transcript/messages/summaries";
import { type SentPrompt, UserMessage } from "../../ui/transcript/messages/user-message";
import { FleetReceipt, FleetSent } from "../../ui/fleet/thread";
import type { TangentView } from "../../ui/fleet/tangent";
import {
	FLEET_RECEIPT_MESSAGE_TYPE,
	FLEET_SENT_MESSAGE_TYPE,
	type Receipt,
	type FleetSentDetails,
	type FleetView,
} from "../../ui/fleet/types";

export type CustomMessageEntry = Extract<AgentMessage, { role: "custom" | "hookMessage" }>;

/** What the faces read from the transcript and the session. */
export interface MessageFaceEnv {
	/** The transcript-wide expansion (`ctrl+o`). */
	readonly expanded: Accessor<boolean>;
	/** Tool activity shown (`display.toolActivity` other than `hidden`). */
	readonly activityVisible: Accessor<boolean>;
	/** Most note rows a collapsed advisor card shows (`display.advisorCollapsedLines`; 0: no cap). */
	readonly advisorCollapsedLines: Accessor<number>;
	/** Files of a prompt's attached images (chips and thumbnails open them). */
	imageLinks(message: AgentMessage, images: readonly ImageContent[]): (string | undefined)[] | undefined;
	/** File of a prompt's attached recording, from its stored source (the session's `local://` copy). */
	audioFile(sourcePath: string): string | undefined;
	/** Whether a prompt's attached images show as pictures (`terminal.showImages`); shown when absent. */
	readonly showImages?: Accessor<boolean>;
	/** SKILL.md of a skill chip. */
	skillPath(name: string): string | undefined;
	/** Whether a host handles transcript actions (the prompt's copy/edit controls). */
	readonly actions: Accessor<boolean>;
	/** The terminal's clock (`hour12`) prompt times follow; the locale default when undefined. */
	readonly hour12: Accessor<boolean | undefined>;
	/** Mark prompts as shell prompt zones (OSC 133). */
	readonly promptZones: Accessor<boolean>;
	/** The enabled magic keywords a sent prompt glows. */
	readonly magicKeywords: Accessor<readonly GlowingKeyword[]>;
	/** A prompt's transcript action (`copy-message`, `edit-turn`, `rewind-turn`, …). */
	onUserAction(act: string, prompt: SentPrompt): void;
	/** The session's fleet: a prompt's agent chips show their state and open their thread. */
	readonly fleet?: FleetView;
	/** The session's tangents: a tangent's card rings while the composer talks to it, and acts on it. */
	readonly tangents?: TangentView;
}

/** A message's face and how the transcript mounts it. */
export interface MessageFace {
	/** Presented cards share their fold with the compact row that opens the card. */
	readonly face: (fold?: { expanded: Accessor<boolean>; onToggle: (expanded: boolean) => void }) => JSXNode;
	/** Give the card its own fold state, separate from transcript-wide expansion. */
	readonly foldable?: boolean;
	/** Packs against compact neighbours. */
	readonly compact?: Accessor<boolean>;
	/** Verify the mount-time inputs not carried by the message itself. */
	readonly matches?: (options?: MessageFaceOptions) => boolean;
	/** A prompt bubble's reaction: the next reply's opening emoji lands here. */
	readonly reaction?: Signal<string | undefined>;
}

/** `explicit` options for a prompt (live submissions know the chip links already). */
export interface MessageFaceOptions {
	readonly imageLinks?: readonly (string | undefined)[];
}

/** The face of `message`, or undefined when it draws nothing (tool results, hidden custom messages). */
export function messageFace(
	message: AgentMessage,
	env: MessageFaceEnv,
	options?: MessageFaceOptions,
): MessageFace | undefined {
	switch (message.role) {
		case "custom":
		case "hookMessage":
			return message.display ? customFace(message, env, options) : undefined;
		case "compactionSummary":
			return {
				face: () => <CompactionSummaryBlock message={message} expanded={env.expanded} />,
			};
		case "branchSummary":
			return {
				face: () => <BranchSummaryBlock summary={message.summary} expanded={env.expanded} />,
			};
		case "fileMention":
			return message.files.length > 0
				? { face: () => <FileMentions files={message.files} indent={0} /> }
				: undefined;
		case "user":
			return promptFace(message, env, options);
		default:
			return undefined;
	}
}

function customFace(
	message: CustomMessageEntry,
	env: MessageFaceEnv,
	options: MessageFaceOptions | undefined,
): MessageFace | undefined {
	const customType = message.customType;
	if (customType === "remote:sender") return undefined;
	if (customType === "async-result") {
		const details = message.details as AsyncResultDetails | undefined;
		return {
			face: () => <AsyncResult details={details} visible={env.activityVisible} />,
			foldable: true,
		};
	}
	if (customType === LAUNCH_COMPLETION_MESSAGE_TYPE) {
		const details = (message as CustomMessage<LaunchCompletionDetails>).details;
		return {
			face: () => <LaunchCompletion details={details} content={message.content} visible={env.activityVisible} />,
			foldable: true,
		};
	}
	if (customType === ASYNC_NOTIFY_MESSAGE_TYPE) {
		const details = (message as CustomMessage<AsyncNotifyDetails>).details;
		return { face: () => <AsyncNotify details={details} visible={env.activityVisible} />, foldable: true };
	}
	if (customType === BTW_INJECT_MESSAGE_TYPE) {
		// Its side-answer card already shows it while mounted; after a transcript rebuild, show it here again.
		if (shownInAsideCard(message)) return undefined;
		const content = message.content;
		return { face: () => <BtwToMain content={content} /> };
	}
	if (customType === SKILL_PROMPT_MESSAGE_TYPE) {
		const skill = message as CustomMessage<SkillPromptDetails>;
		const images = imageContent(skill.content);
		const imageLinks = options?.imageLinks ?? env.imageLinks(skill, images);
		return {
			face: fold => (
				<SkillMessage
					content={skill.content}
					details={skill.details}
					imageLinks={imageLinks}
					magicKeywords={env.magicKeywords}
					{...(fold ?? { expanded: env.expanded })}
				/>
			),
			matches: next => Bun.deepEquals(imageLinks, next?.imageLinks ?? env.imageLinks(skill, images)),
			foldable: true,
		};
	}
	if (isIrcMessageType(customType)) {
		return {
			face: () => <IrcMessageBlock message={message} expanded={env.expanded} visible={env.activityVisible} />,
		};
	}
	if (customType === "advisor") {
		const details = (message as CustomMessage<AdvisorMessageDetails>).details;
		return {
			face: fold => (
				<AdvisorMessage
					details={details}
					{...(fold ?? { expanded: env.expanded })}
					collapsedLines={env.advisorCollapsedLines}
				/>
			),
			foldable: true,
		};
	}
	if (customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE) {
		const { details } = message;
		return isIdleCompactionMarkerInfo(details) ? { face: () => <IdleCompactionMarker info={details} /> } : undefined;
	}
	if (customType === BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE) {
		const details = (message as CustomMessage<Record<string, unknown>>).details;
		return { face: () => <TangentDispatch details={details} /> };
	}
	if (customType === TAN_RESULT_MESSAGE_TYPE) {
		const details = (message as CustomMessage<Partial<TanResultDetails>>).details;
		return { face: () => <TangentResult details={details} tangents={env.tangents} /> };
	}
	if (customType === "handoff") {
		return { face: () => <HandoffSummaryBlock content={message.content} expanded={env.expanded} /> };
	}
	if (customType === FLEET_RECEIPT_MESSAGE_TYPE) {
		const details = (message as CustomMessage<Receipt>).details;
		return details?.kind === "agent" ? { face: () => <FleetReceipt details={details} /> } : undefined;
	}
	if (customType === FLEET_SENT_MESSAGE_TYPE) {
		const details = (message as CustomMessage<FleetSentDetails>).details;
		return details ? { face: () => <FleetSent details={details} />, compact: () => true } : undefined;
	}
	return {
		face: () => <CustomMessageBlock message={message} expanded={env.expanded} />,
		foldable: true,
	};
}

function promptFace(
	message: Extract<AgentMessage, { role: "user" }>,
	env: MessageFaceEnv,
	options: MessageFaceOptions | undefined,
): MessageFace | undefined {
	if (message.parentIrc) {
		const parentIrc = message.parentIrc;
		return {
			face: () => <ParentIrcMessage parentIrc={parentIrc} timestamp={message.timestamp} expanded={env.expanded} />,
		};
	}
	const images = imageContent(message.content);
	let skillPaths: Map<string, string | undefined> | undefined;
	const richText =
		message.richText ??
		legacyTextToRichText(textContent(message.content), {
			skillPath(name) {
				const path = env.skillPath(name);
				(skillPaths ??= new Map()).set(name, path);
				return path;
			},
		});
	if (richText.length === 0 && images.length === 0) return undefined;
	const imageLinks = options?.imageLinks ?? env.imageLinks(message, images);
	const audioFiles =
		typeof message.content === "string"
			? []
			: message.content.flatMap(block =>
					block.type === "audio" ? [block.sourcePath ? env.audioFile(block.sourcePath) : undefined] : [],
				);
	const reaction = signal<string | undefined>(undefined);
	const synthetic = message.synthetic ?? false;
	const liveSteered = message.liveSteered === true;
	const sender = sanitizeDisplayLine(message.remoteSender ?? "");
	return {
		face: () => (
			<UserMessage
				model={{
					richText,
					images,
					...(imageLinks ? { imageLinks } : {}),
					...(audioFiles.length > 0 ? { audioFiles } : {}),
					showImages: env.showImages,
					synthetic,
					liveSteered,
					...(sender ? { sender } : {}),
					timestamp: message.timestamp,
					hour12: env.hour12,
					reaction,
					actions: env.actions,
					promptZones: env.promptZones,
					promptZoneKey: message,
					magicKeywords: env.magicKeywords,
					...(env.fleet ? { fleet: env.fleet } : {}),
					onAction: act =>
						env.onUserAction(act, {
							text: richTextToPlainCopy(richText),
							richText,
							images,
							timestamp: message.timestamp,
						}),
				}}
			/>
		),
		reaction,
		matches(next) {
			// Provider steering can mark the original prompt object after it was mounted.
			if (liveSteered !== (message.liveSteered === true)) return false;
			if (skillPaths) {
				for (const [name, path] of skillPaths) if (env.skillPath(name) !== path) return false;
			}
			return Bun.deepEquals(imageLinks, next?.imageLinks ?? env.imageLinks(message, images));
		},
	};
}
