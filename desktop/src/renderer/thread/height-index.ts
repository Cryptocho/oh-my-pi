export class HeightIndex {
	#keys: string[] = [];
	#heights = new Map<string, number>();
	#tree: number[] = [0];

	get length(): number {
		return this.#keys.length;
	}

	get total(): number {
		return this.offset(this.#keys.length);
	}

	sync(keys: readonly string[], estimate: (key: string, index: number) => number): boolean {
		if (keys.length === this.#keys.length && keys.every((key, index) => key === this.#keys[index])) return false;
		this.#keys = [...keys];
		this.#tree = new Array(keys.length + 1).fill(0);
		for (let index = 0; index < keys.length; index++) {
			const key = keys[index]!;
			const height = this.#heights.get(key) ?? Math.max(1, estimate(key, index));
			this.#heights.set(key, height);
			const cursor = index + 1;
			this.#tree[cursor] = (this.#tree[cursor] ?? 0) + height;
			const parent = cursor + (cursor & -cursor);
			if (parent < this.#tree.length) this.#tree[parent] = (this.#tree[parent] ?? 0) + (this.#tree[cursor] ?? 0);
		}
		const retained = new Set(keys);
		for (const key of this.#heights.keys()) {
			if (!retained.has(key)) this.#heights.delete(key);
		}
		return true;
	}

	syncCount(count: number, estimate: (index: number) => number): boolean {
		if (count === this.#keys.length) return false;
		const keys = Array.from({ length: Math.max(0, count) }, (_, index) => String(index));
		return this.sync(keys, (_key, index) => estimate(index));
	}

	update(index: number, height: number): boolean {
		const key = this.#keys[index];
		if (!key || !Number.isFinite(height) || height <= 0) return false;
		const next = Math.max(1, height);
		const previous = this.#heights.get(key) ?? next;
		if (Math.abs(previous - next) < 0.5) return false;
		this.#heights.set(key, next);
		const change = next - previous;
		for (let cursor = index + 1; cursor < this.#tree.length; cursor += cursor & -cursor) {
			this.#tree[cursor] = (this.#tree[cursor] ?? 0) + change;
		}
		return true;
	}

	height(index: number): number {
		const key = this.#keys[index];
		return key ? (this.#heights.get(key) ?? 0) : 0;
	}

	offset(index: number): number {
		let total = 0;
		for (let cursor = Math.max(0, Math.min(index, this.#keys.length)); cursor > 0; cursor -= cursor & -cursor) {
			total += this.#tree[cursor] ?? 0;
		}
		return total;
	}

	indexAt(offset: number): number {
		if (this.#keys.length === 0) return 0;
		const target = Math.max(0, offset);
		let index = 0;
		let sum = 0;
		let bit = 1;
		while ((bit << 1) <= this.#keys.length) bit <<= 1;
		for (; bit > 0; bit >>= 1) {
			const next = index + bit;
			const candidate = sum + (this.#tree[next] ?? 0);
			if (next <= this.#keys.length && candidate <= target) {
				index = next;
				sum = candidate;
			}
		}
		return Math.min(index, this.#keys.length - 1);
	}
}
