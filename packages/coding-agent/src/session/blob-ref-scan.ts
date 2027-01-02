import { isBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";

/**
 * True when a value tree contains an unresolved blob ref. A cold-field callback
 * can answer from serialized metadata without reading a known blob-free field.
 */
export function containsBlobRef(
	value: unknown,
	coldFieldHasBlobRef?: (holder: object, key: string) => boolean | undefined,
): boolean {
	if (typeof value === "string") return isBlobRef(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			if (containsBlobRef(item, coldFieldHasBlobRef)) return true;
		}
		return false;
	}
	if (typeof value !== "object" || value === null) return false;
	const holder = value as Record<string, unknown>;
	for (const key in holder) {
		const coldHasRef = coldFieldHasBlobRef?.(holder, key);
		if (coldHasRef === true) return true;
		if (coldHasRef !== false && containsBlobRef(holder[key], coldFieldHasBlobRef)) return true;
	}
	return false;
}
