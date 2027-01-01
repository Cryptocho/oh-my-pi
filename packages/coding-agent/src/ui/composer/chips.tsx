/** @jsxImportSource @oh-my-pi/pi-tui */
/** Attachment cards in the composer's chip band: text previews, image thumbnails, audio waveforms and load progress. */
import { For, type JSXNode, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { chipColor, richTextToSpans } from "../../atoms";
import { FALLBACK_AUDIO_WAVEFORM, formatAudioDuration } from "../../utils/audio";
import type { ChipCardTerm } from "../styles/composer/chips";
import type { PositionedAttachment } from "./atom-doc";
import { draftImageBlob } from "./attachments";
import type { Composer } from "./composer";

const PREVIEW_LINES = 4;
const LOADING_CAPTION = "Loading…";

/** Caption of a text attachment: its line count, or its length when it is one line. */
export function textCaption(content: string): string {
	const lines = content.split("\n").length;
	return lines > 1 ? `+${lines} lines` : `${content.length} chars`;
}

/** The first lines of a text chip's preview. */
function preview(spans: readonly TspSpan[]): TspSpan[] {
	const out: TspSpan[] = [];
	let lines = PREVIEW_LINES;
	for (const span of spans) {
		let end = span.t.indexOf("\n");
		while (end !== -1 && --lines > 0) end = span.t.indexOf("\n", end + 1);
		if (end === -1) out.push(span);
		else {
			if (end > 0) out.push({ ...span, t: span.t.slice(0, end) });
			break;
		}
	}
	return out;
}

interface CardAttachment {
	readonly link: () => string | undefined;
	readonly progress: () => number | null | undefined;
}

function card(atom: PositionedAttachment, attachment?: CardAttachment): JSXNode {
	const { data } = atom;
	const term: ChipCardTerm = { color: chipColor(data.type, data.n), kind: data.type };
	const spans = data.type === "paste" ? richTextToSpans(data.content) : [];
	const size = data.type === "image" || data.type === "video" ? data.dims : undefined;
	const audioCaption =
		data.type === "audio"
			? [
					formatAudioDuration(data.duration),
					atom.audio?.mimeType
						? atom.audio.mimeType
								.split("/")[1]
								?.replace(/^mpeg$/, "mp3")
								.toUpperCase()
						: undefined,
				]
					.filter((part): part is string => Boolean(part))
					.join(" · ") || "Audio"
			: undefined;
	const audioPeaks =
		data.type === "audio"
			? data.waveform && data.waveform.length > 0
				? data.waveform
				: FALLBACK_AUDIO_WAVEFORM
			: undefined;
	const progress = attachment?.progress;
	const loading = progress !== undefined && untrack(progress) !== undefined;
	return (
		<card
			key={String(atom.id)}
			role="omp.composer.chip"
			tone="accent"
			kind={data.type}
			head={() => {
				const href = attachment?.link();
				return [href ? { s: "strong", t: atom.label, href } : { s: "strong", t: atom.label }];
			}}
			term={term}
		>
			{data.type === "paste" ? (
				<text
					spans={preview(spans).map(span => (span.s ? span : { ...span, s: "muted" }))}
					wrap="none"
					lines={PREVIEW_LINES}
				/>
			) : loading ? (
				<spinner />
			) : data.type === "audio" ? (
				<meter style="wave" value={null} peaks={audioPeaks} />
			) : atom.image ? (
				<image
					blob={draftImageBlob(atom.image)}
					w={size?.w}
					h={size?.h}
					alt={atom.label}
					max={{ w: "12ch", h: "4lines" }}
				/>
			) : null}
			{data.type === "paste" ? (
				<text spans={[{ s: "dim", t: textCaption(spans.map(span => span.t).join("")) }]} wrap="none" />
			) : loading ? (
				<text spans={[{ s: "dim", t: LOADING_CAPTION }]} wrap="none" />
			) : size ? (
				<text spans={[{ s: "dim", t: `${size.w}x${size.h}` }]} wrap="none" />
			) : audioCaption ? (
				<text spans={[{ s: "dim", t: audioCaption }]} wrap="none" />
			) : null}
			{loading ? <progress value={() => progress() ?? null} /> : null}
		</card>
	);
}

/** The band's cards: one per attachment in the draft, hidden while there are none. */
export function ComposerChips(props: { composer: Composer }): JSXNode {
	const { composer } = props;
	const chips = () => composer.chips();
	return (
		<row role="omp.composer.chips" gap="sm" wrap={true} hidden={() => chips().length === 0}>
			<For each={chips}>
				{atom =>
					atom.data.type === "paste"
						? card(atom)
						: atom.data.type === "audio"
							? card(atom, {
									link: () => composer.audioLink(atom),
									progress: () => composer.attachmentProgress(atom),
								})
							: card(atom, {
									link: () => composer.imageLink(atom),
									progress: () => composer.attachmentProgress(atom),
								})
				}
			</For>
		</row>
	);
}
