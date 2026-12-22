// Tests model actions, permission boundaries, and the user-operated persistent-terminal panel.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { CURSOR_MARKER, isFocusable, setKeybindings, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionUIContext } from "../src/core/extensions/index.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { TerminalInfo } from "../src/core/persistent-terminal.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { evaluateToolPermission } from "../src/core/tool-permissions.ts";
import { ShellControls } from "../src/modes/interactive/shell-controls.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./suite/harness.ts";

let directory: string;
beforeAll(() => initTheme("dark"));
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "pi-terminal-controls-"));
	vi.stubEnv("HOME", directory);
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

async function call(harness: Harness, action: string, input: JsonObject = {}) {
	harness.setResponses([
		...(["terminal.open", "terminal.execute", "terminal.write", "terminal.close"].includes(action)
			? [
					fauxAssistantMessage(
						fauxToolCall("tool_use", {
							action: "permission.explain",
							input: { tool: action, input, reason: "Exercise the terminal operation and verify its result." },
						}),
						{ stopReason: "toolUse" },
					),
				]
			: []),
		fauxAssistantMessage(fauxToolCall("tool_use", { action, input }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Done"),
	]);
	await harness.session.prompt(action);
	return getToolResult(harness, "tool_use");
}

describe("terminal permissions", () => {
	it("allows read-only actions, but does not infer shell grants for arbitrary terminal input", () => {
		for (const mode of ["strict", "ask", "allow"] as const) {
			for (const tool of ["terminal.list", "terminal.read"]) {
				const request = { tool, workspace: directory, input: { id: "id" } };
				expect(evaluateToolPermission(request, [], mode)).toBe("allow");
				expect(evaluateToolPermission(request, [{ tool, decision: "deny" }], mode)).toBe("deny");
			}
			for (const tool of ["terminal.open", "terminal.execute", "terminal.write", "terminal.close"]) {
				expect(
					evaluateToolPermission(
						{ tool, workspace: directory, input: { data: "pwd\n" } },
						[{ tool: "bash", decision: "allow" }],
						mode,
					),
				).toBe(mode === "strict" ? "deny" : mode);
			}
		}
	});
});

describe.skipIf(process.platform === "win32")("terminal controls", () => {
	it("rediscovers a terminal across turns, reads output, isolates sessions, and closes it", async () => {
		const original = await createHarness({
			provider: "terminal-original",
			sessionManager: SessionManager.inMemory(directory),
		});
		const other = await createHarness({
			provider: "terminal-other",
			sessionManager: SessionManager.inMemory(directory),
		});
		const select = vi.fn(async (_title: string, choices: string[]) => choices[1]);
		const controls = new ShellControls(directory, createTestUiContext({ select }));
		try {
			await controls.attach(original.session);
			expect((await call(original, "terminal.list")).details).toEqual({ terminals: [] });
			const opened = await call(original, "terminal.open", { name: "Work shell", description: "Reuse shell state" });
			expect(opened.isError).toBe(false);
			// This test knows the result schema of terminal.open; generic transcript details are unknown.
			const terminal = opened.details as TerminalInfo;
			expect((await call(original, "terminal.list")).details).toEqual({ terminals: [terminal] });
			expect(
				(
					await call(original, "terminal.write", {
						id: terminal.id,
						data: "printf 'MODEL_%s\\n' OUTPUT; touch terminal-finished\n",
					})
				).isError,
			).toBe(false);
			await vi.waitFor(() => expect(existsSync(join(directory, "terminal-finished"))).toBe(true));
			expect((await call(original, "terminal.read", { id: terminal.id, waitMs: 1000 })).details).toMatchObject({
				id: terminal.id,
				state: "open",
				output: expect.stringContaining("MODEL_OUTPUT"),
				nextOffset: expect.any(Number),
			});
			await controls.attach(other.session);
			expect((await call(other, "terminal.list")).details).toEqual({ terminals: [] });
			for (const action of ["terminal.read", "terminal.write", "terminal.close"]) {
				const input: JsonObject =
					action === "terminal.write" ? { id: terminal.id, data: "exit\n" } : { id: terminal.id };
				expect((await call(other, action, input)).isError).toBe(true);
			}
			await controls.attach(original.session);
			const closed = await call(original, "terminal.close", { id: terminal.id });
			expect(closed).toMatchObject({ isError: false, details: { id: terminal.id, state: "exited" } });
			// 关闭即移除：列表里不再有它，后续读取按未知终端处理。
			expect((await call(original, "terminal.list")).details).toEqual({ terminals: [] });
			expect((await call(original, "terminal.read", { id: terminal.id, offset: 0 })).isError).toBe(true);
		} finally {
			await controls.shutdown(true);
			original.cleanup();
			other.cleanup();
		}
	});

	it("allows discovery and reads in plan mode, blocks mutations, and validates arguments", async () => {
		const harness = await createHarness({ sessionManager: SessionManager.inMemory(directory) });
		const controls = new ShellControls(
			directory,
			createTestUiContext({ select: async (_title, choices) => choices[1] }),
		);
		try {
			await controls.attach(harness.session);
			const opened = await call(harness, "terminal.open", {
				name: "Plan shell",
				description: "Read-only in plan mode",
			});
			const terminal = opened.details as TerminalInfo; // Known terminal.open result schema.
			await controls.collaboration.command("");
			expect((await call(harness, "terminal.list")).isError).toBe(false);
			expect((await call(harness, "terminal.read", { id: terminal.id })).isError).toBe(false);
			for (const [action, input] of [
				["terminal.open", { name: "Blocked", description: "Must not start" }],
				["terminal.execute", { id: terminal.id, command: "exit" }],
				["terminal.write", { id: terminal.id, data: "exit\n" }],
				["terminal.close", { id: terminal.id }],
			] as const)
				expect((await call(harness, action, input)).isError).toBe(true);
			const invalidReads: JsonObject[] = [
				{ id: terminal.id, offset: -1 },
				{ id: terminal.id, waitMs: 10001 },
				{ sessionId: "other" },
			];
			for (const input of invalidReads) {
				expect((await call(harness, "terminal.read", input)).isError).toBe(true);
			}
			expect((await call(harness, "terminal.list", { sessionId: "other" })).isError).toBe(true);
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("asks before exiting with a live terminal and preserves it when exit is cancelled", async () => {
		const harness = await createHarness({ sessionManager: SessionManager.inMemory(directory) });
		let cancelExit = true;
		const controls = new ShellControls(
			directory,
			createTestUiContext({
				select: async (title, choices) => (title.startsWith("Exit Pi") && cancelExit ? choices[0] : choices[1]),
			}),
		);
		try {
			await controls.attach(harness.session);
			expect(
				(await call(harness, "terminal.open", { name: "Keep alive", description: "Survive cancelled exit" }))
					.isError,
			).toBe(false);
			expect(await controls.shutdown(false)).toBe(false);
			expect((await call(harness, "terminal.list")).details).toMatchObject({ terminals: [{ state: "open" }] });
			cancelExit = false;
			expect(await controls.shutdown(false)).toBe(true);
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("keeps output and an inline editor together, preserves drafts, and handles configured control keys", async () => {
		const harness = await createHarness({ sessionManager: SessionManager.inMemory(directory) });
		let visits = 0;
		const snapshots: string[] = [];
		const keybindings = new KeybindingsManager({
			"tui.input.submit": "ctrl+s",
			"app.terminal.interrupt": "ctrl+r",
			"app.terminal.close": "ctrl+k",
		});
		const custom: ExtensionUIContext["custom"] = async (factory) =>
			new Promise((resolve, reject) => {
				setKeybindings(keybindings);
				Promise.resolve(factory(new TuiMainScreen(new VirtualTerminal()), theme, keybindings, resolve)).then(
					async (component) => {
						try {
							visits++;
							expect(component.capturesViewportInput).toBe(true);
							if (isFocusable(component)) component.focused = true;
							if (visits === 2) {
								await vi.waitFor(() => expect(component.render(100).join("\n")).toContain("REFERENCE_OUTPUT"));
								component.handleInput?.(
									"printf 'USER_%s\\n' INPUT; read -r -p 'ANSWER_PROMPT: ' answer; printf 'ANSWER_%s\\n' \"$answer\"",
								);
								const editing = component.render(100).join("\n");
								expect(editing).toContain("REFERENCE_OUTPUT");
								expect(editing).toContain("Command input:");
								expect(editing).toContain(CURSOR_MARKER);
								component.handleInput?.("\x13");
								await vi.waitFor(() => expect(component.render(100).join("\n")).toContain("ANSWER_PROMPT:"));
								component.handleInput?.("yes");
								expect(component.render(100).join("\n")).toContain("ANSWER_PROMPT:");
								component.handleInput?.("\x1b[5~");
								expect(component.render(100).join("\n")).toContain("yes");
								component.handleInput?.("\x1b[6~");
								component.handleInput?.("\x13");
								await vi.waitFor(() => expect(component.render(100).join("\n")).toContain("ANSWER_yes"));
								component.handleInput?.("\x12");
								component.handleInput?.("draft command");
								component.handleInput?.("\x1b");
							} else if (visits === 4) {
								expect(component.render(100).join("\n")).toContain("draft command");
								component.handleInput?.("\x0b");
							} else component.handleInput?.(visits === 1 || visits === 3 ? "\r" : "\x1b");
							snapshots.push(component.render(100).join("\n"));
							for (const line of component.render(20)) expect(visibleWidth(line)).toBeLessThanOrEqual(20);
							component.dispose?.();
						} catch (error) {
							component.dispose?.();
							reject(error);
						}
					},
					reject,
				);
			});
		const editor = vi.fn(async () => undefined);
		const confirm = vi.fn(async () => true);
		const controls = new ShellControls(
			directory,
			createTestUiContext({ custom, editor, confirm, select: async (_title, choices) => choices[1] }),
		);
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			await controls.attach(harness.session);
			const opened = await call(harness, "terminal.open", { name: "User shell", description: "User controls" });
			const terminal = opened.details as TerminalInfo; // Known terminal.open result schema.
			await call(harness, "terminal.write", { id: terminal.id, data: "printf 'REFERENCE_%s\\n' OUTPUT\r" });
			harness.appendResponses([fauxAssistantMessage("Saw completed user command")]);
			await controls.openTasks();
			await harness.session.waitForIdle();
			expect(editor).not.toHaveBeenCalled();
			expect(confirm).toHaveBeenCalledTimes(1);
			expect(snapshots[0]).toContain("Persistent terminals");
			// ctrl+k 关掉终端后，列表里不再保留已关闭的壳。
			expect(snapshots[4]).toContain("No terminals in this session");
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});
});
