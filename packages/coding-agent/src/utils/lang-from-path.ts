import * as path from "node:path";

/**
 * Extension segment → highlight language id (tree-sitter / native highlighter).
 */
const EXTENSION_LANG: Record<string, string> = {
	// TypeScript / JavaScript
	ts: "typescript",
	cts: "typescript",
	mts: "typescript",
	tsx: "tsx",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",

	// Systems
	rs: "rust",
	go: "go",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	cxx: "cpp",
	hh: "cpp",
	hpp: "cpp",
	hxx: "cpp",
	inl: "cpp",
	ipp: "cpp",
	tpp: "cpp",
	cppm: "cpp",
	ixx: "cpp",
	cu: "cpp",
	cuh: "cpp",
	ino: "cpp",
	zig: "zig",

	// Scripting
	py: "python",
	pyi: "python",
	rb: "ruby",
	rbw: "ruby",
	gemspec: "ruby",
	erb: "erb",
	lua: "lua",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	ksh: "bash",
	bats: "bash",
	tmux: "bash",
	cgi: "bash",
	fcgi: "bash",
	command: "bash",
	tool: "bash",
	fish: "fish",
	pl: "perl",
	pm: "perl",
	perl: "perl",
	php: "php",

	// JVM
	java: "java",
	kt: "kotlin",
	ktm: "kotlin",
	kts: "kotlin",
	scala: "scala",
	sc: "scala",
	sbt: "scala",
	groovy: "groovy",
	clj: "clojure",
	cljc: "clojure",
	cljs: "clojure",
	edn: "clojure",
	el: "emacs-lisp",

	// .NET
	cs: "csharp",
	fs: "fsharp",
	vb: "vb",

	// Web
	html: "html",
	htm: "html",
	xhtml: "html",
	css: "css",
	scss: "scss",
	sass: "sass",
	less: "less",
	vue: "vue",
	svelte: "svelte",
	astro: "astro",

	// Data
	json: "json",
	jsonc: "jsonc",
	yaml: "yaml",
	yml: "yaml",
	toml: "toml",
	xml: "xml",
	xsl: "xml",
	xslt: "xml",
	svg: "xml",
	plist: "xml",
	ini: "ini",

	// Docs
	md: "markdown",
	markdown: "markdown",
	mdx: "markdown",
	mdc: "markdown",
	mkd: "markdown",
	mdown: "markdown",
	rst: "restructuredtext",
	adoc: "asciidoc",
	tex: "latex",

	// Other languages
	sql: "sql",
	graphql: "graphql",
	gql: "graphql",
	proto: "protobuf",
	dockerfile: "dockerfile",
	containerfile: "dockerfile",
	tf: "hcl",
	hcl: "hcl",
	tfvars: "hcl",
	nix: "nix",
	ex: "elixir",
	exs: "elixir",
	erl: "erlang",
	hrl: "erlang",
	hs: "haskell",
	ml: "ocaml",
	mli: "ocaml",
	swift: "swift",
	r: "r",
	jl: "julia",
	dart: "dart",
	elm: "elm",
	v: "verilog",
	nim: "nim",
	cr: "crystal",
	d: "d",
	pas: "pascal",
	pp: "pascal",
	lisp: "lisp",
	lsp: "lisp",
	rkt: "racket",
	scm: "scheme",
	ps1: "powershell",
	psm1: "powershell",
	bat: "bat",
	cmd: "bat",
	tla: "tlaplus",
	tlaplus: "tlaplus",
	m: "objc",
	mm: "objc",
	sol: "solidity",
	odin: "odin",
	star: "starlark",
	bzl: "starlark",
	sv: "verilog",
	svh: "verilog",
	vh: "verilog",
	vim: "vim",
	ipynb: "ipynb",
	hbs: "handlebars",
	hsb: "handlebars",
	handlebars: "handlebars",
	diff: "diff",
	patch: "diff",
	makefile: "make",
	mk: "make",
	mak: "make",
	cmake: "cmake",
	justfile: "just",
	txt: "text",
	text: "text",
	log: "log",
	csv: "csv",
	tsv: "tsv",
	cfg: "conf",
	conf: "conf",
	config: "conf",
	properties: "conf",
	env: "env",
	gitignore: "conf",
	gitattributes: "conf",
	gitmodules: "conf",
	editorconfig: "conf",
	npmrc: "conf",
	prettierrc: "conf",
	eslintrc: "conf",
	prettierignore: "conf",
	eslintignore: "conf",
};

/** Final segment after the last `.` in the full path (prior theme behavior). */
function themeExtensionKey(filePath: string): string {
	const extBeg = filePath.lastIndexOf(".");
	return extBeg !== -1 ? filePath.slice(extBeg + 1).toLowerCase() : filePath.toLowerCase();
}

/**
 * Language id for syntax highlighting and UI (icons, read tool), or undefined if unknown.
 */
export function getLanguageFromPath(filePath: string): string | undefined {
	const baseName = path.basename(filePath).toLowerCase();
	if (baseName.startsWith(".env.")) return "env";
	if (baseName === "dockerfile" || baseName.startsWith("dockerfile.") || baseName === "containerfile") {
		return "dockerfile";
	}
	if (baseName === ".emacs") return "emacs-lisp";
	if (baseName === "justfile") return "just";
	if (baseName === "cmakelists.txt") return "cmake";

	const language = EXTENSION_LANG[themeExtensionKey(filePath)];
	if (language) return language;

	return undefined;
}

export function isMarkdownPath(filePath: string): boolean {
	return getLanguageFromPath(filePath) === "markdown";
}
