import { type ReactNode, useMemo, useState } from "react";
import { parseHtmlForm } from "../../../packages/coding-agent/src/tools/html-form/parse";
import { Choices, FormFields, formValues, selections } from "./FormFields";
import { Icon } from "./Icon";
import type { PendingAsk, SessionCommandAPI } from "./session";
import "./questions.css";

interface QuestionsProps {
	ask: PendingAsk;
	commands: SessionCommandAPI;
	readOnly: boolean;
}

export function Questions({ ask, commands, readOnly }: QuestionsProps) {
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const form = useMemo(() => {
		if (!("method" in ask) || ask.method !== "form") return;
		try {
			return parseHtmlForm(ask.html);
		} catch {
			return;
		}
	}, [ask]);
	const local = "method" in ask;
	const approval = local && (ask.method === "confirm" || (ask.method === "select" && ask.approval));
	const disabled = busy || readOnly;
	const title = ("title" in ask && ask.title) || (approval ? "请求批准" : "需要你的回答");
	async function send(action: () => Promise<void>) {
		if (disabled) return;
		setBusy(true);
		setError("");
		try {
			await action();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	}
	function submit(data: FormData) {
		if (!local) {
			const answers: Record<string, string | string[]> = Object.create(null);
			ask.questions.forEach((question, i) => {
				const name = `q${i}`;
				if (question.kind === "text") {
					answers[question.id] = String(data.get(name) ?? "");
					return;
				}
				const { selected, custom } = selections(data, name, question.choices ?? []);
				if (custom) selected.push(custom);
				if (question.kind === "multiple") answers[question.id] = selected;
				else if (selected.length) answers[question.id] = selected[0]!;
			});
			return commands.answerAsk(ask.askId, answers);
		}
		const request = { type: "extension_ui_response", id: ask.id } as const;
		switch (ask.method) {
			case "ask": {
				const answers = ask.questions.map((question, i) => {
					const { selected, custom } = selections(
						data,
						`q${i}`,
						question.options.map(option => ({ value: option.label })),
					);
					return { id: question.id, selectedOptions: selected, ...(custom && { customInput: custom }) };
				});
				return commands.respondUI({ ...request, answers });
			}
			case "form":
				if (!form) throw new Error("无法解析表单");
				return commands.respondUI({ ...request, data: formValues(form, data) });
			case "confirm":
				return commands.respondUI({ ...request, confirmed: true });
			default:
				return commands.respondUI({ ...request, value: String(data.get("answer") ?? "") });
		}
	}

	let content: ReactNode;
	let allowSubmit = true;
	if (!local) {
		allowSubmit = !ask.unsupported;
		content = ask.unsupported ? (
			<p>此表单需要在会话所在的电脑上回答。</p>
		) : (
			ask.questions.map((q, i) => {
				const name = `q${i}`;
				const common = {
					className: "ui-field",
					name,
					required: q.required,
					placeholder: q.placeholder,
					defaultValue: q.default,
					minLength: q.minLength,
					maxLength: q.maxLength,
					"aria-label": q.label,
				};
				return (
					<fieldset key={q.id}>
						<legend>
							{q.label}
							{q.required && " *"}
						</legend>
						{q.kind !== "text" ? (
							<Choices
								name={name}
								required={q.required}
								multi={q.kind === "multiple"}
								other={q.allowOther}
								options={(q.choices ?? []).map(option => ({
									...option,
									checked: Array.isArray(q.default)
										? q.default.includes(option.value)
										: q.default === option.value,
								}))}
							/>
						) : q.multiline ? (
							<textarea {...common} rows={3} />
						) : (
							<input
								{...common}
								type={q.inputType ?? "text"}
								min={q.min}
								max={q.max}
								step="any"
								pattern={q.pattern}
							/>
						)}
					</fieldset>
				);
			})
		);
	} else {
		switch (ask.method) {
			case "ask":
				content = ask.questions.map((q, i) => (
					<fieldset key={q.id}>
						{q.header && <small>{q.header}</small>}
						<legend>{q.question}</legend>
						{q.options.length ? (
							<Choices
								name={`q${i}`}
								multi={q.multi}
								other
								options={q.options.map((option, index) => ({
									value: option.label,
									label: option.label + (index === q.recommended ? "（推荐）" : ""),
									description: [option.description, option.preview].filter(Boolean).join("\n"),
									checked: index === q.recommended,
								}))}
							/>
						) : (
							<textarea className="ui-field" name={`q${i}-other`} aria-label={q.question} rows={3} />
						)}
					</fieldset>
				));
				break;
			case "form":
				allowSubmit = !!form;
				content = form ? <FormFields form={form} /> : <p>无法解析表单，请取消后重试。</p>;
				break;
			case "select":
				allowSubmit = false;
				content = (
					<>
						{ask.planFilePath && <pre>{ask.planFilePath}</pre>}
						{ask.options.map((option, i) => (
							<button
								type="button"
								key={i}
								className="ask-option"
								onClick={() =>
									void send(() =>
										commands.respondUI({
											type: "extension_ui_response",
											id: ask.id,
											value: option,
										}),
									)
								}
							>
								{ask.checkedIndices?.includes(i) && <Icon name="check" />}
								<span>
									{option}
									{ask.optionDetails?.[i]?.description && <small>{ask.optionDetails[i]?.description}</small>}
								</span>
								<Icon name="chevron-right" />
							</button>
						))}
					</>
				);
				break;
			case "confirm":
				content = <p>{ask.message}</p>;
				break;
			case "input":
				content = (
					<input
						className="ui-field"
						aria-label={ask.title}
						name="answer"
						type={ask.secret ? "password" : "text"}
						autoComplete="off"
						placeholder={ask.placeholder}
					/>
				);
				break;
			case "editor":
				content = (
					<textarea
						className="ui-field"
						aria-label={ask.title}
						name="answer"
						rows={5}
						defaultValue={ask.prefill}
					/>
				);
				break;
			default:
				return null;
		}
	}

	return (
		<form
			className="ask-dialog"
			autoComplete="off"
			onSubmit={event => {
				event.preventDefault();
				if (!allowSubmit) return;
				const data = new FormData(event.currentTarget);
				void send(() => submit(data));
			}}
		>
			<header>
				<Icon name={approval ? "shield" : "question"} size={18} />
				<strong>{title}</strong>
			</header>
			<div className="ask-scroll">
				<fieldset disabled={disabled} className="ask-content">
					{content}
				</fieldset>
			</div>
			<footer>
				{readOnly && <span>只读会话</span>}
				{error && <span role="alert">{error}</span>}
				{local && (
					<button
						type="button"
						className="ui-btn"
						disabled={disabled}
						onClick={() =>
							void send(() =>
								commands.respondUI({
									type: "extension_ui_response",
									id: ask.id,
									...(ask.method === "confirm" ? { confirmed: false } : { cancelled: true as const }),
								}),
							)
						}
					>
						{ask.method === "confirm" ? "拒绝" : "取消"}
					</button>
				)}
				{allowSubmit && (
					<button className="ui-btn primary" disabled={disabled} type="submit">
						{approval ? "同意" : "提交回答"}
					</button>
				)}
			</footer>
		</form>
	);
}
