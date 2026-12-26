import { useEffect, useState } from "react";

export function WindowControls() {
	const controls = window.omp.windowControls;
	const [maximized, setMaximized] = useState(false);

	useEffect(() => {
		if (!controls) return;
		let active = true;
		const unsubscribe = controls.onMaximizedChange(setMaximized);
		void controls.isMaximized().then(
			value => {
				if (active) setMaximized(value);
			},
			() => {},
		);
		return () => {
			active = false;
			unsubscribe();
		};
	}, [controls]);

	if (!controls) return null;

	return (
		<div className="desk-window-controls" role="group" aria-label="窗口控制">
			<button
				type="button"
				className="desk-window-control"
				title="最小化"
				aria-label="最小化"
				onClick={() => void controls.minimize().catch(() => {})}
			>
				<svg viewBox="0 0 16 16" aria-hidden="true">
					<path d="M3 11.5h10" />
				</svg>
			</button>
			<button
				type="button"
				className="desk-window-control"
				title={maximized ? "还原窗口" : "最大化窗口"}
				aria-label={maximized ? "还原窗口" : "最大化窗口"}
				aria-pressed={maximized}
				onClick={() => void controls.toggleMaximize().catch(() => {})}
			>
				<svg viewBox="0 0 16 16" aria-hidden="true">
					{maximized ? (
						<path d="M6 6V2.5h7v7H10M3 6h7v7H3z" />
					) : (
						<path d="M3.5 3.5h9v9h-9z" />
					)}
				</svg>
			</button>
			<button
				type="button"
				className="desk-window-control desk-window-close"
				title="关闭窗口"
				aria-label="关闭窗口"
				onClick={() => void controls.close().catch(() => {})}
			>
				<svg viewBox="0 0 16 16" aria-hidden="true">
					<path d="m4 4 8 8m0-8-8 8" />
				</svg>
			</button>
		</div>
	);
}
