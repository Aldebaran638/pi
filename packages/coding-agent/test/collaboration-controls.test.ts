import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { QUESTION_TRANSCRIPT, type QuestionTranscript } from "../src/modes/interactive/collaboration-controls.ts";
import { ShellControls } from "../src/modes/interactive/shell-controls.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getToolResult } from "./suite/harness.ts";

function answerQuestion(keys: string[]): ExtensionUIContext["custom"] {
	return async (factory) =>
		new Promise((resolve, reject) => {
			const kb = new KeybindingsManager();
			setKeybindings(kb);
			Promise.resolve(factory(new TuiMainScreen(new VirtualTerminal()), theme, kb, resolve)).then((component) => {
				component.render(80);
				for (const key of keys) component.handleInput?.(key);
			}, reject);
		});
}

describe("interactive plan and questions", () => {
	beforeAll(() => initTheme("dark"));
	it.each(["foreground", "background"] as const)(
		"records multiple choices and custom text for a %s question",
		async (delivery) => {
			const harness = await createHarness();
			const controls = new ShellControls(
				harness.tempDir,
				createTestUiContext({
					select: async (_title, options) => options[0],
					custom: answerQuestion([" ", "\x1b[B", " ", "\x1b[B", "\r", "Also include tests", "\r", "\r"]),
				}),
			);
			try {
				await controls.attach(harness.session);
				harness.setResponses([
					fauxAssistantMessage(
						fauxToolCall("tool_use", {
							action: "question.ask",
							input: {
								question: "What should ship?",
								delivery,
								multiSelect: true,
								options: [{ label: "UI" }, { label: "API" }],
							},
						}),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Continuing"),
				]);
				await harness.session.prompt("Ask about scope");
				if (delivery === "background") await controls.collaboration.openQuestions();
				const result = {
					status: "answered",
					answer: "UI\nAPI\nAlso include tests",
					options: [1, 2],
					customAnswer: "Also include tests",
				};
				expect(
					harness.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom" && entry.customType === QUESTION_TRANSCRIPT),
				).toMatchObject([
					{ data: { stage: "asked", multiSelect: true, delivery } },
					{ data: { stage: "resolved", result } },
				]);
				if (delivery === "foreground")
					expect(getToolResult(harness, "tool_use").content).toEqual([
						{ type: "text", text: JSON.stringify(result) },
					]);
				else expect(controls.collaboration.answers(harness.session, new Set())).toMatchObject([result]);
			} finally {
				await controls.shutdown(true);
				harness.cleanup();
			}
		},
	);
	it("defaults to leaving the plan unapproved and invalidates it on new user input", async () => {
		const harness = await createHarness();
		const review = vi.fn(async (_title: string, options: string[]) => options[0]);
		const notice = vi.fn();
		const controls = new ShellControls(harness.tempDir, createTestUiContext({ select: review, notify: notice }));
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			await controls.attach(harness.session);
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", {
						action: "plan.submit",
						input: { markdown: "## First plan\nUse blue" },
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("I need to revise the plan"),
			]);
			await controls.collaboration.command("Investigate the colors");
			await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(1));
			expect(review.mock.calls[0][1][0]).toBe("Stay in plan mode");
			expect(controls.collaboration.active).toBe(true);
			await harness.session.prompt("Change the color to red");
			await controls.collaboration.command("review");
			expect(review).toHaveBeenCalledTimes(1);
			expect(notice).toHaveBeenCalledWith("No current plan ready for review", "info");
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("tells the model to state impact, recommendation, alternatives and what continues", async () => {
		const harness = await createHarness();
		const controls = new ShellControls(harness.tempDir, createTestUiContext({ select: async (_t, o) => o[0] }));
		try {
			await controls.attach(harness.session);
			const action = controls.collaboration.actions(harness.session).find(([name]) => name === "question.ask")?.[1];
			const description = JSON.stringify(action?.description);
			for (const word of ["impact", "recommended", "alternatives", "independent work continues"])
				expect(description).toContain(word);
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("drops an idle plan review so a switch is not blocked, and offers it again after reattach", async () => {
		const harness = await createHarness();
		const review = vi.fn(async (_title: string, options: string[]) => options[0]);
		const controls = new ShellControls(harness.tempDir, createTestUiContext({ select: review }));
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			await controls.attach(harness.session);
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", { action: "plan.submit", input: { markdown: "## Plan\nShip it" } }),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Plan submitted"),
			]);
			await controls.collaboration.command("Investigate");
			await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(1));
			controls.collaboration.suspendReview();
			await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(1));
			await harness.session.sendCustomMessage({ customType: "noop", content: "settle", display: false });
			expect(review).toHaveBeenCalledTimes(1);
			// The next process has no suspension: the review reappears instead of the plan being lost.
			await controls.collaboration.attach(harness.session);
			await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(2));
			expect(review.mock.calls[1][1][0]).toBe("Stay in plan mode");
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("withholds execution until a late answer has been incorporated into a new plan", async () => {
		const harness = await createHarness();
		const reviews: string[][] = [];
		const ui = createTestUiContext({
			select: async (title, options) => {
				if (title === "Review the proposed plan") {
					reviews.push(options);
					return options[1];
				}
				return options[0];
			},
			custom: answerQuestion(["Use the blue option", "\r"]),
		});
		const controls = new ShellControls(harness.tempDir, ui);
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			await controls.attach(harness.session);
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", {
						action: "question.ask",
						input: { question: "Which color?", delivery: "background" },
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(
					fauxToolCall("tool_use", { action: "plan.submit", input: { markdown: "Initial plan" } }),
					{ stopReason: "toolUse" },
				),
				(context) => {
					expect(JSON.stringify(context.messages)).toContain("Use the blue option");
					return fauxAssistantMessage(
						fauxToolCall("tool_use", { action: "plan.submit", input: { markdown: "Updated blue plan" } }),
						{ stopReason: "toolUse" },
					);
				},
				(context) => {
					expect(JSON.stringify(context.messages)).toContain(
						"The user approved this plan. Execute it in this session.\\n\\nUpdated blue plan",
					);
					return fauxAssistantMessage("Implemented the update");
				},
			]);
			await controls.collaboration.command("Plan the change");
			await vi.waitFor(() =>
				expect(harness.session.messages.at(-1)).toMatchObject({
					role: "assistant",
					content: [{ type: "text", text: "Implemented the update" }],
				}),
			);
			expect(reviews).toHaveLength(2);
			expect(reviews[0]).not.toContain("Execute the plan");
			expect(reviews[1]).toContain("Execute the plan");
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("asks a foreground choice, reviews a plan once, and executes in the original session with its normal model", async () => {
		const harness = await createHarness({
			provider: "collab",
			models: [
				{ id: "normal", reasoning: true },
				{ id: "planner", reasoning: true },
			],
			settings: {
				collaboration: {
					normal: { model: "collab/normal", thinkingLevel: "low" },
					plan: { model: "collab/planner", thinkingLevel: "high" },
				},
			},
		});
		const choose = vi.fn(async (title: string, options: string[]) => {
			if (title === "Review the proposed plan") return "Execute the plan";
			expect(harness.sessionManager.getEntries().at(-1)).toMatchObject({
				type: "custom",
				customType: QUESTION_TRANSCRIPT,
				data: { stage: "asked", delivery: "foreground", question: title },
			});
			return options[0];
		});
		const controls = new ShellControls(
			harness.tempDir,
			createTestUiContext({ select: choose, custom: answerQuestion(["\r"]) }),
		);
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		const sessionId = harness.session.sessionId;
		try {
			await controls.attach(harness.session);
			harness.setResponses([
				(context, _options, _state, model) => {
					expect(model.id).toBe("planner");
					expect(harness.session.thinkingLevel).toBe("high");
					const instructions = JSON.stringify(context.messages);
					expect(instructions).toContain("Plan mode is active");
					expect(instructions).toContain("Wait for the answers and incorporate them before submitting");
					expect(instructions).toContain("Do not leave open questions, choices for the user to make later");
					return fauxAssistantMessage(
						fauxToolCall("tool_use", {
							action: "question.ask",
							input: { question: "Which one?", options: [{ label: "First" }, { label: "Second" }] },
						}),
						{ stopReason: "toolUse" },
					);
				},
				(context) => {
					expect(context.messages).toContainEqual(
						expect.objectContaining({
							role: "toolResult",
							content: [{ type: "text", text: '{"status":"answered","answer":"First","option":1}' }],
						}),
					);
					return fauxAssistantMessage(
						fauxToolCall("tool_use", {
							action: "plan.submit",
							input: { markdown: "## Proposed work\nImplement the first option." },
						}),
						{ stopReason: "toolUse" },
					);
				},
				(context, _options, _state, model) => {
					expect(model.id).toBe("normal");
					expect(harness.session.thinkingLevel).toBe("low");
					expect(harness.session.sessionId).toBe(sessionId);
					expect(JSON.stringify(context.messages)).toContain("The user approved this plan");
					return fauxAssistantMessage("Implemented");
				},
			]);
			await controls.collaboration.command("Plan the work");
			await vi.waitFor(() =>
				expect(harness.session.messages.at(-1)).toMatchObject({
					role: "assistant",
					content: [{ type: "text", text: "Implemented" }],
				}),
			);
			expect(choose.mock.calls.filter(([title]) => title === "Review the proposed plan")).toHaveLength(1);
			const records = harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === QUESTION_TRANSCRIPT);
			const first = records[0];
			const id = first?.type === "custom" ? (first.data as QuestionTranscript).id : undefined;
			expect(id).toEqual(expect.any(String));
			expect(records).toMatchObject([
				{
					data: { id, stage: "asked", question: "Which one?", options: [{ label: "First" }, { label: "Second" }] },
				},
				{ data: { id, stage: "resolved", result: { status: "answered", answer: "First", option: 1 } } },
			]);
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("keeps a plan read-only in permissive mode and restores its mode from the transcript", async () => {
		const harness = await createHarness();
		const ui = createTestUiContext({ select: async (_title, options) => options.at(-1) });
		const controls = new ShellControls(harness.tempDir, ui);
		const restored = new ShellControls(harness.tempDir, ui);
		try {
			await controls.attach(harness.session);
			await controls.selectMode();
			await controls.collaboration.command("");
			expect(
				controls.collaboration.checkPlanTool(harness.session, "bash", "bash", { command: "touch forbidden" }),
			).toContain("Plan mode blocks");
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", { action: "terminal.execute", input: { id: "blocked", command: "exit 0" } }),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Blocked"),
			]);
			await harness.session.prompt("Try running a shell");
			expect(getToolResult(harness, "tool_use").isError).toBe(true);
			expect(controls.running).toBe(0);
			await restored.attach(harness.session);
			expect(restored.collaboration.active).toBe(true);
		} finally {
			await controls.shutdown(true);
			await restored.shutdown(true);
			harness.cleanup();
		}
	});

	it("keeps an open-ended background question through reattach and sends its answer in a new turn", async () => {
		const harness = await createHarness();
		const ui = createTestUiContext({
			select: async (_title, options) => options[0],
			custom: answerQuestion(["My own", "\x1b[13;2u", "multiline answer", "\r"]),
		});
		const controls = new ShellControls(harness.tempDir, ui);
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			await controls.attach(harness.session);
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", {
						action: "question.ask",
						input: { question: "What should change?", delivery: "background" },
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Independent work finished"),
				(context) => {
					expect(JSON.stringify(context.messages)).toContain("multiline answer");
					return fauxAssistantMessage("Saw the answer");
				},
			]);
			await harness.session.prompt("Ask in the background");
			expect(getToolResult(harness, "tool_use").isError).toBe(false);
			expect(harness.getPendingResponseCount()).toBe(1);
			expect(
				harness.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === QUESTION_TRANSCRIPT),
			).toMatchObject([{ data: { stage: "asked", delivery: "background", question: "What should change?" } }]);
			await controls.attach(harness.session);
			await controls.collaboration.openQuestions();
			expect(
				harness.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === QUESTION_TRANSCRIPT),
			).toMatchObject([
				{ data: { stage: "asked" } },
				{ data: { stage: "resolved", result: { status: "answered", answer: "My own\nmultiline answer" } } },
			]);
			await vi.waitFor(() =>
				expect(harness.session.messages.at(-1)).toMatchObject({
					role: "assistant",
					content: [{ type: "text", text: "Saw the answer" }],
				}),
			);
			expect(
				harness.session.messages.filter(
					(message) => message.role === "custom" && message.customType === "user-question-answered",
				),
			).toHaveLength(1);
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});
});
