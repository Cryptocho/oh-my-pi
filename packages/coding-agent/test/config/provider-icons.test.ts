import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	configuredProviderIcon,
	providerIconPng,
	setConfiguredProviderIcons,
	showProviderIconsFrom,
} from "@oh-my-pi/pi-coding-agent/config/provider-icons";
import { readRgba } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

/** RGBA at (`x`, `y`) of a decoded PNG. */
async function pixelReader(png: Uint8Array): Promise<(x: number, y: number) => number[]> {
	const image = await readRgba(new Bun.Image(png));
	if (!image) throw new Error("expected an 8-bit RGB(A) PNG");
	return (x, y) => {
		const at = (y * image.width + x) * 4;
		return [...image.pixels.subarray(at, at + 4)];
	};
}

/** A one-entry ICO holding a 2×2 32-bit bitmap: red, clear / green, blue (rows top-down). */
function bitmapIco(): Uint8Array {
	const dib = Buffer.alloc(40 + 16 + 8);
	dib.writeUInt32LE(40, 0);
	dib.writeInt32LE(2, 4);
	dib.writeInt32LE(4, 8); // colour rows + AND mask rows
	dib.writeUInt16LE(1, 12);
	dib.writeUInt16LE(32, 14);
	// Bottom-up BGRA: bottom row (green, blue), then top row (red, clear).
	Buffer.from([0, 255, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0]).copy(dib, 40);
	const header = Buffer.alloc(6 + 16);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(1, 4);
	header[6] = 2;
	header[7] = 2;
	header.writeUInt16LE(32, 12);
	header.writeUInt32LE(dib.length, 14);
	header.writeUInt32LE(header.length, 18);
	return Buffer.concat([header, dib]);
}

describe("providerIconPng", () => {
	test("decodes an .ico bitmap entry upright with its alpha", async () => {
		const pixelAt = await pixelReader(await providerIconPng(bitmapIco()));
		const dominant = (pixel: number[]) => pixel.slice(0, 3).indexOf(Math.max(...pixel.slice(0, 3)));
		const topLeft = pixelAt(8, 8);
		const bottomLeft = pixelAt(8, 56);
		const bottomRight = pixelAt(56, 56);
		expect([dominant(topLeft), topLeft[3]]).toEqual([0, 255]);
		expect(pixelAt(56, 8)[3]).toBe(0);
		expect([dominant(bottomLeft), bottomLeft[3]]).toEqual([1, 255]);
		expect([dominant(bottomRight), bottomRight[3]]).toEqual([2, 255]);
	});

	test("centers a wide picture on a transparent square", async () => {
		const red = new Uint8Array(4 * 2 * 3);
		for (let i = 0; i < red.length; i += 3) red[i] = 255;
		const pixelAt = await pixelReader(await providerIconPng(encodeRawPng(red, 4, 2, 3)));
		expect(pixelAt(32, 4)[3]).toBe(0);
		expect(pixelAt(32, 60)[3]).toBe(0);
		expect(pixelAt(32, 32)).toEqual([255, 0, 0, 255]);
	});
});

describe("configuredProviderIcon", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) removeSyncWithRetries(dir);
		dir = undefined;
	});

	test("a provider's icon alone loads, shows, and leaves implicit discovery of that provider on", async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const file = path.join(dir, "models.yml");
		fs.writeFileSync(file, "providerIcons:\n  ollama: cpu\n");
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(authStorage, file);
			showProviderIconsFrom(file);
			expect(registry.getError()).toBeUndefined();
			expect(registry.getDiscoverableProviders()).toContain("ollama");
			expect(configuredProviderIcon("ollama")).toEqual({ icon: "cpu" });
		} finally {
			setConfiguredProviderIcons(file, {});
			authStorage.close();
		}
	});

	test("another registry's models.yml leaves the shown icons alone", () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-provider-icons-"));
		const shown = path.join(dir, "models.yml");
		const other = path.join(dir, "other", "models.yml");
		try {
			setConfiguredProviderIcons(shown, { local: "cpu" });
			showProviderIconsFrom(shown);
			setConfiguredProviderIcons(other, { local: "bug" });
			setConfiguredProviderIcons(path.join(dir, "missing", "models.yml"), {});
			expect(configuredProviderIcon("local")).toEqual({ icon: "cpu" });
		} finally {
			setConfiguredProviderIcons(shown, {});
			setConfiguredProviderIcons(other, {});
		}
	});
});
