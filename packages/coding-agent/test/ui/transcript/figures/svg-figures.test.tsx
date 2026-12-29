/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import {
	createRoot,
	isUiNode,
	nativeRendering,
	setNativeRenderingForTest,
	signal,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { blobId, getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { propsOf } from "../../../../src/ui/styles/messages/fill";
import {
	DEFAULT_FIGURE_CELL,
	type Embed,
	EmbedFigure,
	figurePalette,
	FenceFigure,
	figureWorkSettled,
	RasterImage,
	rasterizeFigurePixels,
	SvgFigure,
	SvgRaster,
	TableChart,
	closePartialSvg,
	prepareSvg,
} from "../../../../src/ui/transcript/figures";
import { single } from "../messages/harness";
import { figureSuite } from "./harness";

/** The cell size every figure capture pinned. */
const cell = DEFAULT_FIGURE_CELL;

async function rasterId(source: string): Promise<string> {
	const closed = closePartialSvg(source);
	if (!closed) throw new Error("SVG source is incomplete");
	const pixels = await rasterizeFigurePixels(prepareSvg(closed, figurePalette(currentTheme())), cell);
	return blobId(pixels.bytes);
}

figureSuite("svg-figure", corpusCase => {
	const inputs = corpusCase.inputs as {
		codeFallback: boolean;
		maxRows: number | null;
		stages: { source: string; final: boolean }[];
	};
	const raster = new SvgRaster({ cell, maxRows: inputs.maxRows ?? undefined });
	return {
		node: single(
			<col>
				<SvgFigure raster={raster} codeFallback={inputs.codeFallback} />
			</col>,
		),
		async apply(label) {
			if (label === "partial") raster.update(inputs.stages[0]!.source, false);
			else if (label === "final settled") {
				raster.update(inputs.stages[1]!.source, true);
				await figureWorkSettled();
			} else throw new Error(`unknown stage ${label}`);
		},
	};
});

test("a room change redraws an SVG only when one of the rooms cuts it", async () => {
	const room = signal<number | undefined>(40);
	let raster!: SvgRaster;
	const dispose = createRoot(dispose => {
		raster = new SvgRaster({ cell, maxRows: room });
		return dispose;
	});
	const drawn = () => {
		const state = raster.state();
		if (state.status !== "ready") throw new Error(`raster ${state.status}`);
		return state.raster;
	};
	try {
		// Four rows tall at its natural size.
		raster.update(`<svg width="80" height="${4 * cell.h}"><rect width="80" height="${4 * cell.h}"/></svg>`, true);
		await figureWorkSettled();
		const natural = drawn();
		expect(natural.h).toBe(4 * cell.h);

		room.set(20);
		await figureWorkSettled();
		expect(drawn()).toBe(natural);

		room.set(2);
		await figureWorkSettled();
		expect(drawn().h).toBeLessThanOrEqual(2 * cell.h);

		room.set(20);
		await figureWorkSettled();
		expect(drawn().h).toBe(natural.h);
	} finally {
		dispose();
	}
});

test("a cached SVG raster survives a hidden image node and can be reattached", async () => {
	let raster!: SvgRaster;
	let rasterBlob: string | undefined;
	const dispose = createRoot(dispose => {
		raster = new SvgRaster({ cell });
		return dispose;
	});
	try {
		raster.update(`<svg width="80" height="64"><rect width="80" height="64"/></svg>`, true);
		await figureWorkSettled();
		const state = raster.state();
		if (state.status !== "ready") throw new Error(`raster ${state.status}`);
		const id = (rasterBlob = state.raster.blob);

		const first = createRoot(dispose => {
			const node = RasterImage({ raster: state.raster, role: "omp.figure" });
			if (!isUiNode(node)) throw new Error("expected an image node");
			return { dispose, node };
		});
		first.node.props();
		first.dispose();
		expect(getBlob(id)).toBeDefined();

		const attached = raster.state();
		if (attached.status !== "ready") throw new Error(`raster ${attached.status}`);
		const second = createRoot(dispose => {
			const node = RasterImage({ raster: attached.raster, role: "omp.figure" });
			if (!isUiNode(node)) throw new Error("expected an image node");
			return { dispose, node };
		});
		expect(propsOf<{ blob: string }>(second.node).blob).toBe(id);
		second.dispose();
	} finally {
		dispose();
	}
	if (!rasterBlob) throw new Error("SVG raster blob was not created");
	expect(getBlob(rasterBlob)).toBeUndefined();
});

test("stale and unmounted SVG raster work never registers orphaned blobs", async () => {
	const staleSource = `<svg width="80" height="64"><rect width="80" height="64" fill="red"/></svg>`;
	const currentSource = `<svg width="80" height="64"><rect width="80" height="64" fill="blue"/></svg>`;
	const abandonedSource = `<svg width="96" height="64"><circle cx="48" cy="32" r="24"/></svg>`;
	const [staleId, currentId, abandonedId] = await Promise.all([
		rasterId(staleSource),
		rasterId(currentSource),
		rasterId(abandonedSource),
	]);
	let active!: SvgRaster;
	const disposeActive = createRoot(dispose => {
		active = new SvgRaster({ cell });
		return dispose;
	});
	const disposeAbandoned = createRoot(dispose => {
		const raster = new SvgRaster({ cell });
		raster.update(abandonedSource, true);
		return dispose;
	});
	active.update(staleSource, false);
	active.update(currentSource, true);
	disposeAbandoned();
	await figureWorkSettled();

	expect(getBlob(staleId)).toBeUndefined();
	expect(getBlob(abandonedId)).toBeUndefined();
	expect(getBlob(currentId)).toBeDefined();
	disposeActive();
	expect(getBlob(currentId)).toBeUndefined();
});

figureSuite("fence-figure", corpusCase => {
	const inputs = corpusCase.inputs as {
		lang: string;
		source?: string;
		closed?: boolean;
		stages?: { source: string; closed: boolean }[];
	};
	const source = signal("");
	const closed = signal(false);
	const stage = (next: { source: string; closed: boolean }): void => {
		source.set(next.source);
		closed.set(next.closed);
	};
	return {
		node: single(
			<col>
				{" "}
				<FenceFigure lang={inputs.lang} source={source} closed={closed} cell={cell} />{" "}
			</col>,
		),
		async apply(label, index) {
			if (label === "open fence") stage({ source: inputs.source!, closed: inputs.closed! });
			else if (label === "final settled") {
				stage(inputs.stages![1]!);
				await figureWorkSettled();
			} else stage(inputs.stages![index - 1]!);
		},
	};
});

figureSuite("table-chart", corpusCase => {
	const inputs = corpusCase.inputs as { maxRows: number | null; stages: string[] };
	const markdown = signal("");
	return {
		node: single(
			<col>
				<TableChart markdown={markdown} cell={cell} maxRows={inputs.maxRows ?? undefined} />
			</col>,
		),
		async apply(label) {
			if (label === "numeric table settled") markdown.set(inputs.stages[0]!);
			else if (label === "text-only table") markdown.set(inputs.stages[1]!);
			else throw new Error(`unknown stage ${label}`);
			await figureWorkSettled();
		},
	};
});

figureSuite("embed-figure", corpusCase => {
	const inputs = corpusCase.inputs as { embed: Embed; showImages: boolean; embedHost: { cwd: string } };
	const embed = signal<Embed | undefined>(undefined);
	const host = { cwd: () => inputs.embedHost.cwd, capturePage: () => Promise.reject(new Error("no browser")) };
	return {
		node: single(
			<col>
				<EmbedFigure embed={embed} showImages={inputs.showImages} host={host} cell={cell} />
			</col>,
		),
		async apply(label) {
			if (label !== "loaded") throw new Error(`unknown stage ${label}`);
			embed.set(inputs.embed);
			await figureWorkSettled();
		},
	};
});

test("a native SVG embed sends the SVG itself; only the terminal gets a raster", async () => {
	const restore = nativeRendering();
	setNativeRenderingForTest(true);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="32"><rect width="40" height="32"/></svg>`;
	const embed = signal<Embed | undefined>(undefined);
	let col!: UiNode;
	const dispose = createRoot(dispose => {
		col = single(
			<col>
				<EmbedFigure embed={embed} showImages={true} cell={cell} />
			</col>,
		);
		return dispose;
	});
	const shown = () => {
		const [image] = col.children();
		const props = image && propsOf<{ blob: string; w: number }>(image);
		return { ...(props?.blob ? getBlob(props.blob) : undefined), w: props?.w };
	};
	try {
		embed.set({ kind: "img", src: `data:image/svg+xml,${encodeURIComponent(svg)}`, label: "box" });
		await figureWorkSettled();
		const native = shown();
		expect(native.mime).toBe("image/svg+xml");
		expect(new TextDecoder().decode(native.bytes)).toBe(svg);
		expect(native.w).toBeUndefined();

		setNativeRenderingForTest(false);
		await figureWorkSettled();
		expect(shown()).toMatchObject({ mime: "image/png", w: 40 });
	} finally {
		dispose();
		setNativeRenderingForTest(restore);
	}
});

test("a terminal SVG embed does not retain the native-only source blob", async () => {
	const restore = nativeRendering();
	setNativeRenderingForTest(false);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="32"><rect width="40" height="32"/></svg>`;
	const originalId = blobId(Buffer.from(svg, "utf8"));
	const embed = signal<Embed | undefined>({
		kind: "img",
		src: `data:image/svg+xml,${encodeURIComponent(svg)}`,
		label: "box",
	});
	let col!: UiNode;
	const dispose = createRoot(dispose => {
		col = single(
			<col>
				<EmbedFigure embed={embed} showImages={true} cell={cell} />
			</col>,
		);
		return dispose;
	});
	try {
		await figureWorkSettled();
		const [image] = col.children();
		const props = image && propsOf<{ blob: string }>(image);
		expect(props?.blob).toBeDefined();
		expect(getBlob(originalId)).toBeUndefined();
	} finally {
		dispose();
		setNativeRenderingForTest(restore);
	}
});

test("an aborted embed load never registers pixels for an unmounted image", async () => {
	const restore = nativeRendering();
	setNativeRenderingForTest(false);
	const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
	const id = blobId(Buffer.from(image, "base64"));
	const embed = signal<Embed | undefined>({
		kind: "img",
		src: `data:image/png;base64,${image}`,
		label: "image",
	});
	const show = signal(true);
	const fixture = createRoot(dispose => ({
		dispose,
		node: (
			<col>
				<EmbedFigure embed={embed} showImages={show} cell={cell} />
			</col>
		),
	}));
	try {
		show.set(false);
		await figureWorkSettled();
		expect(getBlob(id)).toBeUndefined();
	} finally {
		fixture.dispose();
		setNativeRenderingForTest(restore);
	}
});
