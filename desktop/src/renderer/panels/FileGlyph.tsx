import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import symbols from "../../../../packages/tui/src/theme/data/symbols.json" with { type: "json" };

type Glyph = readonly [icon: string, color: string];

// Use the TUI's Nerd Font data without importing its terminal theme or logger.
const languages: Record<string, string> = symbols.languages;
const nerd: Record<string, string> = symbols.presets.nerd;
const colors: Record<string, string> = {
	typescript: "#6cb6ff",
	javascript: "#eed49f",
	python: "#8aadf4",
	rust: "#f5a97f",
	go: "#7dc4e4",
	java: "#f5a97f",
	c: "#8aadf4",
	cpp: "#8aadf4",
	csharp: "#c6a0f6",
	kotlin: "#c6a0f6",
	shell: "#a6da95",
	html: "#f5a97f",
	css: "#8aadf4",
	json: "#eed49f",
	yaml: "#ed8796",
	markdown: "#91d7e3",
	sql: "#7dc4e4",
	docker: "#7dc4e4",
	toml: "#f5a97f",
	image: "#c6a0f6",
	pdf: "#ed8796",
	archive: "#eed49f",
};

const folders: Record<string, Glyph> = {
	src: ["\u{f0d09}", "#a6da95"],
	packages: ["\u{f0253}", "#7dc4e4"],
	crates: ["\u{f0253}", "#f5a97f"],
	lib: ["\u{f0253}", "#8aadf4"],
	components: ["\u{f0253}", "#91d7e3"],
	apps: ["\u{f0253}", "#ed8796"],
	assets: ["\u{f024f}", "#c6a0f6"],
	images: ["\u{f024f}", "#c6a0f6"],
	docs: ["\u{f0c82}", "#7dc4e4"],
	scripts: ["\u{f19fc}", "#eed49f"],
	utils: ["\u{f19fc}", "#a6da95"],
	config: ["\u{f107f}", "#eed49f"],
	".config": ["\u{f107f}", "#eed49f"],
	test: ["\u{f197e}", "#a6da95"],
	tests: ["\u{f197e}", "#a6da95"],
	__tests__: ["\u{f197e}", "#a6da95"],
	".git": ["\u{f0d0b}", "#f5a97f"],
	".github": ["\u{f0870}", "#b7bdf8"],
	node_modules: ["\u{f024d}", "#94a88d"],
	dist: ["\u{f024d}", "#a5adcb"],
	target: ["\u{f024d}", "#a5adcb"],
};

function fileGlyph(name: string): Glyph {
	if (name.startsWith(".git")) return ["\ue702", "#f5a97f"];
	if (name.startsWith("license")) return ["\uf24e", "#eed49f"];
	if (name === "package.json") return ["\ue719", "#a6da95"];
	if (name === "bun.lock" || name === "bunfig.toml") return ["\ue76f", "#f4dbd6"];
	if (name === "cargo.toml") return ["\ue7a8", "#f5a97f"];
	const ext = name.slice(name.lastIndexOf(".") + 1);
	if (ext === "lock") return ["\ue672", "#a5adcb"];
	if (ext === "tsx" || ext === "jsx") return ["\ue7ba", "#77d6f5"];
	if (ext === "dart") return ["\ue798", "#7dc4e4"];
	if (ext === "vue") return ["\ue8dc", "#a6da95"];
	if (ext === "svelte") return ["\ue8b7", "#f5a97f"];
	const language = Object.hasOwn(languages, ext) ? ext : languageFromPath(name);
	const key = language === "jsonc" ? "json" : language && languages[language];
	if (!key) return ["\uea7b", "var(--dim)"];
	return [nerd[`lang.${key}`], colors[key] ?? "var(--muted)"];
}

export function FileGlyph({ path, directory, expanded }: { path: string; directory?: boolean; expanded?: boolean }) {
	const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
	const [icon, color] = !directory
		? fileGlyph(name)
		: Object.hasOwn(folders, name)
			? folders[name]
			: expanded
				? ["\uf07c", "#b8c1d6"]
				: ["\uf07b", "#939fba"];
	return (
		<span className="ui-icon" aria-hidden="true" style={{ color, fontSize: 17 }}>
			{icon}
		</span>
	);
}
