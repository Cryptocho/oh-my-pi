/**
 * Wire definitions for non-command frames: unsolicited server notifications and
 * the native UI request/response bridge.
 */
import { absentAs, doc, type WireDefs } from "./dsl";

const JSON_OBJECT = "Record<string, unknown>";
const UI = "'extension_ui_request'";

export const frameDefs = {
	BtwTurn: doc(
		{
			question: "string",
			"images?": "ImageContent[]",
			answer: "string",
			status: "'running' | 'complete' | 'cancelled' | 'error' | 'interrupted'",
			createdAt: "number",
			updatedAt: "number",
			"error?": "string",
		},
		"One side-question turn.",
	),
	BtwHistoryRecord: doc(
		{
			id: "string",
			question: "string",
			"images?": "ImageContent[]",
			answer: "string",
			status: "'running' | 'complete' | 'cancelled' | 'error' | 'interrupted'",
			createdAt: "number",
			updatedAt: "number",
			"error?": "string",
			leafId: "string | null",
			"followUps?": "BtwTurn[]",
		},
		"Persisted BTW topic without its TUI-only title.",
	),
	ReadyEvent: doc(
		{
			type: "'ready'",
			"protocolVersion?": "number.integer",
			"supportedProtocolVersions?": "number.integer[]",
			"maxFrameBytes?": "number.integer",
			"maxReassembledFrameBytes?": "number.integer",
			"supportsBashExcludeFromContext?": doc(
				"boolean",
				"`bash` accepts `excludeFromContext`; require exactly true before sending excluded commands.",
			),
		},
		"First frame after startup; transport fields are absent on servers without protocol v2.",
	),
	PromptStatus: "'completed' | 'aborted' | 'error'",
	PromptError: doc(
		{
			message: "string",
			"provider?": "string",
			"model?": "string",
			"httpStatus?": "number.integer",
			retryable: doc("boolean", "Transient: resubmitting later may succeed (omp's own retries are exhausted)."),
			"code?": doc(
				"'cost_cap'",
				"`cost_cap`: the session reached `session.maxCost` (`--max-cost`) and omp did not send the next request.",
			),
		},
		'Failure detail of a `prompt_result` with `status: "error"`.',
	),
	PromptResultEvent: doc(
		{
			type: "'prompt_result'",
			"id?": "string",
			agentInvoked: "boolean",
			status: "PromptStatus",
			"error?": "PromptError",
			sessionSettled: doc(
				"boolean",
				"Nothing will wake the session again; when false a `session_settled` follows once background work drains.",
			),
		},
		"Terminal outcome of one accepted `prompt` / `abort_and_prompt`, keyed by request `id`.",
	),
	SessionSettledEvent: doc(
		{ type: "'session_settled'" },
		"The session went quiet: the last run yielded and no background work can wake it.",
	),
	ControlOpenStateEvent: doc(
		{ type: "'control_open_state'", sessionId: "string", open: "boolean" },
		"Authoritative open-control state for the current local session, sent at startup and on changes.",
	),
	ControlRequestsUpdateEvent: doc(
		{ type: "'control_requests_update'", sessionId: "string", requests: "ControlRequest[]" },
		"Authoritative snapshot of pending manual control requests for the current local session.",
	),
	AvailableCommandsUpdateEvent: doc(
		{ type: "'available_commands_update'", commands: "AvailableSlashCommand[]" },
		"Slash-command catalog, pushed at startup and whenever command metadata changes.",
	),
	SubagentLifecycleStatus: "'started' | 'completed' | 'failed' | 'aborted'",
	SubagentLifecyclePayload: {
		id: "string",
		agent: "string",
		agentSource: "AgentSource",
		"description?": "string",
		status: "SubagentLifecycleStatus",
		"sessionFile?": "string",
		"parentToolCallId?": "string",
		index: "number.integer",
		"detached?": doc("boolean", "The subagent runs as a detached background job."),
	},
	SubagentProgressPayload: {
		index: "number.integer",
		agent: "string",
		agentSource: "AgentSource",
		task: "string",
		"parentToolCallId?": "string",
		"assignment?": "string",
		progress: doc(JSON_OBJECT, "Raw `AgentProgress` record."),
		"compactionBoundaries?": doc(
			"CompactionBoundaries | null",
			"Where the subagent's own session compacts; null when no automatic compaction would run or its window is unknown, absent until its session reports.",
		),
		"sessionFile?": "string",
		"detached?": "boolean",
	},
	SubagentEventPayload: { id: "string", event: "RpcAgentEvent" },
	SubagentLifecycleEvent: doc(
		{ type: "'subagent_lifecycle'", payload: "SubagentLifecyclePayload" },
		'A subagent started or ended; sent at subscription level "progress" or "events".',
	),
	SubagentProgressEvent: doc(
		{ type: "'subagent_progress'", payload: "SubagentProgressPayload" },
		'Aggregated subagent progress; sent at subscription level "progress" or "events".',
	),
	SubagentEvent: doc(
		{ type: "'subagent_event'", payload: "SubagentEventPayload" },
		'A subagent\'s own session event; sent only at subscription level "events".',
	),
	LivePhase: "'connecting' | 'listening' | 'working' | 'speaking' | 'muted' | 'error'",
	LiveRole: "'user' | 'assistant'",
	LivePhaseEvent: { type: "'live_phase'", phase: "LivePhase" },
	LiveLevelsEvent: doc(
		{ type: "'live_levels'", input: "number", output: "number" },
		"Microphone (`input`) and speaker (`output`) RMS in [0, 1], at most every 100 ms.",
	),
	LiveTranscriptEvent: doc(
		{ type: "'live_transcript'", role: "LiveRole", turn: "number.integer", text: "string", final: "boolean" },
		"Accumulated text of one realtime turn; replaces earlier frames with the same `role` and `turn`.",
	),
	LiveEndEvent: doc(
		{ type: "'live_end'", "error?": "string" },
		"Sent exactly once when a live session ends; `error` carries the failure cause.",
	),
	DictationStateEvent: doc(
		{ type: "'dictation_state'", captureId: "string", state: "'starting' | 'recording' | 'transcribing'" },
		"State of one draft-only microphone capture.",
	),
	DictationTranscriptEvent: doc(
		{ type: "'dictation_transcript'", captureId: "string", text: "string" },
		"Full accumulated draft preview; replaces the previous preview for this capture.",
	),
	DictationEndEvent: doc(
		{ type: "'dictation_end'", captureId: "string", text: "string", "error?": "string" },
		"Exactly one terminal frame per capture; text is the accumulated result.",
	),
	BtwDeltaEvent: doc(
		{ type: "'btw_delta'", recordId: "string", delta: "string" },
		"Text appended to the running side question's latest answer.",
	),
	BtwRecordEvent: doc(
		{
			type: "'btw_record'",
			record: "BtwHistoryRecord",
			"inject?": doc(
				"string",
				"Steering prompt from the `<inject>` block of a completed turn asked with `inject: true`, as the TUI sends it.",
			),
		},
		"Full BTW topic snapshot on start, settlement and history-changing state transitions.",
	),
	CommandOutputEvent: doc({ type: "'command_output'", text: "string" }, "Output of a builtin slash command."),
	SessionInfoUpdateEvent: doc(
		{ type: "'session_info_update'", "title?": "string", sessionId: "string" },
		"A builtin slash command changed the session title.",
	),
	ConfigUpdateEvent: doc(
		{ type: "'config_update'", "model?": "ModelInfo", "thinkingLevel?": "ThinkingLevel" },
		"A builtin slash command changed the model configuration.",
	),
	RpcFrameErrorEvent: doc(
		{ type: "'rpc_frame_error'", "originalType?": "string", error: "string" },
		"An event could not fit within the transport limits and was dropped.",
	),

	WidgetPlacement: "'aboveEditor' | 'belowEditor'",
	SelectOptionDetail: doc({ "description?": "string" }, "Presentation metadata aligned positionally with `options`."),
	AskOption: { label: "string", "description?": "string", "preview?": "string" },
	AskQuestion: doc(
		{
			id: "string",
			question: "string",
			"header?": "string",
			options: "AskOption[]",
			multi: absentAs("boolean", false),
			"recommended?": doc("number.integer", "Index into `options` of the recommended choice."),
		},
		"One question of an `ask` request; hosts always offer free text besides `options`.",
	),
	SelectUiRequest: {
		type: UI,
		id: "string",
		method: "'select'",
		title: "string",
		options: "string[]",
		"optionDetails?": "SelectOptionDetail[]",
		"initialIndex?": doc("number.integer", "Index into `options` to focus first."),
		"selectionMarker?": doc("'radio' | 'checkbox'", "Marker style for the first `markableCount` options."),
		"checkedIndices?": doc(
			"number.integer[]",
			"For `checkbox`: indices into `options` currently checked. Authoritative; hosts render it per option.",
		),
		"markableCount?": doc(
			"number.integer",
			"Leading options that get a marker; trailing ones are actions. Defaults to all options when `selectionMarker` is set.",
		),
		"approval?": doc(
			"boolean",
			"The select asks for a permission (such as a tool approval), not an answer. Omitted otherwise.",
		),
		"toolCallId?": doc("string", "On a tool approval: the id of the tool call it gates."),
		"parentToolCallId?": doc(
			"string",
			"On a tool approval of a call dispatched from an eval cell or `bash` tool command: the id of that enclosing call.",
		),
		"timeout?": "number.integer",
	},
	ConfirmUiRequest: {
		type: UI,
		id: "string",
		method: "'confirm'",
		title: "string",
		message: "string",
		"timeout?": "number.integer",
	},
	InputUiRequest: {
		type: UI,
		id: "string",
		method: "'input'",
		title: "string",
		"placeholder?": "string",
		"timeout?": "number.integer",
		"secret?": "boolean",
	},
	EditorUiRequest: {
		type: UI,
		id: "string",
		method: "'editor'",
		title: "string",
		"prefill?": "string",
		"promptStyle?": "boolean",
	},
	AskUiRequest: doc(
		{ type: UI, id: "string", method: "'ask'", questions: "AskQuestion[]", "timeout?": "number.integer" },
		"Every question of one Ask dialog; sent only after `set_ask_dialog` enables it.",
	),
	FormUiRequest: doc(
		{ type: UI, id: "string", method: "'form'", html: "string", "timeout?": "number.integer" },
		"The HTML `<form>` of one native form dialog; no opt-in is required.",
	),
	CancelUiRequest: doc(
		{ type: UI, id: "string", method: "'cancel'", targetId: "string" },
		"Close the dialog opened by request `targetId`; a later answer to it is ignored.",
	),
	NotifyUiRequest: {
		type: UI,
		id: "string",
		method: "'notify'",
		message: "string",
		"notifyType?": "NotifyType",
	},
	SetStatusUiRequest: {
		type: UI,
		id: "string",
		method: "'setStatus'",
		statusKey: "string",
		"statusText?": "string",
	},
	SetWidgetUiRequest: {
		type: UI,
		id: "string",
		method: "'setWidget'",
		widgetKey: "string",
		"widgetLines?": "string[]",
		"widgetPlacement?": "WidgetPlacement",
	},
	SetEditorTextUiRequest: {
		type: UI,
		id: "string",
		method: "'set_editor_text'",
		text: "string",
		"sessionId?": "string",
	},
	OpenUrlUiRequest: {
		type: UI,
		id: "string",
		method: "'open_url'",
		url: "string",
		"launchUrl?": doc("string", "Short loopback redirect to `url`; the truncation-safe copy target."),
		"instructions?": "string",
	},
	ExtensionUiRequest: doc(
		"SelectUiRequest | ConfirmUiRequest | InputUiRequest | EditorUiRequest | AskUiRequest | FormUiRequest | CancelUiRequest | NotifyUiRequest | SetStatusUiRequest | SetWidgetUiRequest | SetEditorTextUiRequest | OpenUrlUiRequest",
		"Native UI request, discriminated by `method`.",
	),
	AskAnswer: doc(
		{ id: "string", selectedOptions: "string[]", "customInput?": "string" },
		"Answer to one Ask question: exact option labels, plus optional free text.",
	),
	ValueUiResponse: doc(
		{ type: "'extension_ui_response'", id: "string", value: "string" },
		"Answers a `select`, `input`, or `editor` request.",
	),
	ConfirmUiResponse: doc(
		{ type: "'extension_ui_response'", id: "string", confirmed: "boolean" },
		"Answers a `confirm` request.",
	),
	CancelUiResponse: doc(
		{ type: "'extension_ui_response'", id: "string", cancelled: "true", "timedOut?": "boolean" },
		"Dismisses a dialog; `timedOut` reports the host's own deadline (an `ask` dialog then takes its recommended answers, a `form` its defaults).",
	),
	AnswersUiResponse: doc(
		{ type: "'extension_ui_response'", id: "string", answers: "AskAnswer[]" },
		"Answers an `ask` request: one `AskAnswer` per question, in question order.",
	),
	DataUiResponse: doc(
		{
			type: "'extension_ui_response'",
			id: "string",
			data: doc(
				JSON_OBJECT,
				"Submitted values by control `name`: a string, a number, a string array, or a `<booldeck>` card's boolean (skipped cards omitted).",
			),
		},
		"Answers a `form` request with the submitted form data.",
	),
	ExtensionUiResponse: doc(
		"ValueUiResponse | ConfirmUiResponse | CancelUiResponse | AnswersUiResponse | DataUiResponse",
		"Host reply to an active UI request; variants share `type` and differ by their payload key.",
	),

	RpcInbound: doc("ExtensionUiResponse", "Non-command frame the host sends to answer a pending built-in UI request."),
	RpcResponse: doc(
		{
			type: "'response'",
			"id?": doc("string", "The command's `id`; absent for failures the server could not correlate."),
			command: "string",
			success: "boolean",
			"data?": doc("unknown", "Command result on success; its shape is the command's `result`."),
			"error?": doc("string", "Failure message when `success` is false."),
			"code?": doc("string", "Machine-readable failure reason, when one applies."),
		},
		"Response to a command, correlated by `id`.",
	),
} satisfies WireDefs;
