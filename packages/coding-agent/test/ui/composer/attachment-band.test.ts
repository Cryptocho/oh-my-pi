/**
 * The attachment band's terminal cards: text previews, image blobs and terminal graphics output.
 */
import { describe, expect, test } from "bun:test";
import { createRoot, isUiNode, type JSXNode, signal } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { getBlob } from "@oh-my-pi/pi-tui/images/blobs";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { Composer, ComposerChips, type DraftImage } from "../../../src/ui/composer";

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const KITTY_PLACEHOLDER = "\u{10EEEE}";

interface DescribedNode {
	readonly k: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly DescribedNode[];
}

const blobBase64 = (blob: unknown) => Buffer.from(getBlob(String(blob))?.bytes ?? []).toString("base64");

/** A composer holding one image chip (a 640×480 picture by its marker) and its band. */
function attached() {
	const composer = new Composer();
	const original: DraftImage = { type: "image", data: PNG_1PX, mimeType: "image/png" };
	composer.attachImage(original, { size: { w: 640, h: 480 } });
	const band: JSXNode = ComposerChips({ composer });
	if (!isUiNode(band)) throw new Error("the band is one node");
	const env = staticEnvironment(currentTheme());
	const card = () => (describeTree(band, env) as DescribedNode).c?.[0];
	return { composer, band, env, card };
}

/** What `composer.submit()` hands the submit handler: the text and `pendingImages`. */
function submitted(composer: Composer) {
	let sent: { text: string; images: { data: string; mimeType: string }[] } | undefined;
	composer.onSubmit = text => {
		sent = { text, images: composer.pendingImages.map(({ data, mimeType }) => ({ data, mimeType })) };
	};
	composer.submit();
	return sent;
}

describe("attachment band", () => {
	test("an image card carries its registered blob and size caption", () =>
		createRoot(dispose => {
			const { composer, card } = attached();
			const [picture, caption] = card()?.c ?? [];
			expect(card()?.c?.map(child => child.k)).toEqual(["image", "text"]);
			expect(picture?.p).toMatchObject({ w: 640, h: 480, alt: composer.chips()[0]?.label });
			expect(caption?.p).toMatchObject({ spans: [{ t: "640x480" }] });
			expect(blobBase64(picture?.p?.blob)).toBe(PNG_1PX);
			dispose();
		}));

	test("the card paints a Kitty image between its borders", () =>
		createRoot(dispose => {
			const { band } = attached();
			const caps = signal<TerminalCapabilities>({
				truecolor: true,
				colors: 16_777_216,
				synchronizedOutput: true,
				hyperlinks: false,
				images: "kitty",
				kittyKeyboard: true,
				bracketedPaste: true,
				background: null,
				dark: true,
				cell: { w: 10, h: 20 },
				cellAspect: null,
				multiplexer: null,
				textSizing: false,
				emoji: CONSERVATIVE_EMOJI,
				styledUnderlines: false,
				italics: true,
				glyphs: false,
			});
			const placeholders = signal(false);
			const images = new TerminalImages({ capabilities: caps, placeholders });
			const env = staticEnvironment(currentTheme(), { images: driverImages(images, caps) });
			const glyph = currentTheme().symbols.symbol("chip.image");
			const interior = (): string[] => paintNode(env, band, 40).rows.slice(2, 6);
			const sent = (): string => {
				const { uploads, commands } = images.takeSequences("main", paintNode(env, band, 40).rows);
				return uploads + commands;
			};

			expect(interior().join("\n")).toContain(glyph);
			expect(interior().join("\n")).not.toContain(KITTY_PLACEHOLDER);
			expect(sent()).toBe("");

			placeholders.set(true);
			expect(interior().map(row => row.split(KITTY_PLACEHOLDER).length - 1)).toEqual([10, 10, 10, 10]);
			expect(interior().join("\n")).not.toContain(glyph);
			expect(sent()).toContain("a=t");
			dispose();
		}));

	test("a paste card previews its first lines while submission retains the whole attachment", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const pasted = "one\ntwo\nthree\nfour\nfive\nsix";
			composer.insertTextAttachment(pasted);
			const band: JSXNode = ComposerChips({ composer });
			if (!isUiNode(band)) throw new Error("the band is one node");
			const [card] = (describeTree(band, staticEnvironment(currentTheme())) as DescribedNode).c ?? [];
			expect(card?.p?.kind).toBe("paste");
			expect(card?.c?.[0]?.p?.spans).toEqual([{ s: "muted", t: "one\ntwo\nthree\nfour" }]);
			expect(submitted(composer)?.text).toBe(`${pasted} `);
			dispose();
		}));
});

describe("submitting audio chips", () => {
	const clip = (data: string): AudioContent => ({ type: "audio", data, mimeType: "audio/mpeg" });

	function sentAudios(composer: Composer) {
		let sent:
			| { richText: readonly RichTextPart[]; audios: AudioContent[]; links: (string | undefined)[] }
			| undefined;
		composer.onSubmit = (_text, richText) => {
			sent = { richText, audios: composer.pendingAudios.slice(), links: composer.pendingAudioLinks.slice() };
		};
		composer.submit();
		return sent;
	}

	test("the submit handler receives the attached recording and its source path", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const song = clip(Buffer.from("song").toString("base64"));
			composer.attachAudio(song, { link: "/tmp/song.mp3", duration: 585 });
			composer.insertText("whats this");
			const sent = sentAudios(composer);
			expect(sent?.audios).toEqual([song]);
			expect(sent?.links).toEqual(["/tmp/song.mp3"]);
			expect(sent?.richText[0]).toMatchObject({ type: "audio", n: 1, link: "/tmp/song.mp3" });
			dispose();
		}));

	test("a recording whose chip left the draft is not sent, and the rest are renumbered from #1", () =>
		createRoot(dispose => {
			const composer = new Composer();
			const dropped = clip(Buffer.from("dropped").toString("base64"));
			const kept = clip(Buffer.from("kept").toString("base64"));
			composer.attachAudio(dropped, { link: "/tmp/dropped.mp3" });
			composer.attachAudio(kept, { link: "/tmp/kept.mp3" });
			const second = composer
				.richText()
				.find(part => typeof part !== "string" && part.type === "audio" && part.n === 2);
			composer.setRichText([second!, " this one"]);
			const sent = sentAudios(composer);
			expect(sent?.audios).toEqual([kept]);
			expect(sent?.links).toEqual(["/tmp/kept.mp3"]);
			expect(sent?.richText[0]).toMatchObject({ type: "audio", n: 1, link: "/tmp/kept.mp3" });
			dispose();
		}));
});
