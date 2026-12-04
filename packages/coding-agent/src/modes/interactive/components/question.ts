// Presents a question with selectable options and an inline custom-answer editor.
import { stripVTControlCharacters } from "node:util";
import { Container, Editor, type Focusable, getKeybindings, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import { getEditorTheme, theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, keyText, rawKeyHint } from "./keybinding-hints.ts";

export interface QuestionPrompt {
	question: string;
	options?: { label: string; description?: string }[];
	multiSelect?: boolean;
	delivery?: "foreground" | "background";
}

export interface QuestionDraft {
	/** Zero-based indices, matching the component's option list. */
	selectedOptions: number[];
	customAnswer: string;
	text: string;
}

export type QuestionAnswer =
	| { status: "answered"; answer: string; option?: number; options?: number[]; customAnswer?: string }
	| { status: "deferred"; draft: QuestionDraft }
	| { status: "cancelled" | "skipped" };

export class QuestionComponent extends Container implements Focusable {
	private readonly tui: TUI;
	private readonly question: QuestionPrompt;
	private readonly done: (answer: QuestionAnswer) => void;
	private readonly signal?: AbortSignal;
	private readonly editor: Editor;
	private readonly selected = new Set<number>();
	private cursor = 0;
	private editing: boolean;
	private customAnswer = "";
	private message = "";
	private closed = false;
	private hasFocus = false;
	private readonly abort = () => this.finish({ status: "cancelled" });

	constructor(
		tui: TUI,
		question: QuestionPrompt,
		done: (answer: QuestionAnswer) => void,
		signal?: AbortSignal,
		draft?: QuestionDraft,
	) {
		super();
		this.tui = tui;
		this.question = question;
		this.done = done;
		this.signal = signal;
		this.editing = !question.options?.length;
		this.editor = new Editor(tui, getEditorTheme());
		if (draft) {
			for (const option of draft.selectedOptions) this.selected.add(option);
			this.customAnswer = draft.customAnswer;
			this.editor.setText(draft.text);
		}
		this.editor.onSubmit = (text) => {
			if (!text.trim()) {
				this.message = "Write an answer or return to the options.";
			} else {
				this.customAnswer = text.trim();
				if (!question.multiSelect || !question.options?.length) {
					this.finish({ status: "answered", answer: this.customAnswer });
					return;
				}
				this.editing = false;
				this.cursor = this.optionCount + 1;
			}
			this.refresh();
		};
		signal?.addEventListener("abort", this.abort, { once: true });
		// Defer completion until the custom component factory has returned to its host.
		if (signal?.aborted) queueMicrotask(this.abort);
		this.refresh();
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		this.editor.focused = value && this.editing;
	}

	handleInput(data: string): void {
		if (this.closed) return;
		const kb = getKeybindings();
		this.message = "";
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.editing) {
				this.editing = false;
				this.refresh();
			} else this.finish({ status: "cancelled" });
			return;
		}
		if (this.editing) {
			this.editor.handleInput(data);
			this.refresh();
			return;
		}
		const submitRow = this.optionCount + 1;
		const skipRow = submitRow + (this.question.multiSelect ? 1 : 0);
		const lastRow = skipRow + (this.question.delivery === "background" ? 1 : 0);
		if (kb.matches(data, "tui.select.up")) this.cursor = Math.max(0, this.cursor - 1);
		else if (kb.matches(data, "tui.select.down")) this.cursor = Math.min(lastRow, this.cursor + 1);
		else if (kb.matches(data, "app.question.toggle") || kb.matches(data, "tui.select.confirm")) {
			const confirm = kb.matches(data, "tui.select.confirm");
			if (this.cursor === this.optionCount) {
				this.editing = true;
			} else if (this.cursor === skipRow) {
				if (confirm) this.finish({ status: "skipped" });
			} else if (this.cursor > skipRow) {
				if (confirm)
					this.finish({
						status: "deferred",
						draft: {
							selectedOptions: [...this.selected],
							customAnswer: this.customAnswer,
							text: this.editor.getText(),
						},
					});
			} else if (this.question.multiSelect) {
				if (confirm) this.submitMultiple();
				else if (this.cursor < this.optionCount) {
					if (this.selected.has(this.cursor)) this.selected.delete(this.cursor);
					else this.selected.add(this.cursor);
				}
			} else {
				this.finish({
					status: "answered",
					answer: this.question.options![this.cursor].label,
					option: this.cursor + 1,
				});
			}
		}
		this.refresh();
	}

	dispose(): void {
		this.signal?.removeEventListener("abort", this.abort);
	}

	private get optionCount(): number {
		return this.question.options?.length ?? 0;
	}

	private submitMultiple(): void {
		const options = [...this.selected].sort((a, b) => a - b);
		if (!options.length && !this.customAnswer) {
			this.message = "Select at least one option or write an answer.";
			return;
		}
		const answers = options.map((index) => this.question.options![index].label);
		if (this.customAnswer) answers.push(this.customAnswer);
		this.finish({
			status: "answered",
			answer: answers.join("\n"),
			options: options.map((index) => index + 1),
			...(this.customAnswer ? { customAnswer: this.customAnswer } : {}),
		});
	}

	private finish(answer: QuestionAnswer): void {
		if (this.closed) return;
		this.closed = true;
		this.dispose();
		this.done(answer);
	}

	private refresh(): void {
		if (this.closed) return;
		this.clear();
		this.addChild(new DynamicBorder());
		this.addChild(new Text(theme.fg("accent", stripVTControlCharacters(this.question.question)), 1, 0));
		this.addChild(new Spacer(1));
		this.question.options?.forEach((option, index) => {
			const mark = this.question.multiSelect ? `[${this.selected.has(index) ? "x" : " "}] ` : "";
			const label = `${mark}${index + 1}. ${stripVTControlCharacters(option.label)}`;
			this.addRow(label, index);
			if (option.description)
				this.addChild(new Text(theme.fg("muted", `    ${stripVTControlCharacters(option.description)}`), 1, 0));
		});
		this.addRow("Write my own answer", this.optionCount);
		if (this.question.multiSelect) this.addRow("Submit answers", this.optionCount + 1);
		this.addRow("Skip question", this.optionCount + (this.question.multiSelect ? 2 : 1));
		if (this.question.delivery === "background")
			this.addRow("Answer later", this.optionCount + (this.question.multiSelect ? 3 : 2));
		this.addChild(new Spacer(1));
		if (this.editing) {
			this.addChild(new Text(theme.fg("muted", "Your answer:"), 1, 0));
			this.addChild(this.editor);
		} else if (this.customAnswer) {
			this.addChild(
				new Text(theme.fg("muted", `Custom answer: ${stripVTControlCharacters(this.customAnswer)}`), 1, 0),
			);
		}
		this.editor.focused = this.hasFocus && this.editing;
		if (this.message) this.addChild(new Text(theme.fg("warning", this.message), 1, 0));
		const hint = this.editing
			? `${keyHint("tui.input.submit", this.question.multiSelect ? "save answer" : "submit")}  ${keyHint("tui.input.newLine", "newline")}  ${keyHint("tui.select.cancel", "back")}`
			: `${rawKeyHint(`${keyText("tui.select.up")}/${keyText("tui.select.down")}`, "navigate")}  ${this.question.multiSelect ? `${keyHint("app.question.toggle", "toggle")}  ` : ""}${keyHint("tui.select.confirm", "submit")}  ${keyHint("tui.select.cancel", "cancel")}`;
		this.addChild(new Text(hint, 1, 0));
		this.addChild(new DynamicBorder());
		this.tui.requestRender();
	}

	private addRow(label: string, index: number): void {
		const active = this.cursor === index;
		this.addChild(new Text(theme.fg(active ? "accent" : "text", `${active ? "→ " : "  "}${label}`), 1, 0));
	}
}
