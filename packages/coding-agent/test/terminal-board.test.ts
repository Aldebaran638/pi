// Covers the unified terminal board, terminal metadata validation, and permission-mode colors.
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { setKeybindings, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ShellControls } from "../src/modes/interactive/shell-controls.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getToolResult } from "./suite/harness.ts";

beforeAll(() => initTheme("dark"));

const invalidTerminals: JsonObject[] = [
	{ name: "Missing description" },
	{ name: " ", description: "Run commands" },
	{ name: "Empty description", description: "\n\t" },
];

describe("terminal board", () => {
	it.each(invalidTerminals)("rejects blank terminal metadata: $name", async (input) => {
		const harness = await createHarness();
		harness.sessionManager.appendCustomEntry("tool-permission-mode", { mode: "allow" });
		const controls = new ShellControls(
			harness.tempDir,
			createTestUiContext({ select: async (_title, options) => options[1] }),
		);
		try {
			await controls.attach(harness.session);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("tool_use", { action: "terminal.open", input }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Correct the metadata"),
			]);
			await harness.session.prompt("Open a terminal");
			expect(getToolResult(harness, "tool_use").isError).toBe(true);
			expect(controls.running).toBe(0);
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("opens the terminal board directly, including an empty session", async () => {
		const harness = await createHarness();
		const snapshots: string[] = [];
		const statuses = new Map<string, string | undefined>();
		const custom: ExtensionUIContext["custom"] = async (factory) =>
			new Promise((resolve, reject) => {
				const kb = new KeybindingsManager();
				setKeybindings(kb);
				Promise.resolve(factory(new TuiMainScreen(new VirtualTerminal()), theme, kb, resolve)).then((component) => {
					try {
						snapshots.push(component.render(80).join("\n"));
						for (const line of component.render(20)) expect(visibleWidth(line)).toBeLessThanOrEqual(20);
						component.handleInput?.("\x1b");
						component.dispose?.();
					} catch (error) {
						component.dispose?.();
						reject(error);
					}
				}, reject);
			});
		const controls = new ShellControls(
			harness.tempDir,
			createTestUiContext({
				custom,
				setStatus: (key, value) => {
					statuses.set(key, value);
				},
			}),
		);
		try {
			await controls.attach(harness.session);
			await controls.openTasks();
			expect(snapshots).toHaveLength(1);
			expect(snapshots[0]).toContain("Persistent terminals");
			expect(snapshots[0]).toContain("No terminals in this session");
			expect(statuses.get("background-shell")).toBe(theme.fg("muted", "terminals (0)"));
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
		}
	});
});

describe("permission status", () => {
	it.each([
		{ index: 0, mode: "strict", color: "success" },
		{ index: 1, mode: "ask", color: "accent" },
		{ index: 2, mode: "allow", color: "warning" },
	] as const)("uses $color for mode $mode", async ({ index, mode, color }) => {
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
