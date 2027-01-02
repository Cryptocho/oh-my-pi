/**
 * Disk-backed space for the bulky fields of session entries the model's context no longer holds.
 *
 * A session keeps its whole journal in memory, and compaction shrinks the model's context, never the
 * journal: the tool results, diffs and shell traces of a session that compacted hundreds of times add
 * up to gigabytes. {@link ColdStore.stow} moves one field of an entry (a message's `content`,
 * `details`, `providerPayload`) to an append-only spill file and leaves an accessor in its place.
 * Reading the field loads it back and keeps it, so every reader, and every in-place edit, sees the
 * entry as before; {@link readColdTransiently} lets a whole-journal serializer read stowed fields
 * without keeping them. A field stowed again unchanged reuses its spilled copy.
 *
 * Fields round-trip through JSON, as the session file stores them.
 *
 * The spill file is unlinked once open where the system allows it (POSIX), so a crash leaves nothing
 * behind; elsewhere it is removed when its store is collected. A store lives as long as any entry
 * still stows a field in it, including entries a manager snapshot or clone shares. Managers may retain
 * a non-empty store while its fields are hot so later branch navigation can reuse its spilled copy.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BLOB_PREFIX } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { logger } from "@oh-my-pi/pi-utils";

/** Fields shorter than this, as JSON, stay in memory unless they may grow during blob hydration. */
const MIN_STOW_CHARS = 2048;

/** Where a stowed field's JSON sits in its store's spill file. */
interface Slot {
	readonly store: ColdStore;
	readonly key: string;
	readonly offset: number;
	readonly bytes: number;
	/** Hash and length of the JSON, to tell a field stowed again unchanged. */
	readonly hash: number | bigint;
	readonly chars: number;
	/** Whether this slot contains an unresolved blob ref. */
	readonly hasBlobRef: boolean;
	/** Scalar fingerprint of a well-formed loaded string, never a payload reference. */
	loadedStringHash?: number | bigint;
	loadedStringChars?: number;
	loadedStringWellFormed?: boolean;
}

/** What a store knows about one holder's fields. */
interface ColdRecord {
	/** Fields stowed, kept after a load so a field stowed again unchanged reuses its copy. */
	slots: Slot[];
	/** Fields found too small or not serializable, which later passes skip without serializing them. */
	settled: string[];
}

/** A holder's {@link ColdRecord}; non-enumerable, so spreads and `Object.assign` copies do not take it along. */
const kCold = Symbol("coldStore.record");

interface ColdHolder {
	[kCold]?: ColdRecord;
}

function recordOf(holder: object): ColdRecord {
	const tagged = holder as ColdHolder;
	let record = tagged[kCold];
	if (!record) {
		record = { slots: [], settled: [] };
		Object.defineProperty(holder, kCold, { value: record, configurable: true });
	}
	return record;
}

function isWellFormedString(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xd800 && code <= 0xdbff) {
			if (index + 1 >= value.length) return false;
			const next = value.charCodeAt(++index);
			if (next < 0xdc00 || next > 0xdfff) return false;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

/** Nesting depth of {@link readColdTransiently}: while positive, loads leave fields stowed. */
let transientReads = 0;

/** Closes (and, where it could not be unlinked while open, removes) the spill file of a collected store. */
const spillFiles = new FinalizationRegistry<{ fd: number; file: string | undefined }>(({ fd, file }) => {
	try {
		fs.closeSync(fd);
		if (file) fs.unlinkSync(file);
	} catch {
		// Already gone; nothing else holds the descriptor.
	}
});

/**
 * Run `read` with stowed fields loaded for it alone: fields it reads stay stowed. For synchronous
 * whole-journal readers (serializing the session body, cloning every entry) that would otherwise
 * bring the whole history back into memory.
 */
export function readColdTransiently<T>(read: () => T): T {
	transientReads++;
	try {
		return read();
	} finally {
		transientReads--;
	}
}

/** Append-only spill file of one session's stowed fields; see the module docs. */
export class ColdStore {
	readonly #fd: number;
	readonly #file: string | undefined;
	#size = 0;
	#failed = false;
	#closed = false;

	private constructor(fd: number, file: string | undefined) {
		this.#fd = fd;
		this.#file = file;
	}

	/**
	 * A store spilling into `dir` (the system temp dir on Windows, which cannot unlink an open file).
	 * `undefined`, logged, when the file cannot be created.
	 */
	static open(dir: string): ColdStore | undefined {
		const unlinkOpen = process.platform !== "win32";
		const file = path.join(unlinkOpen ? dir : os.tmpdir(), `.omp-cold-${process.pid}-${Bun.randomUUIDv7()}`);
		let fd: number;
		try {
			fd = fs.openSync(file, "wx+", 0o600);
		} catch (error) {
			logger.warn("Session cold store unavailable; history stays in memory", { file, error: String(error) });
			return undefined;
		}
		let unlinked = false;
		if (unlinkOpen) {
			try {
				fs.unlinkSync(file);
				unlinked = true;
			} catch {
				// Removed when the store is collected instead.
			}
		}
		const store = new ColdStore(fd, unlinked ? undefined : file);
		spillFiles.register(store, { fd, file: store.#file }, store);
		return store;
	}

	/** Whether this spill can accept new fields and reuse its existing slots. */
	hasReusableSpilledFields(): boolean {
		return this.#size > 0 && !this.#failed && !this.#closed;
	}

	/** Close a spill that was created for a load which never transferred ownership to a manager. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		spillFiles.unregister(this);
		try {
			fs.closeSync(this.#fd);
		} catch {
			// Already closed.
		}
		if (this.#file) {
			try {
				fs.unlinkSync(this.#file);
			} catch {
				// Already removed.
			}
		}
	}

	/**
	 * Whether an unchanged, currently stowed field contains an external blob ref.
	 * `undefined` means the field is not stowed here and its value must be inspected normally.
	 */
	hasBlobReference(holder: object, key: string): boolean | undefined {
		const descriptor = Object.getOwnPropertyDescriptor(holder, key);
		if (!descriptor || "value" in descriptor) return undefined;
		const slot = (holder as ColdHolder)[kCold]?.slots.find(candidate => candidate.key === key);
		return slot?.store === this ? slot.hasBlobRef : undefined;
	}

	/**
	 * Move `holder[key]` to the spill file, leaving an accessor that loads it back. No-op for a field that
	 * is absent, stowed already, small, or not JSON-serializable, and once a spill write has failed.
	 * Returns whether it moved the field, so the caller can drop caches derived from the old value.
	 */
	stow(holder: object, key: string): boolean {
		if (this.#closed || this.#failed || (holder as ColdHolder)[kCold]?.settled.includes(key)) return false;
		if (!Object.hasOwn(holder, kCold) && !Object.isExtensible(holder)) return false;
		const descriptor = Object.getOwnPropertyDescriptor(holder, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.configurable) return false;
		const value: unknown = descriptor.value;
		if (value === null || (typeof value !== "object" && typeof value !== "string")) return false;
		const record = recordOf(holder);
		const prior = record.slots.find(slot => slot.key === key);
		const stringWellFormed = typeof value === "string" ? isWellFormedString(value) : undefined;
		const stringHash = stringWellFormed ? Bun.hash(value as string) : undefined;
		let slot: Slot | undefined;
		if (
			typeof value === "string" &&
			stringWellFormed &&
			prior?.store === this &&
			prior.loadedStringWellFormed === true &&
			prior.loadedStringHash === stringHash &&
			prior.loadedStringChars === value.length
		) {
			slot = prior;
			slot.loadedStringHash = undefined;
			slot.loadedStringChars = undefined;
			slot.loadedStringWellFormed = undefined;
		} else {
			if (prior) {
				prior.loadedStringHash = undefined;
				prior.loadedStringChars = undefined;
				prior.loadedStringWellFormed = undefined;
			}
			let json: string | undefined;
			try {
				json = JSON.stringify(value);
			} catch {
				json = undefined;
			}
			const hasBlobRef = json?.includes(BLOB_PREFIX) ?? false;
			if (json === undefined || (json.length < MIN_STOW_CHARS && !hasBlobRef)) {
				record.settled.push(key);
				return false;
			}
			const hash = Bun.hash(json);
			if (!prior || prior.store !== this || prior.hash !== hash || prior.chars !== json.length) {
				const spilled = this.#append(json);
				if (!spilled) return false;
				slot = {
					store: this,
					key,
					offset: spilled.offset,
					bytes: spilled.bytes,
					hash,
					chars: json.length,
					hasBlobRef,
				};
				if (prior) record.slots[record.slots.indexOf(prior)] = slot;
				else record.slots.push(slot);
			} else {
				slot = prior;
				slot.loadedStringHash = undefined;
				slot.loadedStringChars = undefined;
				slot.loadedStringWellFormed = undefined;
			}
		}
		const kept = slot;
		Object.defineProperty(holder, key, {
			get(this: object) {
				const loaded = kept.store.#read(kept);
				if (transientReads === 0) {
					const loadedString = typeof loaded === "string" ? loaded : undefined;
					kept.loadedStringWellFormed = loadedString === undefined ? undefined : isWellFormedString(loadedString);
					kept.loadedStringHash =
						loadedString === undefined || !kept.loadedStringWellFormed ? undefined : Bun.hash(loadedString);
					kept.loadedStringChars = loadedString?.length;
					keep(this, key, loaded);
				}
				return loaded;
			},
			set(this: object, next: unknown) {
				keep(this, key, next);
			},
			enumerable: descriptor.enumerable,
			configurable: true,
		});
		return true;
	}

	#append(json: string): { offset: number; bytes: number } | undefined {
		if (this.#closed) return undefined;
		const data = Buffer.from(json, "utf8");
		const offset = this.#size;
		try {
			let written = 0;
			while (written < data.length) {
				written += fs.writeSync(this.#fd, data, written, data.length - written, offset + written);
			}
		} catch (error) {
			try {
				fs.ftruncateSync(this.#fd, offset);
			} catch {
				// A partial spill must not remain ahead of the next valid slot.
			}
			this.#failed = true;
			logger.warn("Session cold store write failed; history stays in memory", { error: String(error) });
			return undefined;
		}
		this.#size += data.length;
		return { offset, bytes: data.length };
	}

	#read(slot: Slot): unknown {
		if (this.#closed) throw new Error(`Session cold store is closed; cannot read field "${slot.key}"`);
		const data = Buffer.allocUnsafe(slot.bytes);
		let read = 0;
		while (read < slot.bytes) {
			const count = fs.readSync(this.#fd, data, read, slot.bytes - read, slot.offset + read);
			if (count === 0)
				throw new Error(`Session cold store ended ${slot.bytes - read} bytes short of field "${slot.key}"`);
			read += count;
		}
		return JSON.parse(data.toString("utf8"));
	}
}

/** Turn a stowed field back into a plain data property holding `value`. */
function keep(holder: object, key: string, value: unknown): void {
	Object.defineProperty(holder, key, { value, writable: true, enumerable: true, configurable: true });
}
