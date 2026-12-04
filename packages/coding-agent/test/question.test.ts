import { setKeybindings, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { QuestionComponent } from "../src/modes/interactive/components/question.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const down = "\x1b[B";
const up = "\x1b[A";
const enter = "\r";
const escapeKey = "\x1b";
const prompt = {
	id: "question-test",
	question: "Which features?",
	multiSelect: false,
	canDefer: false,
	options: [{ label: "First", description: "Keep this reference visible" }, { label: "Second" }],
};

describe("question component", () => {
	beforeAll(() => initTheme("dark"));
	beforeEach(() => setKeybindings(new KeybindingsManager()));

	it("toggles multiple choices with Space and submits ordered option numbers with Enter", () => {
		const done = vi.fn();
		const component = new QuestionComponent(
			new TuiMainScreen(new VirtualTerminal()),
			{ ...prompt, multiSelect: true },
			done,
		);
		for (const key of [down, " ", up, " ", " ", " "]) component.handleInput(key);
		expect(done).not.toHaveBeenCalled();
		expect(stripAnsi(component.render(80).join("\n"))).toContain("[x] 1. First");
		component.handleInput(enter);
		expect(done).toHaveBeenCalledExactlyOnceWith({ status: "answered", answer: "First\nSecond", options: [1, 2] });
	});

	it("defers a background choice with its selections and custom draft", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const question = { ...prompt, canDefer: true, multiSelect: true };
		const done = vi.fn();
		const component = new QuestionComponent(tui, question, done);
		for (const key of [" ", down, down, enter, "draft", escapeKey, down, down, down, enter])
			component.handleInput(key);
		expect(done).toHaveBeenCalledExactlyOnceWith({
			status: "deferred",
			draft: { selectedOptions: [0], customAnswer: "", text: "draft" },
		});
		const resumed = vi.fn();
		const restored = new QuestionComponent(
			tui,
			{ ...question, draft: { selectedOptions: [0], customAnswer: "", text: "draft" } },
			resumed,
		);
		for (const key of [down, down, enter]) restored.handleInput(key);
		expect(stripAnsi(restored.render(80).join("\n"))).toContain("draft");
		for (const key of [" extended", enter, enter]) restored.handleInput(key);
		expect(resumed).toHaveBeenCalledExactlyOnceWith({
			status: "answered",
			answer: "First\ndraft extended",
			options: [1],
			customAnswer: "draft extended",
		});
		expect(stripAnsi(new QuestionComponent(tui, prompt, () => {}).render(80).join("\n"))).not.toContain(
			"Answer later",
		);
	});

	it("keeps choices and a custom draft visible through Escape and reentry", () => {
		const done = vi.fn();
		const component = new QuestionComponent(
			new TuiMainScreen(new VirtualTerminal()),
			{ ...prompt, multiSelect: true },
			done,
		);
		component.focused = true;
		for (const key of [" ", down, down, enter, "Custom draft"]) component.handleInput(key);
		const editing = stripAnsi(component.render(80).join("\n"));
		expect(editing).toContain("Keep this reference visible");
		expect(editing).toContain("[x] 1. First");
		expect(editing).toContain("Your answer:");
		expect(editing).toContain("Custom draft");
		component.handleInput(escapeKey);
		expect(done).not.toHaveBeenCalled();
		expect(stripAnsi(component.render(80).join("\n"))).not.toContain("Your answer:");
		for (const key of [enter, " extended", enter]) component.handleInput(key);
		expect(done).not.toHaveBeenCalled();
		component.handleInput(enter);
		expect(done).toHaveBeenCalledExactlyOnceWith({
			status: "answered",
			answer: "First\nCustom draft extended",
			options: [1],
			customAnswer: "Custom draft extended",
		});
	});

	it("returns from custom input to a single-choice menu without cancelling", () => {
		const done = vi.fn();
		const component = new QuestionComponent(new TuiMainScreen(new VirtualTerminal()), prompt, done);
		for (const key of [down, down, enter, "draft", escapeKey, up, enter]) component.handleInput(key);
		expect(done).toHaveBeenCalledExactlyOnceWith({ status: "answered", answer: "Second", option: 2 });
	});

	it("allows custom-only multiple answers and prevents empty submissions", () => {
		const done = vi.fn();
		const component = new QuestionComponent(
			new TuiMainScreen(new VirtualTerminal()),
			{ ...prompt, multiSelect: true },
			done,
		);
		component.handleInput(enter);
		expect(done).not.toHaveBeenCalled();
		expect(stripAnsi(component.render(80).join("\n"))).toContain("Select at least one");
		for (const key of [down, down, enter, enter]) component.handleInput(key);
		expect(done).not.toHaveBeenCalled();
		for (const key of ["My answer", enter, enter]) component.handleInput(key);
		expect(done).toHaveBeenCalledWith({
			status: "answered",
			answer: "My answer",
			options: [],
			customAnswer: "My answer",
		});
	});

	it("opens an editor directly for open questions and accepts multiline input", () => {
		const done = vi.fn();
		const component = new QuestionComponent(
			new TuiMainScreen(new VirtualTerminal()),
			{ ...prompt, question: "Explain", options: undefined },
			done,
		);
		for (const key of ["First", "\x1b[13;2u", "Second", enter]) component.handleInput(key);
		expect(done).toHaveBeenCalledWith({ status: "answered", answer: "First\nSecond" });
	});

	it("allows skipping an open question by returning from its editor", () => {
		const done = vi.fn();
		const component = new QuestionComponent(
			new TuiMainScreen(new VirtualTerminal()),
			{ ...prompt, question: "Explain", options: undefined },
			done,
		);
		for (const key of [escapeKey, down, enter]) component.handleInput(key);
		expect(done).toHaveBeenCalledExactlyOnceWith({ status: "skipped" });
	});

	it("cancels with Escape, skips explicitly, and cleans up abort listeners", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const done = vi.fn();
		const abort = new AbortController();
		const component = new QuestionComponent(tui, prompt, done, abort.signal);
		component.handleInput("\x03");
		expect(done).not.toHaveBeenCalled();
		component.handleInput(escapeKey);
		abort.abort();
		expect(done).toHaveBeenCalledExactlyOnceWith({ status: "cancelled" });
		const skip = vi.fn();
		const skipped = new QuestionComponent(tui, prompt, skip);
		for (const key of [down, down, down, enter]) skipped.handleInput(key);
		expect(skip).toHaveBeenCalledExactlyOnceWith({ status: "skipped" });
		const aborted = vi.fn();
		const controller = new AbortController();
		new QuestionComponent(tui, prompt, aborted, controller.signal);
		controller.abort();
		expect(aborted).toHaveBeenCalledExactlyOnceWith({ status: "cancelled" });
	});

	it("respects configured toggle and cancel bindings and wraps narrow terminals", () => {
		setKeybindings(new KeybindingsManager({ "app.question.toggle": "ctrl+t", "tui.select.cancel": "ctrl+r" }));
		const done = vi.fn();
		const component = new QuestionComponent(
			new TuiMainScreen(new VirtualTerminal()),
			{ ...prompt, multiSelect: true },
			done,
		);
		component.handleInput(" ");
		component.handleInput("\x14");
		const lines = component.render(24);
		expect(lines.every((line) => visibleWidth(line) <= 24)).toBe(true);
		expect(stripAnsi(lines.join("\n"))).toContain("[x] 1. First");
		component.handleInput(escapeKey);
		expect(done).not.toHaveBeenCalled();
		component.handleInput("\x12");
		expect(done).toHaveBeenCalledWith({ status: "cancelled" });
	});
});
