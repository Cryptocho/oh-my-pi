import { Icon } from "../Icon";
import "./command-result.css";

export function CommandResult({ text, onClose }: { text: string; onClose: () => void }) {
	if (!text) return null;
	return (
		<section className="command-result" aria-label="命令结果" aria-live="polite">
			<header>
				<Icon name="command" size={15} />
				<strong>命令结果</strong>
				<button type="button" className="ui-icon-btn" aria-label="关闭命令结果" onClick={onClose}>
					<Icon name="x" size={14} />
				</button>
			</header>
			<pre>{text}</pre>
		</section>
	);
}
