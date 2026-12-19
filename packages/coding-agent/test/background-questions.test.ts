import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { QUESTION_TRANSCRIPT } from "../src/modes/interactive/collaboration-controls.ts";
import { ShellControls } from "../src/modes/interactive/shell-controls.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext } from "./suite/harness.ts";

function driveQuestion(keys: string[]): ExtensionUIContext["custom"] {
	return async (factory) =>
		new Promise((resolve, reject) => {
			const kb = new KeybindingsManager();
			setKeybindings(kb);
			Promise.resolve(factory(new TuiMainScreen(new VirtualTerminal()), theme, kb, resolve)).then((component) => {
				try {
					component.render(80);
					for (const key of keys) component.handleInput?.(key);
				} catch (error) {
					reject(error);
				}
			}, reject);
		});
}

describe("background question board", () => {
	beforeAll(() => initTheme("dark"));

	it("keeps a deferred multiselect and its draft across reopening, without sending a skipped answer", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-background-questions-"));
		const harness = await createHarness({
			sessionManager: SessionManager.create(directory, join(directory, "sessions")),
		});
		let selections = 0;
		const status = new Map<string, string | undefined>();
		const controls = new ShellControls(
			directory,
			createTestUiContext({
				select: async (_title, options) => (++selections === 1 ? options[0] : undefined),
				custom: driveQuestion([" ", "\x1b[B", "\x1b[B", "\r", "Draft", "\x1b", "\x1b[B", "\x1b[B", "\x1b[B", "\r"]),
				setStatus: (key, value) => {
					status.set(key, value);
				},
			}),
		);
		try {
			await controls.attach(harness.session);
			harness.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("tool_use", {
							action: "question.ask",
							input: {
								question: "Choose scope",
								delivery: "background",
								multiSelect: true,
								options: [{ label: "First" }, { label: "Second" }],
							},
						}),
						fauxToolCall("tool_use", {
							action: "question.ask",
							input: { question: "Another decision", delivery: "background" },
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Independent work completed"),
			]);
			await harness.session.prompt("Ask in the background");
			expect(status.get("background-questions")).toBe(theme.fg("warning", "questions (2)"));
			await controls.collaboration.openQuestions();
			expect(controls.collaboration.answers(harness.session, new Set())).toEqual([]);
			expect(
				harness.session.messages.some(
					(message) => message.role === "custom" && message.customType === "user-question-answered",
				),
			).toBe(false);
			expect(
				harness.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === QUESTION_TRANSCRIPT),
			).toMatchObject([
				{ data: { stage: "asked", question: "Choose scope" } },
				{ data: { stage: "asked", question: "Another decision" } },
				{ data: { stage: "deferred", draft: { selectedOptions: [0], text: "Draft" } } },
			]);
			const path = harness.sessionManager.getSessionFile();
			if (!path) throw new Error("Expected a persisted session");
			const restored = await createHarness({
				provider: "restored-questions",
				sessionManager: SessionManager.open(path),
			});
			let visits = 0;
			const board = vi.fn(async (_title: string, labels: string[]) => (++visits === 1 ? labels[0] : undefined));
			const reopened = new ShellControls(
				directory,
				createTestUiContext({
					select: board,
					custom: driveQuestion(["\x1b[B", "\x1b[B", "\r", " amended", "\r", "\r"]),
					setStatus: (key, value) => {
						status.set(key, value);
					},
				}),
			);
			const unsubscribe = restored.session.subscribe((event) => reopened.onEvent(event));
			try {
				await reopened.attach(restored.session);
				expect(status.get("background-questions")).toBe(theme.fg("warning", "questions (2)"));
				restored.setResponses([fauxAssistantMessage("Received the later answer")]);
				await reopened.collaboration.openQuestions();
				expect(board.mock.calls[0][1][0]).toContain("(answer later)");
				expect(board.mock.calls[1][1]).toEqual(["1. Another decision"]);
				await vi.waitFor(() =>
					expect(restored.session.messages.at(-1)).toMatchObject({
						role: "assistant",
						content: [{ type: "text", text: "Received the later answer" }],
					}),
				);
				expect(
					restored.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom" && entry.customType === QUESTION_TRANSCRIPT),
				).toContainEqual(
					expect.objectContaining({
						data: expect.objectContaining({
							stage: "resolved",
							result: {
								status: "answered",
								answer: "First\nDraft amended",
								options: [1],
								customAnswer: "Draft amended",
							},
						}),
					}),
				);
				expect(status.get("background-questions")).toBe(theme.fg("warning", "questions (1)"));
			} finally {
				unsubscribe();
				await reopened.shutdown(true);
				restored.cleanup();
			}
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("keeps a foreground question waiting after a restart instead of dropping it", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-foreground-questions-"));
		const harness = await createHarness({
			sessionManager: SessionManager.create(directory, join(directory, "sessions")),
		});
		const questionId = "q-restarted";
		harness.sessionManager.appendCustomEntry(QUESTION_TRANSCRIPT, {
			id: questionId,
			question: "Which scope?",
			delivery: "foreground",
			stage: "asked",
			options: [{ label: "Narrow" }, { label: "Broad" }],
			multiSelect: false,
		});
		const status = new Map<string, string | undefined>();
		let asked = 0;
		const controls = new ShellControls(
			directory,
			createTestUiContext({
				select: async (_title, labels) => labels[0],
				custom: (async () => {
					asked++;
					return { status: "answered", answer: "Narrow", options: [0] };
				}) as unknown as ExtensionUIContext["custom"],
				setStatus: (key, value) => {
					status.set(key, value);
				},
			}),
		);
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			await controls.attach(harness.session);
			expect(status.get("background-questions")).toBe(theme.fg("warning", "questions (1)"));
			expect(asked, "recovery must not answer by itself").toBe(0);
			expect(controls.collaboration.answers(harness.session, new Set())).toEqual([]);
			harness.setResponses([fauxAssistantMessage("Continuing with the narrow scope")]);
			await controls.collaboration.openQuestions();
			expect(asked).toBe(1);
			await vi.waitFor(() =>
				expect(harness.session.messages.at(-1)).toMatchObject({
					role: "assistant",
					content: [{ type: "text", text: "Continuing with the narrow scope" }],
				}),
			);
			expect(
				harness.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === QUESTION_TRANSCRIPT)
					.at(-1),
			).toMatchObject({ data: { stage: "resolved", id: questionId, result: { status: "answered" } } });
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
