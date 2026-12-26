import * as fs from "node:fs/promises";
import * as path from "node:path";

const desktopRoot = import.meta.dir;
const sourceRoot = path.join(desktopRoot, "src");
const rendererRoot = path.join(sourceRoot, "renderer");
const outputRoot = path.join(desktopRoot, "dist");
const rendererOutput = path.join(outputRoot, "renderer");

await fs.rm(outputRoot, { recursive: true, force: true });
await fs.mkdir(rendererOutput, { recursive: true });

await build({
	entrypoints: [path.join(sourceRoot, "main.ts")],
	root: sourceRoot,
	outdir: outputRoot,
	target: "node",
	format: "cjs",
	development: false,
	minify: true,
	external: ["electron"],
	naming: { entry: "main.cjs" },
});

await build({
	entrypoints: [path.join(sourceRoot, "preload.ts")],
	root: sourceRoot,
	outdir: outputRoot,
	target: "node",
	format: "cjs",
	development: false,
	minify: true,
	external: ["electron"],
	naming: { entry: "preload.cjs" },
});

await build({
	entrypoints: [path.join(rendererRoot, "index.tsx")],
	root: rendererRoot,
	outdir: rendererOutput,
	target: "browser",
	format: "esm",
	splitting: false,
	development: false,
	minify: true,
	naming: { entry: "main.[ext]" },
});

await build({
	entrypoints: [path.join(rendererRoot, "thread", "markdown.worker.ts")],
	root: rendererRoot,
	outdir: rendererOutput,
	target: "browser",
	format: "esm",
	development: false,
	minify: true,
	naming: { entry: "[name].js" },
});

await fs.copyFile(path.join(rendererRoot, "index.html"), path.join(rendererOutput, "index.html"));
await fs.mkdir(path.join(rendererOutput, "assets", "white-dragon"), { recursive: true });
await fs.mkdir(path.join(rendererOutput, "assets", "fonts"), { recursive: true });
for (const state of ["sit", "sleep", "work"]) {
	await fs.copyFile(
		path.join(desktopRoot, "assets", "white-dragon", `${state}.png`),
		path.join(rendererOutput, "assets", "white-dragon", `${state}.png`),
	);
}
await fs.copyFile(
	path.join(desktopRoot, "..", "mobile", "assets", "fonts", "OmpTitle.ttf"),
	path.join(rendererOutput, "assets", "fonts", "OmpTitle.ttf"),
);
await fs.copyFile(
	path.join(desktopRoot, "..", "mobile", "assets", "fonts", "OmpTitle-LICENSE.txt"),
	path.join(rendererOutput, "assets", "fonts", "OmpTitle-LICENSE.txt"),
);
await fs.copyFile(
	path.join(desktopRoot, "..", "mobile", "assets", "fonts", "OmpSymbols-LICENSE.txt"),
	path.join(rendererOutput, "assets", "fonts", "OmpSymbols-LICENSE.txt"),
);
await fs.copyFile(
	path.join(desktopRoot, "assets", "LICENSES.md"),
	path.join(rendererOutput, "assets", "LICENSES.md"),
);
await fs.copyFile(
	path.join(desktopRoot, "assets", "tray-icon.png"),
	path.join(rendererOutput, "assets", "tray-icon.png"),
);

async function build(config: Bun.BuildConfig): Promise<void> {
	const result = await Bun.build(config);
	if (result.success) return;
	const errors = result.logs.map(log => log.message).join("\n");
	throw new Error(`Bun build failed:\n${errors}`);
}
