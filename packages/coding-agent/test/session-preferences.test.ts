import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { ShellControls } from "../src/modes/interactive/shell-controls.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";

let directory: string;
beforeAll(() => initTheme("dark"));
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "pi-session-preferences-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

async function createSessionHarness(): Promise<Harness> {
	return createHarness({
		provider: "preferences",
		models: [
			{ id: "normal", reasoning: true },
			{ id: "preferred", reasoning: true },
			{ id: "planner", reasoning: true },
		],
		sessionManager: SessionManager.create(directory, join(directory, "sessions")),
		settings: {
			collaboration: {
				normal: { model: "preferences/normal", thinkingLevel: "low" },
				plan: { model: "preferences/planner", thinkingLevel: "high" },
			},
		},
	});
}

async function reopen(harness: Harness) {
	const path = harness.sessionManager.getSessionFile();
	if (!path) throw new Error("Expected a saved session");
	return createAgentSession({
		cwd: directory,
		agentDir: directory,
		modelRuntime: harness.session.modelRuntime,
		settingsManager: harness.settingsManager,
		resourceLoader: harness.session.resourceLoader,
		sessionManager: SessionManager.open(path),
	});
}

describe("session preferences", () => {
	it.each([
		{ index: 0, mode: "strict" },
		{ index: 2, mode: "allow" },
	])(
		"restores $mode, the model and thinking level from disk without leaking to another session",
		async ({ index, mode }) => {
			const harness = await createSessionHarness();
			const statuses = new Map<string, string | undefined>();
			const ui = createTestUiContext({
				select: async (_title, choices) => choices[index],
				setStatus: (key, value) => {
					statuses.set(key, value);
				},
			});
			const original = new ShellControls(directory, ui);
			const restored = new ShellControls(directory, ui);
			try {
				await original.attach(harness.session);
				await original.selectMode();
				await harness.session.setModel(harness.getModel("preferred")!);
				harness.session.setThinkingLevel("high");
				harness.setResponses([fauxAssistantMessage("Saved")]);
				await harness.session.prompt("Remember my preferences");
				const path = harness.sessionManager.getSessionFile()!;
				expect(readFileSync(path, "utf8")).toContain('"customType":"tool-permission-mode"');
				const { session } = await reopen(harness);
				try {
					await restored.attach(session);
					expect(stripAnsi(statuses.get("tool-permissions")!)).toBe(`Permissions: ${mode}`);
					expect(session.model?.id).toBe("preferred");
					expect(session.thinkingLevel).toBe("high");
					const { session: fresh } = await createAgentSession({
						cwd: directory,
						agentDir: directory,
						modelRuntime: harness.session.modelRuntime,
						settingsManager: harness.settingsManager,
						resourceLoader: harness.session.resourceLoader,
						sessionManager: SessionManager.inMemory(directory),
					});
					try {
						await restored.attach(fresh);
						expect(stripAnsi(statuses.get("tool-permissions")!)).toBe("Permissions: ask");
						expect(fresh.model?.id).toBe("normal");
						expect(fresh.thinkingLevel).toBe("low");
						await restored.attach(session);
						expect(stripAnsi(statuses.get("tool-permissions")!)).toBe(`Permissions: ${mode}`);
						expect(session.model?.id).toBe("preferred");
						expect(session.thinkingLevel).toBe("high");
					} finally {
						fresh.dispose();
					}
				} finally {
					session.dispose();
				}
			} finally {
				await original.shutdown(true);
				await restored.shutdown(true);
				harness.cleanup();
			}
		},
	);

	it("does not replace a resumed model with the normal profile when no plan state was recorded", async () => {
		const harness = await createSessionHarness();
		const controls = new ShellControls(directory, createTestUiContext());
		try {
			await harness.session.setModel(harness.getModel("preferred")!);
			harness.session.setThinkingLevel("high");
			harness.setResponses([fauxAssistantMessage("Saved")]);
			await harness.session.prompt("A conversation before collaboration controls were attached");
			const { session } = await reopen(harness);
			try {
				await controls.attach(session);
				expect(session.model?.id).toBe("preferred");
				expect(session.thinkingLevel).toBe("high");
			} finally {
				session.dispose();
			}
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("restores a plan session's effective selection and its saved normal selection on leaving plan mode", async () => {
		const harness = await createSessionHarness();
		const controls = new ShellControls(directory, createTestUiContext());
		const restored = new ShellControls(directory, createTestUiContext());
		try {
			await controls.attach(harness.session);
			await harness.session.setModel(harness.getModel("preferred")!);
			harness.session.setThinkingLevel("high");
			await controls.collaboration.command("");
			harness.session.setThinkingLevel("medium");
			harness.setResponses([fauxAssistantMessage("Investigated")]);
			await harness.session.prompt("Investigate in plan mode");
			const { session } = await reopen(harness);
			try {
				await restored.attach(session);
				expect(restored.collaboration.active).toBe(true);
				expect(session.model?.id).toBe("planner");
				expect(session.thinkingLevel).toBe("medium");
				await restored.collaboration.command("");
				expect(session.model?.id).toBe("preferred");
				expect(session.thinkingLevel).toBe("high");
			} finally {
				session.dispose();
			}
		} finally {
			await controls.shutdown(true);
			await restored.shutdown(true);
			harness.cleanup();
		}
	});
});
