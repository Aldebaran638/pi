// Verifies completion-driven, once-only model notifications without waking on intermediate output.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalInfo } from "../src/core/persistent-terminal.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { ShellControls } from "../src/modes/interactive/shell-controls.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./suite/harness.ts";

let directory: string;
beforeAll(() => initTheme("dark"));
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "pi-terminal-notice-"));
	vi.stubEnv("HOME", directory);
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

async function open(harness: Harness): Promise<TerminalInfo> {
	harness.setResponses([
		fauxAssistantMessage(
			fauxToolCall("tool_use", {
				action: "terminal.open",
				input: { name: "Command shell", description: "Track completion" },
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Opened"),
	]);
	await harness.session.prompt("Open terminal");
	expect(getToolResult(harness, "tool_use").isError).toBe(false);
	return getToolResult(harness, "tool_use").details as TerminalInfo; // Known terminal.open result schema.
}

function execute(id: string, command: string) {
	return fauxToolCall("tool_use", { action: "terminal.execute", input: { id, command } });
}

describe.skipIf(process.platform === "win32")("terminal completion notices", () => {
	it("does not wake on intermediate output and reports one completed command with its exit code", async () => {
		const harness = await createHarness({ sessionManager: SessionManager.inMemory(directory) });
		harness.sessionManager.appendCustomEntry("tool-permission-mode", { mode: "allow" });
		const controls = new ShellControls(
			directory,
			createTestUiContext({ select: async (_title, choices) => choices[1] }),
		);
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			await controls.attach(harness.session);
			const terminal = await open(harness);
			harness.setResponses([
				fauxAssistantMessage(
					execute(
						terminal.id,
						"printf intermediate; touch started; while ! test -f release; do sleep 0.02; done; printf FINAL_RESULT; false",
					),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Started"),
				(context) => {
					const messages = JSON.stringify(context.messages);
					expect(messages.match(/Terminal command results/g)).toHaveLength(1);
					expect(messages).toContain("exit 1");
					expect(messages).toContain("FINAL_RESULT");
					return fauxAssistantMessage("Saw the completed result");
				},
			]);
			await harness.session.prompt("Run the command");
			await vi.waitFor(() => expect(existsSync(join(directory, "started"))).toBe(true));
			expect(controls.running).toBe(1);
			expect(harness.getPendingResponseCount()).toBe(1);
			expect(
				harness.session.messages.filter(
					(message) => message.role === "custom" && message.customType === "terminal-command-finished",
				),
			).toHaveLength(0);
			writeFileSync(join(directory, "release"), "");
			await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
			await harness.session.waitForIdle();
			await controls.attach(harness.session);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(controls.running).toBe(0);
			expect(
				harness.session.messages.filter(
					(message) => message.role === "custom" && message.customType === "terminal-command-finished",
				),
			).toHaveLength(1);
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("batches commands completing while the model is streaming", async () => {
		const harness = await createHarness({ sessionManager: SessionManager.inMemory(directory) });
		harness.sessionManager.appendCustomEntry("tool-permission-mode", { mode: "allow" });
		const controls = new ShellControls(
			directory,
			createTestUiContext({ select: async (_title, choices) => choices[1] }),
		);
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			await controls.attach(harness.session);
			const first = await open(harness);
			const second = await open(harness);
			harness.setResponses([
				fauxAssistantMessage(
					[
						execute(first.id, "sleep 0.1; printf FIRST_RESULT"),
						execute(second.id, "sleep 0.2; printf SECOND_RESULT"),
					],
					{ stopReason: "toolUse" },
				),
				async () => {
					await vi.waitFor(() => expect(controls.running).toBe(0));
					return fauxAssistantMessage(fauxToolCall("tool_use", { action: "terminal.list", input: {} }), {
						stopReason: "toolUse",
					});
				},
				(context) => {
					const messages = JSON.stringify(context.messages);
					expect(messages.match(/Terminal command results/g)).toHaveLength(1);
					expect(messages).toContain("FIRST_RESULT");
					expect(messages).toContain("SECOND_RESULT");
					return fauxAssistantMessage("Both completed");
				},
			]);
			await harness.session.prompt("Run both");
			expect(harness.getPendingResponseCount()).toBe(0);
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("keeps the command through abort and delivers completion only to its original session", async () => {
		const original = await createHarness({
			provider: "terminal-notice-original",
			sessionManager: SessionManager.inMemory(directory),
		});
		const other = await createHarness({
			provider: "terminal-notice-other",
			sessionManager: SessionManager.inMemory(directory),
		});
		original.sessionManager.appendCustomEntry("tool-permission-mode", { mode: "allow" });
		const statuses = new Map<string, string | undefined>();
		const controls = new ShellControls(
			directory,
			createTestUiContext({
				select: async (_title, choices) => choices[1],
				setStatus: (key, value) => {
					statuses.set(key, value);
				},
			}),
		);
		const unsubscribe = original.session.subscribe((event) => controls.onEvent(event));
		try {
			await controls.attach(original.session);
			const terminal = await open(original);
			original.setResponses([
				fauxAssistantMessage(
					execute(terminal.id, "while ! test -f release; do sleep 0.02; done; printf ORIGINAL_RESULT"),
					{ stopReason: "toolUse" },
				),
				async (_context, options) => {
					await new Promise<void>((resolve) => {
						if (options?.signal?.aborted) resolve();
						else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return fauxAssistantMessage("Interrupted response");
				},
				fauxAssistantMessage("Completed in original session"),
			]);
			const run = original.session.prompt("Run command");
			await vi.waitFor(() => expect(original.getPendingResponseCount()).toBe(1));
			await original.session.abort();
			await run;
			expect(controls.running).toBe(1);
			expect(statuses.get("background-shell")).toBe(theme.fg("warning", "terminals (1)"));
			await controls.attach(other.session);
			expect(statuses.get("background-shell")).toBe(theme.fg("muted", "terminals (0)"));
			writeFileSync(join(directory, "release"), "");
			await vi.waitFor(() => expect(controls.running).toBe(0));
			expect(other.session.messages).toHaveLength(0);
			expect(original.getPendingResponseCount()).toBe(1);
			await controls.attach(original.session);
			await vi.waitFor(() => expect(original.getPendingResponseCount()).toBe(0));
			await original.session.waitForIdle();
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			original.cleanup();
			other.cleanup();
		}
	});
});
