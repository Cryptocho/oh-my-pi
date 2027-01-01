import type { TspEditorDecoration } from "@oh-my-pi/pi-wire";
import { type AtomSymbols, formatAtomChip } from "../../atoms";
import type { PositionedAtom } from "./atom-doc";
import { draftImageBlob } from "./attachments";

/** An owned display range in an editor; both endpoints are UTF-16 offsets. */
export function atomEditorDecoration(
	{ from, to, data, image }: PositionedAtom,
	symbols?: AtomSymbols,
	loading = false,
): TspEditorDecoration {
	const chip = formatAtomChip(data, symbols);
	const blob = image?.data && !loading ? draftImageBlob(image) : chip.blob;
	return { from, to, s: chip.style, atom: true, richAtom: data, plain: chip.plainCopy, ...(blob ? { blob } : {}) };
}
