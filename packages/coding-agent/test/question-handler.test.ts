import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { QuestionAnswer, QuestionHandler } from "../src/core/questions.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createToolUse } from "../src/core/tool-use.ts";
import {
	CollaborationControls,
	type CollaborationUIContext,
	QUESTION_TRANSCRIPT,
} from "../src/modes/interactive/collaboration-controls.ts";
import { createHarness, getToolResult } from "./suite/harness.ts";

function createUi(): CollaborationUIContext {
	return {
		select: async () => undefined,
		editor: async () => undefined,
		notify: () => {},
		setStatus: () => {},
	};
}

describe("question handler", () => {
	it.each<{ input: JsonObject; multiSelect: boolean; answer: QuestionAnswer }>([
		{
			input: { question: "Choose one", options: [{ label: "First", description: "Details" }, { label: "Second" }] },
			multiSelect: false,
			answer: { status: "answered", answer: "Second", option: 2 } satisfies QuestionAnswer,
		},
		{
			input: { question: "Choose several", options: [{ label: "First" }, { label: "Second" }], multiSelect: true },
			multiSelect: true,
			answer: {
				status: "answered",
				answer: "First\nSecond\nCustom",
				options: [1, 2],
				customAnswer: "Custom",
			} satisfies QuestionAnswer,
		},
		{
			input: { question: "Explain" },
			multiSelect: false,
			answer: { status: "answered", answer: "First line\nSecond line" } satisfies QuestionAnswer,
		},
	])(
		"delivers $input.question without a custom TUI and records its answer",
		async ({ input, multiSelect, answer }) => {
			const harness = await createHarness();
			const ask = vi.fn<QuestionHandler>(async (request) => {
				expect(request).toEqual({
					id: expect.any(String),
					question: input.question,
					options: input.options,
					multiSelect,
					canDefer: false,
					draft: undefined,
				});
				expect(harness.sessionManager.getEntries().at(-1)).toMatchObject({
					type: "custom",
					customType: QUESTION_TRANSCRIPT,
					data: { stage: "asked", id: request.id },
				});
				return answer;
			});
			const controls = new CollaborationControls(createUi(), () => {}, ask);
			try {
				await controls.attach(harness.session);
				harness.session.setInteractiveHooks({
					tool: createToolUse(new Map(controls.actions(harness.session))),
					approve: async () => undefined,
					takeNotice: () => undefined,
					getPrompt: () => controls.prompt(harness.session),
				});
				harness.setResponses([
					fauxAssistantMessage(fauxToolCall("tool_use", { action: "question.ask", input }), {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("Continued after answer"),
				]);
				await harness.session.prompt("Ask the user");
				expect(ask).toHaveBeenCalledTimes(1);
				expect(getToolResult(harness, "tool_use").details).toEqual(answer);
				expect(harness.sessionManager.getEntries()).toContainEqual(
					expect.objectContaining({
						type: "custom",
						customType: QUESTION_TRANSCRIPT,
						data: expect.objectContaining({ id: ask.mock.calls[0][0].id, stage: "resolved", result: answer }),
					}),
				);
			} finally {
				controls.shutdown();
				harness.cleanup();
			}
		},
	);

	it("restores a deferred background question and its draft for another client", async () => {
		// A persisted file is needed to verify the same restore path used on reconnect.
		const directory = mkdtempSync(join(tmpdir(), "pi-question-handler-"));
		const manager = SessionManager.create(directory, join(directory, "sessions"));
		const original = await createHarness({ provider: "question-original", sessionManager: manager });
		const draft = { selectedOptions: [1], customAnswer: "Saved", text: "Unsubmitted edit" };
		const ask = vi.fn<QuestionHandler>(async () => ({ status: "deferred", draft }));
		let selections = 0;
		const controls = new CollaborationControls(
			{ ...createUi(), select: async (_title, labels) => (selections++ === 0 ? labels[0] : undefined) },
			() => {},
			ask,
		);
		try {
			await controls.attach(original.session);
			original.session.setInteractiveHooks({
				tool: createToolUse(new Map(controls.actions(original.session))),
				approve: async () => undefined,
				takeNotice: () => undefined,
				getPrompt: () => controls.prompt(original.session),
			});
			original.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", {
						action: "question.ask",
						input: {
							question: "Choose later",
							options: [{ label: "First" }, { label: "Second" }],
							multiSelect: true,
							delivery: "background",
						},
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Independent work"),
			]);
			await original.session.prompt("Ask in background");
			expect(ask).not.toHaveBeenCalled();
			await controls.openQuestions();
			const request = ask.mock.calls[0][0];
			expect(request).toMatchObject({ multiSelect: true, canDefer: true });
			expect(controls.answers(original.session, new Set())).toEqual([]);
			expect(original.sessionManager.getEntries().at(-1)).toMatchObject({
				type: "custom",
				data: { stage: "deferred", id: request.id, draft },
			});
			expect(original.getPendingResponseCount()).toBe(0);

			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			const restored = await createHarness({
				provider: "question-restored",
				sessionManager: SessionManager.open(file),
			});
			const answer: QuestionAnswer = {
				status: "answered",
				answer: "Second\nSaved",
				options: [2],
				customAnswer: "Saved",
			};
			const restoredAsk = vi.fn<QuestionHandler>(async () => answer);
			const reopened = new CollaborationControls(
				{ ...createUi(), select: async (_title, labels) => labels[0] },
				() => {},
				restoredAsk,
			);
			try {
				await reopened.attach(restored.session);
				await reopened.openQuestions();
				expect(restoredAsk).toHaveBeenCalledExactlyOnceWith({ ...request, draft }, undefined);
				expect(reopened.answers(restored.session, new Set())).toEqual([
					{ id: request.id, question: request.question, ...answer },
				]);
				expect(restored.sessionManager.getEntries().at(-1)).toMatchObject({
					type: "custom",
					data: { id: request.id, stage: "resolved", result: answer },
				});
			} finally {
				reopened.shutdown();
				restored.cleanup();
			}
		} finally {
			controls.shutdown();
			original.cleanup();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("forwards cancellation and ignores a response returned after abort", async () => {
		const harness = await createHarness();
		const abort = new AbortController();
		const ask = vi.fn<QuestionHandler>(async (_request, signal) => {
			expect(signal).toBe(abort.signal);
			abort.abort();
			return { status: "answered", answer: "Too late" };
		});
		const controls = new CollaborationControls(createUi(), () => {}, ask);
		try {
			await controls.attach(harness.session);
			const action = new Map(controls.actions(harness.session)).get("question.ask");
			if (!action) throw new Error("Expected question.ask");
			expect(await action.execute({ question: "Cancelled" }, abort.signal)).toEqual({ status: "cancelled" });
			expect(ask).toHaveBeenCalledTimes(1);
			expect(await action.execute({ question: "Already cancelled" }, abort.signal)).toEqual({ status: "cancelled" });
			expect(ask).toHaveBeenCalledTimes(1);
		} finally {
			controls.shutdown();
			harness.cleanup();
		}
	});

	it("rejects a deferred foreground response instead of losing the question", async () => {
		const harness = await createHarness();
		const controls = new CollaborationControls(
			createUi(),
			() => {},
			async () => ({
				status: "deferred",
				draft: { selectedOptions: [], customAnswer: "", text: "" },
			}),
		);
		try {
			await controls.attach(harness.session);
			const action = new Map(controls.actions(harness.session)).get("question.ask");
			if (!action) throw new Error("Expected question.ask");
			await expect(action.execute({ question: "Must answer now" })).rejects.toThrow(
				"Foreground questions cannot be deferred",
			);
			expect(harness.sessionManager.getEntries().at(-1)).toMatchObject({ type: "custom", data: { stage: "asked" } });
		} finally {
			controls.shutdown();
			harness.cleanup();
		}
	});
});
