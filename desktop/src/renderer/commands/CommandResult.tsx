import { Icon } from "../Icon";
import "./command-result.css";

export function CommandResult({ text, onClose }: { text: string; onClose: () => void }) {
	if (!text) return null;
	const compact = !text.trim().includes("\n") && text.length < 90;
	return (
		<section className={`command-result${compact ? " is-compact" : ""}`} aria-label="命令结果" aria-live="polite">
			<header>
				<Icon name="terminal" size={15} />
				{compact ? <span>{text}</span> : <strong>命令输出</strong>}
				<button type="button" className="ui-icon-btn" aria-label="关闭命令结果" onClick={onClose}>
					<Icon name="x" size={14} />
				</button>
			</header>
			{!compact && <pre>{text}</pre>}
		</section>
	);
}
