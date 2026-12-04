import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { setKeybindings, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ShellJob } from "../src/core/background-shell.ts";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ShellControls } from "../src/modes/interactive/shell-controls.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getToolResult } from "./suite/harness.ts";

const invalidTasks: Record<string, string>[] = [
	{ name: "Missing description", command: "sleep 60" },
	{ name: " ", description: "Run a task", command: "sleep 60" },
	{ name: "Empty description", description: "\n\t", command: "sleep 60" },
];

describe("shell task board", () => {
	beforeAll(() => initTheme("dark"));

	it.each(invalidTasks)("rejects missing or blank task metadata: $name", async (input) => {
		const harness = await createHarness();
		const controls = new ShellControls(
			harness.tempDir,
			createTestUiContext({ select: async (_title, options) => options[1] }),
		);
		try {
			await controls.attach(harness.session);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("tool_use", { action: "shell.start", input }), { stopReason: "toolUse" }),
				fauxAssistantMessage("Correct the metadata"),
			]);
			await harness.session.prompt("Start a task");
			expect(getToolResult(harness, "tool_use").isError).toBe(true);
			expect(controls.running).toBe(0);
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it.skipIf(process.platform === "win32")(
		"shows colored states, descriptions, commands and an empty board",
		async () => {
			const harness = await createHarness();
			const snapshots: (readonly string[])[] = [];
			let visits = 0;
			const custom: ExtensionUIContext["custom"] = async (factory) =>
				new Promise((resolve, reject) => {
					const kb = new KeybindingsManager({ "app.shell.toggleCompleted": "ctrl+r" });
					setKeybindings(kb);
					Promise.resolve(factory(new TuiMainScreen(new VirtualTerminal()), theme, kb, resolve)).then(
						async (component) => {
							try {
								snapshots.push(component.render(80));
								for (const line of component.render(20)) expect(visibleWidth(line)).toBeLessThanOrEqual(20);
								visits++;
								if (visits === 2 || visits === 4) {
									component.handleInput?.("\x12");
									snapshots.push(component.render(80));
								}
								if (visits === 4) {
									writeFileSync(join(harness.tempDir, "release"), "");
									await vi.waitFor(() => expect(controls.running).toBe(0));
									snapshots.push(component.render(80));
								}
								component.handleInput?.(visits === 2 ? "\r" : "\x1b");
								component.dispose?.();
							} catch (error) {
								reject(error);
							}
						},
						reject,
					);
				});
			const statuses = new Map<string, string>();
			const controls = new ShellControls(
				harness.tempDir,
				createTestUiContext({
					custom,
					select: async (_title, options) => options[1],
					setStatus: (key, value) => {
						if (value) statuses.set(key, value);
						else statuses.delete(key);
					},
				}),
			);
			try {
				await controls.attach(harness.session);
				expect(statuses.get("background-shell")).toBe(theme.fg("muted", "shell (0)"));
				await controls.openTasks();
				expect(snapshots[0].join("\n")).toContain("No running background shell tasks");
				const directory = join(harness.tempDir, "background-shell", `session-${harness.session.sessionId}`);
				mkdirSync(directory, { recursive: true });
				for (const [index, state] of (["success", "failed", "stopped"] as const).entries()) {
					const job: ShellJob = {
						id: `a${index}`,
						sessionId: harness.session.sessionId,
						name: `${state} task`,
						description: `A ${state} example`,
						command: "pwd",
						cwd: harness.tempDir,
						startedAt: Date.now(),
						finishedAt: Date.now(),
						state,
						output: "",
						reported: true,
					};
					writeFileSync(join(directory, `${job.id}.json`), JSON.stringify(job));
				}
				await controls.attach(harness.session);
				expect(statuses.get("background-shell")).toBe(theme.fg("muted", "shell (0)"));
				harness.setResponses([
					fauxAssistantMessage(
						fauxToolCall("tool_use", {
							action: "shell.start",
							input: {
								name: "Watch output",
								description: "Read a greeting, then wait for cancellation",
								command: "printf hello; while ! test -f release; do sleep 0.01; done",
								cwd: harness.tempDir,
							},
						}),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Started"),
					fauxAssistantMessage("Completed"),
				]);
				await harness.session.prompt("Start a task");
				expect(getToolResult(harness, "tool_use").isError).toBe(false);
				expect(statuses.get("background-shell")).toBe(theme.fg("warning", "shell (1)"));
				await controls.openTasks();
				const running = snapshots[1].join("\n");
				expect(running).toContain("Watch output");
				expect(running).not.toContain("success task");
				expect(running).not.toContain("failed task");
				expect(running).not.toContain("stopped task");
				expect(running).toContain("ctrl+r show completed");
				const board = snapshots[2].join("\n");
				for (const [state, color] of [
					["running", "warning"],
					["success", "success"],
					["failed", "error"],
					["stopped", "dim"],
				] as const)
					expect(board).toContain(theme.fg(color, state));
				expect(board).toContain("Read a greeting, then wait for cancellation");
				expect(snapshots[3].join("\n")).toContain("$ printf hello; while ! test -f release; do sleep 0.01; done");
				expect(snapshots[3].join("\n")).toContain("Read a greeting, then wait for cancellation");
				expect(snapshots[4].join("\n")).toContain("success task");
				expect(snapshots[5].join("\n")).not.toContain("success task");
				expect(snapshots[6].join("\n")).toContain("No running background shell tasks");
				expect(snapshots[6].join("\n")).not.toContain("Watch output");
				expect(statuses.get("background-shell")).toBe(theme.fg("muted", "shell (0)"));
			} finally {
				await controls.shutdown(true);
				harness.cleanup();
			}
		},
	);

	it.each([
		{ index: 0, mode: "strict", color: "success" },
		{ index: 1, mode: "ask", color: "accent" },
		{ index: 2, mode: "allow", color: "warning" },
	] as const)("uses theme color $color for permission mode $mode", async ({ index, mode, color }) => {
		const harness = await createHarness();
		const statuses = new Map<string, string | undefined>();
		const controls = new ShellControls(
			harness.tempDir,
			createTestUiContext({
				select: async (_title, choices) => choices[index],
				setStatus: (key, value) => {
					statuses.set(key, value);
				},
			}),
		);
		try {
			await controls.attach(harness.session);
			await controls.selectMode();
			expect(statuses.get("tool-permissions")).toBe(theme.fg(color, `Permissions: ${mode}`));
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
		}
	});
});
