// OmpTitle contains the Codicons set and the Nerd Font status glyphs used by OMP.
const glyphs = {
	folder: "\uea83",
	"folder-open": "\ueaf7",
	file: "\uea7b",
	"file-code": "\ueae9",
	"file-markdown": "\ueb1d",
	files: "\ueaf0",
	"chevron-right": "\ueab6",
	"chevron-left": "\ueab5",
	"chevron-down": "\ueab4",
	"chevron-up": "\ueab7",
	"arrow-up": "\ueaa1",
	"arrow-down": "\uea9a",
	home: "\ueb06",
	computer: "\uf109",
	monitor: "\uf108",
	link: "\ueb15",
	lock: "\uea75",
	unlock: "\ueb74",
	key: "\ueb11",
	plus: "\uea60",
	refresh: "\ueb37",
	check: "\ueab2",
	alert: "\uea6c",
	chart: "\ueb03",
	clock: "\uf017",
	calendar: "\ueab0",
	settings: "\ueaf8",
	power: "\uf011",
	tray: "\ueb09",
	archive: "\uf187",
	eye: "\uea70",
	"external-link": "\ueb14",
	copy: "\uebcc",
	terminal: "\uea85",
	search: "\uea6d",
	edit: "\uea73",
	x: "\uea76",
	loader: "\ueb19",
	wrench: "\ueb6d",
	chat: "\uea6b",
	history: "\uea82",
	remote: "\ueb3a",
	devices: "\ueb39",
	sidebar: "\uebf3",
	activity: "\ueb31",
	quota: "\uebe4",
	model: "\uec19",
	brain: "\uee9c",
	tokens: "\u{f10f2}",
	speed: "\uf0e4",
	context: "\uebd2",
	branch: "\uea68",
	diff: "\ueae1",
	fast: "\uea86",
	cost: "\ueac9",
	shield: "\ueb53",
	agents: "\uea7e",
	todo: "\ueab3",
	circle: "\ueabc",
	dot: "\uea71",
	stop: "\u{f04db}",
	pause: "\uead1",
	question: "\ueb32",
	ban: "\ueabd",
	more: "\uea7c",
	command: "\u{f0fe0}",
	lightbulb: "\uea61",
	queue: "\ueb16",
} as const;

export type IconName = keyof typeof glyphs;

interface IconProps {
	name: IconName;
	size?: number;
	className?: string;
	title?: string;
}

export function Icon({ name, size = 16, className = "", title }: IconProps) {
	return (
		<span
			className={`ui-icon ${name === "loader" ? "ui-spinner" : ""} ${className}`}
			style={{ fontSize: size }}
			title={title}
			aria-hidden="true"
		>
			{glyphs[name]}
		</span>
	);
}
