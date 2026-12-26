import { useMemo } from "react";
import type { ProjectFileSearchResult } from "../bridge";
import { Icon } from "./Icon";
import { ImagePreview } from "./thread/ImagePreview";
import { draftImagesToContent } from "./session";
import type { DraftFileReference, DraftImageAttachment, DraftTextAttachment } from "./session";
import { formatBytes } from "./panels/file-source";

export type ComposerOpenFile = (target: { path: string; line?: number; endLine?: number }) => void;

export function AttachmentTray({
	references,
	images,
	textFiles,
	onOpenFile,
	onRemoveReference,
	onRemoveImage,
	onRemoveTextFile,
}: {
	references: readonly DraftFileReference[];
	images: readonly DraftImageAttachment[];
	textFiles: readonly DraftTextAttachment[];
	onOpenFile?: ComposerOpenFile;
	onRemoveReference: (id: string) => void;
	onRemoveImage: (id: string) => void;
	onRemoveTextFile: (id: string) => void;
}) {
	if (!references.length && !images.length && !textFiles.length) return null;
	return (
		<div className="composer-attachments" aria-label="待发送附件">
			{references.map(reference => {
				const name = reference.relativePath.split(/[\\/]/u).at(-1) || reference.relativePath;
				const excerpt = reference.selectedText?.replace(/\s+/gu, " ").trim();
				const location =
					reference.line === undefined
						? undefined
						: reference.endLine !== undefined && reference.endLine !== reference.line
							? `L${reference.line}–${reference.endLine}`
							: `L${reference.line}`;
				const preview = excerpt ? excerpt.slice(0, 140) + (excerpt.length > 140 ? "…" : "") : undefined;
				const title = [reference.relativePath, location, preview ? `引用内容：${preview}` : undefined]
					.filter(Boolean)
					.join("\n");
				return (
					<div className="composer-reference" key={reference.id}>
						<button
							type="button"
							className="composer-reference-open"
							aria-label={`打开 ${reference.relativePath}${location ? `，${location}` : ""}`}
							title={title}
							onClick={() =>
								onOpenFile?.({
									path: reference.relativePath,
									line: reference.line,
									endLine: reference.endLine,
								})
							}
						>
							<Icon name={reference.selectedText ? "file-code" : "file"} size={14} />
							<span className="composer-reference-name">{name}</span>
							{location && <small className="composer-reference-location">{location}</small>}
						</button>
						<button
							type="button"
							className="composer-attachment-remove"
							aria-label={`移除引用 ${reference.relativePath}`}
							title="移除引用"
							onClick={() => onRemoveReference(reference.id)}
						>
							<Icon name="x" size={13} />
						</button>
					</div>
				);
			})}
			{images.map(image => (
				<DraftImage key={image.id} image={image} onRemove={() => onRemoveImage(image.id)} />
			))}
			{textFiles.map(file => {
				const preview = file.content.replace(/\s+/gu, " ").trim();
				const previewText = preview ? preview.slice(0, 160) + (preview.length > 160 ? "…" : "") : "空文件";
				return (
					<div
						className="composer-text-file"
						key={file.id}
						title={`${file.name} · ${formatBytes(file.sizeBytes)}\n${previewText}`}
					>
						<Icon name="file-code" size={14} />
						<span className="composer-text-file-name">{file.name}</span>
						<small>{formatBytes(file.sizeBytes)}</small>
						<button
							type="button"
							className="composer-attachment-remove"
							aria-label={`移除文件 ${file.name}`}
							title="移除文件"
							onClick={() => onRemoveTextFile(file.id)}
						>
							<Icon name="x" size={13} />
						</button>
					</div>
				);
			})}
		</div>
	);
}

function DraftImage({ image, onRemove }: { image: DraftImageAttachment; onRemove: () => void }) {
	const src = useMemo(
		() => `data:${image.mimeType};base64,${draftImagesToContent([image])[0]!.data}`,
		[image.bytes, image.mimeType],
	);
	return (
		<div className="composer-image">
			<ImagePreview src={src} alt={image.name} className="composer-image-preview" />
			<span className="composer-image-name" title={image.name}>
				{image.name}
			</span>
			<button
				type="button"
				className="composer-attachment-remove"
				aria-label={`移除图片 ${image.name}`}
				title="移除图片"
				onClick={onRemove}
			>
				<Icon name="x" size={13} />
			</button>
		</div>
	);
}

export function FileSuggestions({
	query,
	results,
	index,
	loading,
	truncated,
	error,
	onChoose,
	onRetry,
}: {
	query: string;
	results: ProjectFileSearchResult[];
	index: number;
	loading: boolean;
	truncated: boolean;
	error?: string;
	onChoose: (file: ProjectFileSearchResult) => void;
	onRetry: () => void;
}) {
	return (
		<div
			id="composer-file-suggestions"
			className="composer-popup composer-list file-popup"
			role="listbox"
			aria-label="当前项目文件"
		>
			{!query && results.length > 0 && (
				<p className="file-popup-note">项目根目录 · 选择文件夹继续，或继续输入路径搜索</p>
			)}
			{results.map((file, i) => (
				<button
					type="button"
					role="option"
					id={`composer-file-option-${i}`}
					key={file.relativePath}
					aria-selected={index === i}
					data-current={index === i}
					onMouseDown={event => event.preventDefault()}
					onClick={() => onChoose(file)}
				>
					<Icon name={file.kind === "directory" ? "folder" : "file"} size={15} />
					<span>
						<b>{file.name}</b>
						{file.relativePath !== file.name && <small>{file.relativePath}</small>}
					</span>
				</button>
			))}
			{loading && (
				<p className="file-popup-note">
					<Icon name="loader" size={13} /> 正在搜索项目文件…
				</p>
			)}
			{!loading && !error && !results.length && (
				<p className="file-popup-note">
					{truncated
						? "搜索范围已达上限，请缩小关键词。"
						: query
							? "没有匹配的项目文件。"
							: "当前项目没有可引用的文件。"}
				</p>
			)}
			{error && (
				<div className="file-popup-error-row">
					<p className="file-popup-note file-popup-error">{error}</p>
					<button type="button" onMouseDown={event => event.preventDefault()} onClick={onRetry}>
						重试
					</button>
				</div>
			)}
			{truncated && results.length > 0 && <p className="file-popup-note">结果已截取，继续输入可缩小范围。</p>}
		</div>
	);
}
