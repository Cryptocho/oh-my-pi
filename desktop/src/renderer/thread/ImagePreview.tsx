import { useEffect, useRef, useState } from "react";
import { Icon } from "../Icon";

export function ImagePreview({ src, alt, className = "" }: { src: string; alt: string; className?: string }) {
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const closeRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setOpen(false);
			}
		};
		document.addEventListener("keydown", onKeyDown);
		closeRef.current?.focus();
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			triggerRef.current?.focus();
		};
	}, [open]);

	return (
		<div className={`thread-image-preview ${className}`}>
			<button
				ref={triggerRef}
				className="thread-image-preview-trigger"
				onClick={() => setOpen(true)}
				aria-label={`预览图片：${alt}`}
				aria-haspopup="dialog"
			>
				<img src={src} alt={alt} loading="lazy" />
			</button>
			{open && (
				<div
					className="thread-image-preview-overlay"
					role="dialog"
					aria-modal="true"
					aria-label={`图片预览：${alt}`}
					onKeyDown={event => {
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							setOpen(false);
						}
					}}
					onClick={event => {
						if (event.target === event.currentTarget) setOpen(false);
					}}
				>
					<button
						ref={closeRef}
						className="thread-image-preview-close"
						onClick={() => setOpen(false)}
						aria-label="关闭图片预览"
					>
						<Icon name="x" size={18} />
					</button>
					<img className="thread-image-preview-full" src={src} alt={alt} />
				</div>
			)}
		</div>
	);
}
