import { useState } from "react";
import {
	type FormBlock,
	type FormField,
	type HtmlForm,
	spansText,
} from "../../../packages/coding-agent/src/tools/html-form/parse";

export interface Choice {
	value: string;
	label: string;
	description?: string;
	disabled?: boolean;
	checked?: boolean;
}

interface ChoicesProps {
	name: string;
	options: Choice[];
	multi?: boolean;
	other?: boolean;
	required?: boolean;
}

export function Choices({ name, options, multi, other, required }: ChoicesProps) {
	const [custom, setCustom] = useState(false);
	const [picked, setPicked] = useState(() => options.some(option => option.checked && !option.disabled));
	return (
		<div
			className="ask-choices"
			onChange={event => {
				if (event.target instanceof HTMLInputElement && event.target.name === name) {
					if (event.target.value === "other") setCustom(event.target.checked);
					else if (!multi) setCustom(false);
					setPicked(!!event.currentTarget.querySelector(":checked"));
				}
			}}
		>
			{options.map((option, index) => (
				<label key={index}>
					<input
						type={multi ? "checkbox" : "radio"}
						name={name}
						value={index}
						disabled={option.disabled}
						defaultChecked={!option.disabled && option.checked}
						required={required && !picked}
					/>
					<span>
						{option.label}
						{option.description && <small>{option.description}</small>}
					</span>
				</label>
			))}
			{other && (
				<label>
					<input type={multi ? "checkbox" : "radio"} name={name} value="other" required={required && !picked} />
					其他
				</label>
			)}
			{custom && <input className="ui-field" name={`${name}-other`} placeholder="填写其他答案" required />}
		</div>
	);
}

// Use ordinal names and values in the DOM; backend labels and field names are arbitrary, including “other”.
export function selections(data: FormData, name: string, options: readonly { value: string }[]) {
	const selected = data.getAll(name).flatMap(key => {
		const option = options[Number(key)];
		return option ? [option.value] : [];
	});
	const custom = String(data.get(`${name}-other`) ?? "").trim();
	return { selected, custom };
}

function HtmlField({ field, name, caption }: { field: FormField; name: string; caption?: string }) {
	const label = spansText(field.label);
	const usesCaption = !!caption && label === field.name.replace(/[_-]+/g, " ");
	const accessibleName = usesCaption ? caption : label || field.name;
	return (
		<fieldset>
			{label && !usesCaption && (
				<legend>
					{label}
					{field.required && " *"}
				</legend>
			)}
			{field.kind === "choice" ? (
				<Choices
					name={name}
					options={field.options.map(option => ({ ...option, label: spansText(option.label) }))}
					multi={field.multi}
					other={field.other}
					required={field.required}
				/>
			) : field.multiline ? (
				<textarea
					className="ui-field"
					name={name}
					aria-label={accessibleName}
					defaultValue={field.value}
					placeholder={field.placeholder}
					required={field.required}
					rows={Math.min(field.rows, 8)}
					minLength={field.minLength}
					maxLength={field.maxLength}
				/>
			) : (
				<input
					className="ui-field"
					name={name}
					aria-label={accessibleName}
					type={field.type}
					defaultValue={field.value}
					placeholder={field.placeholder}
					required={field.required}
					min={field.min}
					max={field.max}
					step="any"
					minLength={field.minLength}
					maxLength={field.maxLength}
					pattern={field.pattern}
				/>
			)}
		</fieldset>
	);
}

// Never mount agent-authored markup or dereference its URLs in the renderer.
function FormContent({ block, form, caption }: { block: FormBlock; form: HtmlForm; caption?: string }) {
	switch (block.kind) {
		case "field":
			return <HtmlField field={block.field} name={`field-${form.fields.indexOf(block.field)}`} caption={caption} />;
		case "text":
			return block.heading ? <strong>{spansText(block.spans)}</strong> : <p>{spansText(block.spans)}</p>;
		case "list": {
			const List = block.ordered ? "ol" : "ul";
			return (
				<List>
					{block.items.map((item, index) => (
						<li key={index}>{spansText(item)}</li>
					))}
				</List>
			);
		}
		case "pre":
			return <pre>{block.text}</pre>;
		case "mermaid":
			return <pre>{block.source}</pre>;
		case "table":
			return (
				<table>
					<tbody>
						{block.rows.map((row, i) => (
							<tr key={i}>
								{row.map((cell, j) => (
									<td key={j}>{spansText(cell)}</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			);
		case "image":
		case "svg":
			return <small>未载入图像{block.alt && `：${block.alt}`}</small>;
	}
}

export function FormFields({ form }: { form: HtmlForm }) {
	return (
		<>
			{form.sections.map((section, i) => (
				<section key={i}>
					{section.title.length > 0 && <strong>{spansText(section.title)}</strong>}
					{section.blocks.map((block, j) => {
						const preceding = section.blocks[j - 1];
						const caption =
							preceding?.kind === "text"
								? spansText(preceding.spans)
								: j === 0
									? spansText(section.title)
									: undefined;
						return <FormContent block={block} form={form} key={j} caption={caption} />;
					})}
				</section>
			))}
			{form.cards.map((card, i) => (
				<section key={i}>
					{card.blocks.map((block, j) => (
						<FormContent block={block} form={form} key={j} />
					))}
					<select className="ui-field" aria-label={card.name} name={`card-${i}`}>
						<option value="">跳过</option>
						<option value="yes">{card.yes}</option>
						<option value="no">{card.no}</option>
					</select>
				</section>
			))}
		</>
	);
}

export function formValues(form: HtmlForm, data: FormData) {
	// Hidden controls are restored by the host. Only echo values supplied through the form.
	const result: Record<string, unknown> = Object.create(null);
	form.fields.forEach((field, i) => {
		if (!field.name) return;
		const name = `field-${i}`;
		if (field.kind === "text") {
			result[field.name] = String(data.get(name) ?? "");
		} else {
			const { selected, custom } = selections(data, name, field.options);
			if (custom) selected.push(custom);
			if (field.multi && field.options.length > 1) result[field.name] = selected;
			else if (selected.length) result[field.name] = selected[0];
		}
	});
	form.cards.forEach((card, i) => {
		const answer = data.get(`card-${i}`);
		if (card.name && answer) result[card.name] = answer === "yes";
	});
	return result;
}
