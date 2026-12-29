import {
	type ClipboardEvent,
	type DragEvent,
	type KeyboardEvent,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { ImportedDesktopFile, ProjectBridge, ProjectFileSearchResult } from "../bridge";
import { Brand } from "./Brand";
import { Activity, ActivitySummary, type ActivityView } from "./Activity";
import { revealInsertion, useFirstSend, useReveal, useWorkFeedback } from "./motion";
import { isLive, type WorkPhase } from "./work-state";
import { Icon } from "./Icon";
import { Metrics, WorkStatus } from "./Metrics";
import { sessionMetrics } from "./session-metrics";
import { Questions } from "./Questions";
import { AttachmentTray, FileSuggestions, type ComposerOpenFile } from "./ComposerAttachments";
import { draftImagesToContent, fileReferenceToken, formatDraftMessage, sessionDraftKey } from "./session";
import type { DraftSnapshot, DraftStore, SessionCommandAPI, SessionConnection, SessionSnapshot } from "./session";
import { type AtMentionRange, fileReferencePrefix, findAtMention, moveInputHistory } from "./composer-input";
import type { CommandDeckProps, DesktopCommand } from "./commands/catalog";
import {
	commandArguments,
	type CommandOption,
	inlineSuggestions,
	isSessionPicker,
	slashInput,
} from "./commands/command-search";
import { CommandHint, CommandList, useCommandList } from "./commands/CommandList";
import { CommandPalette } from "./commands/CommandPalette";
import { insertFileReferenceAt, PROJECT_FILE_REFERENCE_MIME, readDraggedFileReference } from "./panels/file-reference";
import "./composer.css";

const effortLabels: Record<string, string> = {
	inherit: "跟随",
	off: "关闭",
	auto: "自动",
	minimal: "极低",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "极高",
	max: "最高",
	persistent: "持续",
};

interface ComposerProps {
	connection: SessionConnection;
	snapshot: SessionSnapshot;
	start: boolean;
	resume?: { title: string; open: () => void };
	drafts: DraftStore;
	projects: ProjectBridge;
	editorRef: RefObject<HTMLTextAreaElement | null>;
	commandDeck: CommandDeckProps;
	onOpenCommands: () => void;
	openPicker?: "model" | "effort";
	onPickerOpened: () => void;
	onOpenFile?: ComposerOpenFile;
	isInspecting: boolean;
	hasMessages: boolean;
	phase: WorkPhase;
	running: boolean;
	activity?: { view: ActivityView; open: boolean; onToggle: () => void };
	onEscape?: () => boolean;
	report: (message: string) => void;
}

function Dragon({ running, asking, draft }: { running: boolean; asking: boolean; draft: string }) {
	const [asleep, setAsleep] = useState(false);
	useEffect(() => {
		setAsleep(false);
		if (running || asking) return;
		const timer = window.setTimeout(() => setAsleep(true), 60_000);
		return () => window.clearTimeout(timer);
	}, [running, asking, draft]);
	const pose = asking ? "sit" : running ? "work" : asleep ? "sleep" : "sit";
	return <img className="composer-dragon" draggable={false} src={`./assets/white-dragon/${pose}.png`} alt="" />;
}

function Models({ snapshot, onPick }: { snapshot: SessionSnapshot; onPick: (provider: string, id: string) => void }) {
	const [filter, setFilter] = useState("");
	const [cursor, setCursor] = useState(0);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => input.current?.focus(), []);
	useEffect(() => {
		input.current
			?.closest(".model-popup")
			?.querySelector("[data-current=true]")
			?.scrollIntoView({ block: "nearest" });
	}, [cursor]);
	const active =
		snapshot.kind === "local"
			? `${snapshot.state.model?.provider}/${snapshot.state.model?.id}`
			: snapshot.status.model;
	const models =
		snapshot.kind === "local"
			? snapshot.models
			: (snapshot.models ?? []).map(value => {
					const slash = value.indexOf("/");
					return { provider: slash < 0 ? "" : value.slice(0, slash), id: value.slice(slash + 1), name: value };
				});
	const query = filter.trim().toLowerCase();
	const shown = models
		.filter(model => `${model.provider}/${model.id} ${model.name}`.toLowerCase().includes(query))
		.slice(0, 100);
	return (
		<div className="composer-popup model-popup">
			<label>
				<Icon name="search" />
				<input
					type="search"
					ref={input}
					aria-label="搜索模型"
					placeholder="搜索模型或提供方"
					value={filter}
					onChange={event => {
						setCursor(0);
						setFilter(event.target.value);
					}}
					onKeyDown={event => {
						if (event.nativeEvent.isComposing || event.keyCode === 229 || !shown.length) return;
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							event.preventDefault();
							setCursor((cursor + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
						}
						const current = shown[cursor];
						if (event.key === "Enter" && current) onPick(current.provider, current.id);
					}}
				/>
			</label>
			<div className="composer-list">
				{shown.map((model, i) => {
					const key = `${model.provider}/${model.id}`;
					return (
						<button
							key={key}
							type="button"
							aria-pressed={active === key}
							data-current={cursor === i}
							onClick={() => onPick(model.provider, model.id)}
						>
							<span>
								{model.name || model.id}
								<small>{key}</small>
							</span>
							{active === key && <Icon name="check" />}
						</button>
					);
				})}
				{!shown.length && <p>没有匹配的模型</p>}
			</div>
		</div>
	);
}

function inputHistory(connection: SessionConnection) {
	const id = connection.descriptor.id;
	const messages: string[] = [];
	for (const key of connection.transcript.getMessageIds(id)) {
		const message = connection.transcript.getMessage(id, key)?.message;
		if (!message) continue;
		if ("role" in message && message.role === "user") {
			const text =
				typeof message.content === "string"
					? message.content
					: message.content.map(part => (part.type === "text" ? part.text : "")).join("");
			if (text) messages.push(text);
		} else if ("kind" in message && message.kind === "user") messages.push(message.editableText ?? message.text);
	}
	return messages;
}

type Popup = "model" | "effort" | "metrics" | "command";

function addImportedFiles(
	drafts: DraftStore,
	sessionId: string,
	projectId: string | undefined,
	files: ImportedDesktopFile[],
): void {
	const textFiles = files.filter(
		(file): file is Extract<ImportedDesktopFile, { kind: "text" }> => file.kind === "text",
	);
	if (textFiles.length > 0) {
		drafts.addTextFiles(
			sessionId,
			textFiles.map(file => ({ name: file.name, content: file.content, sizeBytes: file.sizeBytes })),
		);
	}
	for (const file of files) {
		if (file.kind === "reference") {
			if (!projectId) throw new Error("远程会话不能引用本机项目路径，请选择或拖入文件内容。");
			drafts.addReference(sessionId, file.target);
		} else if (file.kind === "image") {
			drafts.addImage(sessionId, {
				id: crypto.randomUUID(),
				name: file.name,
				mimeType: file.mimeType,
				bytes: file.bytes,
			});
		}
	}
}

export function Composer({
	connection,
	snapshot,
	start,
	resume,
	drafts,
	projects,
	editorRef,
	commandDeck,
	onOpenCommands,
	openPicker,
	onPickerOpened,
	onOpenFile,
	isInspecting,
	hasMessages,
	phase,
	running,
	activity,
	onEscape,
	report,
}: ComposerProps) {
	const { descriptor, commands } = connection;
	const { modelFamily } = descriptor;
	const draftId = sessionDraftKey(descriptor);
	const local = snapshot.kind === "local";
	const ask = descriptor.connected ? snapshot.asks[0] : undefined;
	const readOnly =
		!descriptor.connected ||
		(local && snapshot.sessionSwitching === true) ||
		(!local && snapshot.rights.mode === "read");
	const projectId = local ? descriptor.projectId : undefined;
	const box = useRef<HTMLDivElement>(null);
	const [draftState, setDraftState] = useState<DraftSnapshot>(() => drafts.getSnapshot(draftId));
	const [busy, setBusy] = useState(false);
	const [attachmentBusy, setAttachmentBusy] = useState(false);
	const [draggingFiles, setDraggingFiles] = useState(false);
	const [draggingProjectReference, setDraggingProjectReference] = useState(false);
	const dropOverlay = useReveal<HTMLDivElement>(draggingFiles || draggingProjectReference || null);
	const firstSend = useFirstSend(box, start, isInspecting || !!ask, hasMessages);
	const [popup, setPopup] = useState<Popup>();
	const [review, setReview] = useState<{ command: DesktopCommand; args: string; sent: DraftSnapshot }>();
	const [mention, setMention] = useState(() => findAtMention(drafts.get(draftId), drafts.get(draftId).length));
	const [fileResults, setFileResults] = useState<ProjectFileSearchResult[]>([]);
	const [fileSearchLoading, setFileSearchLoading] = useState(false);
	const [fileSearchTruncated, setFileSearchTruncated] = useState(false);
	const [fileSearchError, setFileSearchError] = useState<string>();
	const [fileIndex, setFileIndex] = useState(0);
	const [searchRetry, setSearchRetry] = useState(0);
	const [fileSearchKey, setFileSearchKey] = useState("");
	const history = useRef<{ items: string[]; index: number } | null>(null);
	const searchVersion = useRef(0);
	const sendVersion = useRef(0);
	const attachmentVersion = useRef(0);
	const mounted = useRef(false);
	const lastDraftText = useRef(draftState.text);
	const composing = useRef(false);
	const activeMention = projectId && !readOnly && !ask ? mention : null;
	const activeSearchKey =
		activeMention && projectId ? JSON.stringify([draftId, projectId, activeMention.start, activeMention.query]) : "";
	const shownFileResults = fileSearchKey === activeSearchKey ? fileResults : [];
	const shownSearchLoading = fileSearchKey === activeSearchKey && fileSearchLoading;
	const shownSearchTruncated = fileSearchKey === activeSearchKey && fileSearchTruncated;
	const shownSearchError = fileSearchKey === activeSearchKey ? fileSearchError : undefined;
	const draft = draftState.text;
	const references = draftState.references;
	const images = draftState.images;
	const textFiles = draftState.textFiles;
	const dragon = modelFamily === "gpt" || modelFamily === "chatgpt";
	const metrics = sessionMetrics(snapshot);
	useWorkFeedback(box, descriptor.connected, {
		view: activity?.view,
		context: metrics.context,
		compacting: local && snapshot.state.isCompacting,
		compactions: local ? (snapshot.completedCompactions ?? 0) : 0,
	});
	const status = <WorkStatus snapshot={snapshot} metrics={metrics} phase={phase} compact={!!activity} />;
	const model = local
		? snapshot.state.model?.name || snapshot.state.model?.id
		: snapshot.status.model?.split("/").at(-1);
	const modelId =
		local && snapshot.state.model
			? `${snapshot.state.model.provider}/${snapshot.state.model.id}`
			: !local
				? snapshot.status.model
				: undefined;
	const needsModel = local && !readOnly && !snapshot.state.model;
	const unavailable = needsModel && !snapshot.models.length;
	const effort = local
		? (snapshot.state.configuredThinkingLevel ?? snapshot.state.thinkingLevel)
		: snapshot.status.effort;
	const fastModeActive = local ? snapshot.state.fastModeActive : snapshot.fastModeActive === true;
	const efforts = local ? (snapshot.state.thinkingLevels ?? snapshot.thinkingLevels) : (snapshot.efforts ?? []);
	const queue = local ? snapshot.state.queuedMessages : undefined;
	const hasAttachments = references.length > 0 || images.length > 0 || textFiles.length > 0;
	const slash = slashInput(commandDeck.commands, draft, running);
	const command = slash?.command;
	const unavailableReason = command?.disabled ?? slash?.blocked;
	const suggestions =
		slash && popup === "command" && !activeMention && !ask && !readOnly
			? inlineSuggestions(commandDeck.commands, draft, slash)
			: undefined;
	const menu = useCommandList(suggestions?.options ?? [], !!suggestions?.selectFirst);
	const { choice } = menu;
	const selectedCommand = choice && "source" in choice ? choice : suggestions?.parent;
	const completing = choice && choice !== command && choice !== suggestions?.current;
	const canSend =
		!readOnly &&
		!ask &&
		!busy &&
		!attachmentBusy &&
		(!!draft.trim() || hasAttachments) &&
		(slash ? !!command && !unavailableReason && !hasAttachments : !needsModel);

	const popupVisible = !!activeMention || !!popup;
	useLayoutEffect(() => {
		const root = box.current;
		const frame = root?.querySelector(".composer-frame");
		if (!root || !frame || !popupVisible) return;
		// A centred composer leaves less space for popups as a multi-line draft grows.
		const place = () => {
			const top = (start ? frame : root).getBoundingClientRect().top;
			root.style.setProperty("--popup-room", `${Math.max(0, Math.floor(top) - 16)}px`);
		};
		place();
		const observer = new ResizeObserver(place);
		observer.observe(root);
		window.addEventListener("resize", place);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", place);
		};
	}, [start, popupVisible]);

	useEffect(() => {
		box.current?.querySelector(`#composer-file-option-${fileIndex}`)?.scrollIntoView({ block: "nearest" });
	}, [fileIndex, shownFileResults.length]);
	useEffect(() => {
		setPopup(undefined);
		if (ask || readOnly) {
			setReview(undefined);
			setMentionRange(null);
			setDraggingFiles(false);
			setDraggingProjectReference(false);
		}
		if (!ask && !readOnly) editorRef.current?.focus();
	}, [!!ask, readOnly]);
	useEffect(() => {
		if (!openPicker) return;
		if (!ask && !readOnly) {
			setMentionRange(null);
			setPopup(openPicker);
		}
		onPickerOpened();
	}, [openPicker, onPickerOpened, ask, readOnly]);
	useEffect(() => {
		if (popup !== "effort") return;
		const list = box.current?.querySelector(".effort-popup");
		(list?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? list?.querySelector("button"))?.focus();
	}, [popup]);
	useLayoutEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	function isCurrentComposer() {
		const current = connection.getSnapshot();
		return (
			mounted.current &&
			sessionDraftKey(connection.descriptor) === draftId &&
			!(current?.kind === "local" && current.sessionSwitching)
		);
	}
	useEffect(
		() =>
			drafts.subscribe(draftId, state => {
				const changedText = lastDraftText.current !== state.text;
				lastDraftText.current = state.text;
				setDraftState(state);
				setReview(undefined);
				if (changedText) {
					history.current = null;
					setPopup(current => (current === "command" ? undefined : current));
					setMentionRange(findAtMention(state.text, editorRef.current?.selectionStart ?? state.text.length));
				}
			}),
		[drafts, editorRef, draftId],
	);
	useEffect(
		() =>
			connection.subscribe(event => {
				if (event.type !== "extension.request" || event.request.method !== "set_editor_text") return;
				const sessionId = event.request.sessionId;
				if (sessionId === undefined) {
					if (!isCurrentComposer()) return;
					update(event.request.text);
					editorRef.current?.focus();
					return;
				}
				const targetDraftId = sessionDraftKey({ ...descriptor, sessionId });
				drafts.setText(targetDraftId, event.request.text);
				if (targetDraftId !== draftId || !isCurrentComposer()) return;
				update(event.request.text);
				editorRef.current?.focus();
			}),
		[connection, drafts, draftId],
	);
	useEffect(() => {
		const version = ++searchVersion.current;
		if (!activeMention || !projectId || readOnly || ask) {
			setFileSearchKey("");
			setFileResults([]);
			setFileSearchLoading(false);
			setFileSearchTruncated(false);
			setFileSearchError(undefined);
			return;
		}
		const searchKey = JSON.stringify([draftId, projectId, activeMention.start, activeMention.query]);
		setFileSearchKey(searchKey);
		setFileResults([]);
		setFileSearchLoading(true);
		setFileSearchTruncated(false);
		setFileSearchError(undefined);
		const timer = window.setTimeout(() => {
			void projects
				.searchFiles(projectId, activeMention.query)
				.then(page => {
					if (searchVersion.current !== version) return;
					setFileSearchKey(searchKey);
					setFileResults(page.results);
					setFileSearchTruncated(page.truncated);
					setFileSearchError(undefined);
				})
				.catch(error => {
					if (searchVersion.current !== version) return;
					setFileSearchKey(searchKey);
					setFileResults([]);
					setFileSearchError(error instanceof Error ? error.message : "项目文件搜索失败。");
				})
				.finally(() => {
					if (searchVersion.current === version) setFileSearchLoading(false);
				});
		}, 100);
		return () => window.clearTimeout(timer);
	}, [ask, activeMention?.query, activeMention?.start, draftId, projectId, projects, readOnly, searchRetry]);
	useEffect(() => {
		if (!popup && !activeMention) return;
		function dismiss(event: PointerEvent) {
			if (event.target instanceof Node && !box.current?.contains(event.target)) {
				setPopup(undefined);
				setMentionRange(null);
			}
		}
		document.addEventListener("pointerdown", dismiss);
		return () => document.removeEventListener("pointerdown", dismiss);
	}, [popup, activeMention]);

	function setMentionRange(range: AtMentionRange | null) {
		setMention(range);
		setFileIndex(0);
	}
	function update(text: string, caret = text.length) {
		lastDraftText.current = text;
		drafts.setText(draftId, text);
		setDraftState(drafts.getSnapshot(draftId));
		setMentionRange(findAtMention(text, caret, activeMention));
		history.current = null;
		menu.reset();
		setPopup(
			text.startsWith("/") && !text.includes("\n") && slashInput(commandDeck.commands, text, running)
				? "command"
				: undefined,
		);
	}
	function insertCommand(item: CommandOption) {
		if ("source" in item && item.disabled) return;
		editorRef.current?.focus();
		const prefix = "source" in item ? "/" : `/${slash?.name} `;
		update(`${prefix}${item.name} `);
	}
	function startReference() {
		const editor = editorRef.current;
		if (!editor || readOnly || composing.current) return;
		const at = editor.selectionEnd;
		editor.focus();
		editor.setSelectionRange(at, at);
		setPopup(undefined);
		setMentionRange(findAtMention(draft, at) ?? { start: at, end: at, query: "", suffixLength: draft.length - at });
	}
	async function action(run: () => Promise<unknown>) {
		if (!isCurrentComposer()) return;
		setPopup(undefined);
		editorRef.current?.focus();
		try {
			await run();
		} catch (error) {
			if (isCurrentComposer()) report(error instanceof Error ? error.message : String(error));
		}
	}
	async function importFiles(files: File[]) {
		if (!files.length || attachmentBusy) return;
		const sessionId = draftId;
		const version = ++attachmentVersion.current;
		setAttachmentBusy(true);
		try {
			const imported = await projects.importDropped(projectId, files);
			if (!isCurrentComposer() || attachmentVersion.current !== version) return;
			addImportedFiles(drafts, sessionId, projectId, imported);
			editorRef.current?.focus();
		} catch (error) {
			if (isCurrentComposer() && attachmentVersion.current === version) {
				report(error instanceof Error ? error.message : "读取所选文件失败。");
				editorRef.current?.focus();
			}
		} finally {
			if (isCurrentComposer() && attachmentVersion.current === version) setAttachmentBusy(false);
		}
	}
	async function chooseFiles() {
		if (readOnly || ask || attachmentBusy) return;
		const sessionId = draftId;
		const version = ++attachmentVersion.current;
		setAttachmentBusy(true);
		try {
			const imported = await projects.chooseFiles(projectId);
			if (!isCurrentComposer() || attachmentVersion.current !== version) return;
			if (!imported.length) {
				editorRef.current?.focus();
				return;
			}
			addImportedFiles(drafts, sessionId, projectId, imported);
			editorRef.current?.focus();
		} catch (error) {
			if (isCurrentComposer() && attachmentVersion.current === version) {
				report(error instanceof Error ? error.message : "读取所选文件失败。");
				editorRef.current?.focus();
			}
		} finally {
			if (isCurrentComposer() && attachmentVersion.current === version) setAttachmentBusy(false);
		}
	}
	async function importClipboardImage() {
		if (readOnly || ask || attachmentBusy) return;
		const sessionId = draftId;
		const version = ++attachmentVersion.current;
		setAttachmentBusy(true);
		try {
			const image = await projects.importClipboardImage(projectId);
			if (!isCurrentComposer() || attachmentVersion.current !== version) return;
			if (image?.kind === "image") addImportedFiles(drafts, sessionId, projectId, [image]);
			else if (image) throw new Error("剪贴板返回了不支持的附件类型。");
			if (image) editorRef.current?.focus();
		} catch (error) {
			if (isCurrentComposer() && attachmentVersion.current === version) {
				report(error instanceof Error ? error.message : "读取剪贴板图片失败。");
				editorRef.current?.focus();
			}
		} finally {
			if (isCurrentComposer() && attachmentVersion.current === version) setAttachmentBusy(false);
		}
	}
	async function chooseFile(result: ProjectFileSearchResult) {
		const range = activeMention;
		if (!range || !projectId) return;
		setMentionRange(null);
		const originalText = drafts.get(draftId);
		try {
			if (result.kind === "directory") {
				const prefix =
					range.suffixLength != null ? `${result.relativePath}/` : fileReferencePrefix(result.relativePath);
				if (!prefix) {
					report("此文件夹名含无法安全搜索的引号或换行符。");
					return;
				}
				const nextText = `${originalText.slice(0, range.start)}${prefix}${originalText.slice(range.end)}`;
				update(nextText, range.start + prefix.length);
				requestAnimationFrame(() => {
					const editor = editorRef.current;
					if (editor) {
						editor.focus();
						editor.setSelectionRange(range.start + prefix.length, range.start + prefix.length);
					}
				});
				return;
			}
			const target = await projects.resolveTarget(projectId, result.relativePath);
			if (
				!isCurrentComposer() ||
				drafts.get(draftId) !== originalText ||
				editorRef.current?.selectionStart !== range.end
			)
				return;
			if (!fileReferenceToken(target.relativePath)) {
				report("此文件名含无法安全引用的引号或换行符，未添加引用。");
				return;
			}
			drafts.addReference(draftId, target, { replaceRange: { start: range.start, end: range.end } });
			setMentionRange(null);
			requestAnimationFrame(() => {
				if (!isCurrentComposer()) return;
				const editor = editorRef.current;
				if (editor) {
					editor.focus();
					editor.setSelectionRange(range.start, range.start);
				}
			});
		} catch (error) {
			if (isCurrentComposer()) report(error instanceof Error ? error.message : "无法引用所选文件。");
		}
	}
	function handleDragEnter(event: DragEvent<HTMLDivElement>) {
		const types = Array.from(event.dataTransfer.types);
		if (types.includes(PROJECT_FILE_REFERENCE_MIME)) {
			event.preventDefault();
			if (!readOnly && !ask) setDraggingProjectReference(true);
			return;
		}
		if (!types.includes("Files")) return;
		event.preventDefault();
		if (readOnly || ask) return;
		setDraggingFiles(true);
	}
	function handleDragOver(event: DragEvent<HTMLDivElement>) {
		const types = Array.from(event.dataTransfer.types);
		if (types.includes(PROJECT_FILE_REFERENCE_MIME)) {
			event.preventDefault();
			event.dataTransfer.dropEffect = !readOnly && !ask ? "copy" : "none";
			return;
		}
		if (!types.includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = !readOnly && !ask ? "copy" : "none";
	}
	function handleDragLeave(event: DragEvent<HTMLDivElement>) {
		if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
		setDraggingFiles(false);
		setDraggingProjectReference(false);
	}
	function handleDrop(event: DragEvent<HTMLDivElement>) {
		const types = Array.from(event.dataTransfer.types);
		if (types.includes(PROJECT_FILE_REFERENCE_MIME)) {
			event.preventDefault();
			event.stopPropagation();
			setDraggingFiles(false);
			setDraggingProjectReference(false);
			const location = readDraggedFileReference(event.dataTransfer, projectId);
			if (!location) {
				report("文件位置只能拖入同一项目的本机会话。");
				return;
			}
			if (readOnly) {
				report("当前会话只读，未插入文件位置。");
				return;
			}
			if (ask) {
				report("请先完成当前审批或问题，再插入文件位置。");
				return;
			}
			const input = editorRef.current;
			const start = input?.selectionStart ?? draft.length;
			const end = input?.selectionEnd ?? start;
			const inserted = insertFileReferenceAt(draft, start, end, location);
			update(inserted.text, inserted.caret);
			revealInsertion(input, inserted.text, inserted.caret, location);
			return;
		}
		if (!types.includes("Files")) return;
		event.preventDefault();
		event.stopPropagation();
		setDraggingFiles(false);
		if (readOnly) {
			report("当前会话只读，未添加本机文件。");
			return;
		}
		if (ask) {
			report("请先完成当前审批或问题，再添加附件。");
			return;
		}
		if (attachmentBusy) {
			report("附件仍在读取中，请稍后重新拖入。");
			return;
		}
		void importFiles(Array.from(event.dataTransfer.files));
	}
	function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
		if (readOnly || ask) return;
		const clipboard = event.clipboardData;
		const hasPlainText = clipboard.getData("text/plain").length > 0;
		const hasImage =
			Array.from(clipboard.types).some(type => type.startsWith("image/")) ||
			Array.from(clipboard.files).some(file => file.type.startsWith("image/"));
		if (hasPlainText && !hasImage) return;
		if (attachmentBusy) {
			report("附件仍在读取中，请稍后再粘贴图片。");
			return;
		}
		if (!hasPlainText) event.preventDefault();
		void importClipboardImage();
	}
	async function send(followUp = false) {
		if (!isCurrentComposer() || !canSend || composing.current) return;
		const sent = drafts.getSnapshot(draftId);
		if (sent.text !== draft) return;
		if (slash) {
			if (!command || sent.references.length || sent.textFiles.length || sent.images.length) return;
			setPopup(undefined);
			if (
				command.confirm ||
				isSessionPicker(command) ||
				sent.text.includes("\n") ||
				commandArguments(command, slash.args).missing
			) {
				setReview({ command, args: slash.args, sent });
				return;
			}
		}
		const version = ++sendVersion.current;
		setBusy(true);
		try {
			if (command && slash) {
				if (!isCurrentComposer()) return;
				await commandDeck.onRun(command.name, slash.args);
			} else {
				const mode = running ? (followUp ? "followUp" : "steer") : "prompt";
				const imagesToSend = draftImagesToContent(sent.images);
				const message = await formatDraftMessage(
					sent,
					projectId
						? {
								projectId,
								mode,
								readFile: (targetProjectId, path, line) => projects.readFile(targetProjectId, path, line),
							}
						: undefined,
				);
				if (!isCurrentComposer()) return;
				if (running && followUp) await commands.followUp(message, imagesToSend);
				else if (running) await commands.steer(message, imagesToSend);
				else {
					firstSend.arm();
					await commands.prompt(message, undefined, imagesToSend);
				}
			}
			if (!isCurrentComposer()) return;
			drafts.clearSent(draftId, sent);
		} catch (error) {
			if (isCurrentComposer()) {
				firstSend.cancel();
				report(error instanceof Error ? error.message : String(error));
			}
		} finally {
			if (isCurrentComposer() && sendVersion.current === version) setBusy(false);
		}
	}
	function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (readOnly || event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return;
		const input = event.currentTarget;
		const up = event.key === "ArrowUp";
		const down = event.key === "ArrowDown";
		if (activeMention && shownFileResults.length > 0 && (up || down)) {
			event.preventDefault();
			setFileIndex((fileIndex + (up ? -1 : 1) + shownFileResults.length) % shownFileResults.length);
		} else if (
			activeMention &&
			shownFileResults[fileIndex] &&
			(event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !event.altKey))
		) {
			event.preventDefault();
			void chooseFile(shownFileResults[fileIndex]!);
		} else if (activeMention?.suffixLength != null && event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
		} else if (menu.navigate(event)) {
			return;
		} else if (
			!event.shiftKey &&
			!event.altKey &&
			((event.key === "Tab" && menu.list.options.length) || (event.key === "Enter" && completing))
		) {
			event.preventDefault();
			insertCommand(choice ?? menu.list.options[0]!);
		} else if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			if (!event.repeat) void send(event.altKey);
		} else if (event.key === "Escape" && !activeMention && !popup && onEscape?.()) {
			event.preventDefault();
			return;
		} else if (event.key === "Escape" && !popup && !activeMention && !isInspecting && running) {
			event.preventDefault();
			void action(() => commands.abort());
		} else if (
			!event.shiftKey &&
			!event.ctrlKey &&
			!event.altKey &&
			input.selectionStart === input.selectionEnd &&
			((up && input.selectionStart === 0) ||
				(history.current && (up || down) && (input.selectionStart === 0 || input.selectionEnd === draft.length)))
		) {
			const next = moveInputHistory(
				history.current,
				history.current ? [] : inputHistory(connection),
				draft,
				up ? -1 : 1,
			);
			event.preventDefault();
			update(next.text);
			history.current = next.cursor;
			requestAnimationFrame(() => input.setSelectionRange(up ? 0 : next.text.length, up ? 0 : next.text.length));
		}
	}
	const sendLabel = attachmentBusy
		? "正在读取附件…"
		: slash
			? !command
				? "请选择命令或引用为文字"
				: hasAttachments
					? "请先移除附件，再运行斜杠命令"
					: unavailableReason || `运行 /${command.name} · Enter`
			: needsModel && !canSend
				? "请选择可用模型后发送"
				: running
					? "发送引导 · Enter"
					: "发送 · Enter";
	return (
		<div
			ref={box}
			className="composer"
			data-working={isLive(phase)}
			onDragEnter={handleDragEnter}
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
			onKeyDown={event => {
				if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return;
				if (event.key === "Escape" && activeMention) {
					event.stopPropagation();
					setMentionRange(null);
					editorRef.current?.focus();
				} else if (event.key === "Escape" && popup) {
					event.stopPropagation();
					setPopup(undefined);
					editorRef.current?.focus();
				}
			}}
		>
			{start || activity || dragon || phase !== "idle" || metrics.activeMs ? (
				<div className="composer-edge">
					{start ? (
						<div className="composer-intro">
							<Brand size={34} animate />
							<h1>从哪里开始？</h1>
						</div>
					) : activity ? (
						<>
							<ActivitySummary {...activity} phase={phase}>
								{status}
							</ActivitySummary>
							{activity.open && !isInspecting && <Activity {...activity} phase={phase} />}
						</>
					) : (
						status
					)}
					{dragon && <Dragon running={running} asking={!!ask} draft={draft} />}
				</div>
			) : null}
			<div className={`composer-frame${draggingFiles ? " composer-dragging" : ""}`}>
				{ask ? (
					<Questions key={"askId" in ask ? ask.askId : ask.id} ask={ask} commands={commands} readOnly={readOnly} />
				) : (
					<>
						{unavailable && (
							<div className="composer-setup" role="status">
								<Icon name="alert" size={15} />
								<span>
									本机暂无可用模型。请在终端运行 <code>omp login</code> 或配置模型提供方，然后重新打开会话。
								</span>
							</div>
						)}
						{queue && (queue.steering.length > 0 || queue.followUp.length > 0) && (
							<div className="composer-queue">
								{queue.steering.map((message, i) => (
									<div key={i}>引导 · {message}</div>
								))}
								{queue.followUp.map((message, i) => (
									<div key={i}>排队 · {message}</div>
								))}
							</div>
						)}
						<AttachmentTray
							references={references}
							images={images}
							textFiles={textFiles}
							onOpenFile={onOpenFile}
							onRemoveReference={referenceId => drafts.removeReference(draftId, referenceId)}
							onRemoveImage={imageId => drafts.removeImage(draftId, imageId)}
							onRemoveTextFile={fileId => drafts.removeTextFile(draftId, fileId)}
						/>
						<textarea
							ref={editorRef}
							className="composer-input"
							value={draft}
							rows={1}
							aria-label="输入消息"
							aria-autocomplete="list"
							{...(activeMention && projectId
								? {
										"aria-controls": "composer-file-suggestions",
										"aria-expanded": true,
										"aria-activedescendant": shownFileResults[fileIndex]
											? `composer-file-option-${fileIndex}`
											: undefined,
									}
								: menu.inputProps)}
							spellCheck={false}
							placeholder={
								!descriptor.connected
									? "连接已断开"
									: readOnly
										? "只读会话 · 取得控制权后可发送消息"
										: needsModel
											? "可以先写草稿，选择模型后发送…"
											: running
												? "继续引导，或用 Alt + Enter 排队…"
												: start
													? "描述任务，或直接拖入文件和图片…"
													: local
														? "输入消息，或键入 / 选择命令…"
														: "发送到远程会话，或键入 / 选择命令…"
							}
							readOnly={readOnly}
							onChange={event => update(event.target.value, event.target.selectionStart)}
							onSelect={event => {
								const input = event.currentTarget;
								setMentionRange(findAtMention(input.value, input.selectionStart, activeMention));
							}}
							onKeyDown={keys}
							onPaste={paste}
							onCompositionStart={() => {
								composing.current = true;
							}}
							onCompositionEnd={() => {
								composing.current = false;
							}}
							onFocus={() => {
								if (popup !== "command") setPopup(undefined);
							}}
							onBlur={() => setMentionRange(null)}
						/>
						{!readOnly && slash && !command && !suggestions && (
							<div className="composer-slash-mode" role="status">
								<Icon name="command" size={15} />
								没有匹配的命令
								<button
									type="button"
									title="将草稿转换成可编辑的引用，不会立即发送"
									onClick={() => {
										update(draft.replace(/^/gmu, "> "));
										editorRef.current?.focus();
									}}
								>
									引用为文字
								</button>
							</div>
						)}
						{!readOnly && unavailableReason && !suggestions && (
							<div className="composer-slash-mode" role="status">
								{unavailableReason}
							</div>
						)}
						<div className="composer-toolbar">
							<button
								type="button"
								className="ui-icon-btn composer-attach"
								disabled={readOnly || !!ask || !descriptor.connected || attachmentBusy}
								title={attachmentBusy ? "正在读取附件…" : "添加文件或图片 · 外部文本附件总量上限 64 KiB"}
								aria-label="添加文件或图片"
								onClick={() => void chooseFiles()}
							>
								<Icon name={attachmentBusy ? "loader" : "plus"} />
							</button>
							{!start && (
								<button
									className="ui-icon-btn"
									type="button"
									title="命令面板 · Ctrl+K"
									aria-label="斜杠命令"
									aria-haspopup="dialog"
									onClick={() => {
										setPopup(undefined);
										onOpenCommands();
									}}
								>
									<Icon name="command" />
								</button>
							)}
							<button
								type="button"
								className="composer-pick"
								disabled={readOnly || !snapshot.models?.length}
								title={modelId || (unavailable ? "本机暂无可用模型" : "选择模型")}
								aria-label="选择模型"
								aria-expanded={popup === "model"}
								onClick={() => setPopup(popup === "model" ? undefined : "model")}
							>
								<Icon name="model" size={16} />
								<span>{model || "选择模型"}</span>
								<Icon name="chevron-down" size={13} />
							</button>
							{(effort || efforts.length > 0) && (
								<button
									type="button"
									className="composer-pick"
									disabled={readOnly || !efforts.length}
									title={`思考强度${effort ? ` · ${effort}` : ""}`}
									aria-label="思考强度"
									aria-expanded={popup === "effort"}
									onClick={() => setPopup(popup === "effort" ? undefined : "effort")}
								>
									<Icon name="lightbulb" size={15} />
									<span>思考{effort ? ` ${effortLabels[effort] ?? effort}` : ""}</span>
									<Icon name="chevron-down" size={13} />
								</button>
							)}
							{fastModeActive && <Icon name="fast" title="快速模式" className="composer-fast" />}
							<span className="composer-spacer" />
							<Metrics
								metrics={metrics}
								expanded={popup === "metrics"}
								onToggle={() => setPopup(popup === "metrics" ? undefined : "metrics")}
							/>
							{running && !readOnly && !slash && (
								<button
									type="button"
									className="ui-icon-btn"
									title="排队发送 · Alt + Enter"
									aria-label="排队发送"
									disabled={!canSend}
									onClick={() => void send(true)}
								>
									<Icon name="queue" />
								</button>
							)}
							{running && !readOnly && (
								<button
									type="button"
									className="composer-abort"
									aria-label="停止"
									title="停止 · Escape"
									onClick={() => void action(() => commands.abort())}
								>
									<Icon name="stop" size={15} />
								</button>
							)}
							{(!running || draft || hasAttachments) && (
								<button
									type="button"
									className="composer-send"
									aria-label={command ? "运行命令" : "发送"}
									title={sendLabel}
									disabled={!canSend}
									onClick={() => void send()}
								>
									<Icon name={busy ? "loader" : command ? "command" : "arrow-up"} size={18} />
								</button>
							)}
						</div>
						{activeMention && projectId && (
							<FileSuggestions
								results={shownFileResults}
								query={activeMention.query}
								index={fileIndex}
								loading={shownSearchLoading}
								truncated={shownSearchTruncated}
								error={shownSearchError}
								onChoose={file => void chooseFile(file)}
								onRetry={() => setSearchRetry(value => value + 1)}
							/>
						)}
						{command && hasAttachments && (
							<div className="composer-attach-warning" role="status">
								附件不会随斜杠命令发送。
								<button
									type="button"
									onClick={() => {
										for (const reference of references) drafts.removeReference(draftId, reference.id);
										for (const image of images) drafts.removeImage(draftId, image.id);
										for (const file of textFiles) drafts.removeTextFile(draftId, file.id);
									}}
								>
									移除附件
								</button>
							</div>
						)}
					</>
				)}
				{(draggingFiles || draggingProjectReference) && (
					<div ref={dropOverlay} className="composer-drop-overlay" role="status" aria-live="polite">
						<Icon name={draggingProjectReference ? "file-code" : "files"} size={21} />
						<span>{draggingProjectReference ? "松开即可插入文件位置" : "松开即可添加文件或图片"}</span>
					</div>
				)}
			</div>
			{start && (
				<div className="composer-start-actions">
					{projectId && (
						<button type="button" onClick={startReference}>
							<kbd>@</kbd>引用文件
						</button>
					)}
					<button type="button" aria-label="斜杠命令" title="命令面板 · Ctrl+K" onClick={onOpenCommands}>
						<kbd>/</kbd>查找命令
					</button>
					{resume && (
						<button
							type="button"
							className="composer-resume"
							title={`继续上次会话：${resume.title}`}
							onClick={resume.open}
						>
							<Icon name="history" size={15} />
							继续上次<span>{resume.title}</span>
							<Icon name="chevron-right" size={13} />
						</button>
					)}
				</div>
			)}
			{popup === "model" && (
				<Models
					snapshot={snapshot}
					onPick={(provider, modelId) => void action(() => commands.setModel(provider, modelId))}
				/>
			)}
			{popup === "effort" && (
				<div
					className="composer-popup composer-list effort-popup"
					onKeyDown={event => {
						if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
						event.preventDefault();
						const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
						const position = buttons.findIndex(button => button === event.target);
						const next = position + (event.key === "ArrowUp" ? -1 : 1);
						buttons[(next + buttons.length) % buttons.length]?.focus();
					}}
				>
					{efforts.map(level => (
						<button
							type="button"
							key={level}
							aria-pressed={effort === level}
							onClick={() =>
								void action(() =>
									commands.setThinkingLevel(level as Parameters<SessionCommandAPI["setThinkingLevel"]>[0]),
								)
							}
						>
							{effortLabels[level] ?? level}
							<small>{level}</small>
							{effort === level && <Icon name="check" />}
						</button>
					))}
				</div>
			)}
			{suggestions && selectedCommand && (
				<div className="composer-popup command-inline">
					<CommandList {...menu.list} onChoose={insertCommand} />
					<footer className="command-footer">
						<CommandHint
							command={selectedCommand}
							hint={suggestions.parent ? suggestions.hint : selectedCommand.input?.hint}
						/>
						{!selectedCommand.disabled && (
							<span className="command-keys">
								{menu.list.options.length > 0 && (
									<>
										<kbd>Tab</kbd> 补全
									</>
								)}
								<kbd>Enter</kbd>{" "}
								{completing
									? "选择"
									: selectedCommand.confirm || isSessionPicker(selectedCommand) || suggestions.missing
										? "打开"
										: "执行"}
							</span>
						)}
					</footer>
				</div>
			)}
			{review && !ask && !readOnly && (
				<CommandPalette
					commands={commandDeck.commands}
					running={running}
					initial={review}
					onClose={() => setReview(undefined)}
					onRun={async (name, args, confirmed) => {
						if (!isCurrentComposer()) return;
						await commandDeck.onRun(name, args, confirmed);
						if (!isCurrentComposer()) return;
						drafts.clearSent(draftId, review.sent);
					}}
				/>
			)}
		</div>
	);
}
