import { useState } from "react";
import { Icon } from "../Icon";

const COLLAPSED_LINES = 16;

export function CodeFence({
	code,
	language,
	highlighted,
	lines: lineCount,
}: {
	code: string;
	language: string;
	highlighted: string;
	lines: number;
}) {
	const [expanded, setExpanded] = useState(false);
	const [copied, setCopied] = useState(false);
	const folded = lineCount > COLLAPSED_LINES && !expanded;

	async function copyCode() {
		try {
			await navigator.clipboard.writeText(code);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1400);
		} catch {
			setCopied(false);
		}
	}

	return (
		<section className={`thread-code${folded ? " is-folded" : ""}`}>
			<header className="thread-code-head">
				<span className="thread-code-language">{language || "code"}</span>
				<div className="thread-code-actions">
					{lineCount > COLLAPSED_LINES && (
						<button className="ui-icon-btn" onClick={() => setExpanded(value => !value)} aria-label={expanded ? "折叠代码" : "展开代码"}>
							<Icon name={expanded ? "chevron-up" : "chevron-down"} size={14} />
						</button>
					)}
					<button className="ui-icon-btn thread-copy" onClick={copyCode} aria-label={copied ? "已复制代码" : "复制代码"} title={copied ? "已复制" : "复制代码"}>
						<Icon name={copied ? "check" : "copy"} size={14} />
					</button>
				</div>
			</header>
			<pre className="thread-code-body" aria-label={`代码块 ${language || "代码"}`}>
				<code dangerouslySetInnerHTML={{ __html: highlighted }} />
			</pre>
			{folded && (
				<div className="thread-code-fade">
					<button className="thread-code-expand" onClick={() => setExpanded(true)}>
						显示全部 {lineCount} 行
						<Icon name="chevron-down" size={13} />
					</button>
				</div>
			)}
		</section>
	);
}
