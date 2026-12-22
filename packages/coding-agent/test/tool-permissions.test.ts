// Covers approval rules, project grants, and permission persistence across sessions.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import {
	evaluateToolPermission,
	ProjectPermissionStore,
	toolPermissionFingerprint,
} from "../src/core/tool-permissions.ts";
import { ShellControls } from "../src/modes/interactive/shell-controls.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getToolResult } from "./suite/harness.ts";

let directory: string;
beforeAll(() => initTheme("dark"));
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "pi-permissions-test-"));
});
afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("tool permissions", () => {
	it("allows terminal discovery unless explicitly denied", () => {
		const request = { tool: "terminal.list", workspace: directory, input: {} };
		for (const mode of ["strict", "ask", "allow"] as const) {
			expect(evaluateToolPermission(request, [], mode)).toBe("allow");
			expect(evaluateToolPermission(request, [{ tool: "terminal.list", decision: "deny" }], mode)).toBe("deny");
		}
	});

	it("allows tool feedback submission without an approval dialog unless explicitly denied", () => {
		// feedback.submit writes a note to Mobile's own global feedback file, never a project file.
		const request = {
			tool: "feedback.submit",
			workspace: directory,
			input: { text: "grep lacks a context-lines flag" },
		};
		for (const mode of ["strict", "ask", "allow"] as const) {
			expect(evaluateToolPermission(request, [], mode)).toBe("allow");
			expect(evaluateToolPermission(request, [{ tool: "feedback.submit", decision: "deny" }], mode)).toBe("deny");
		}
	});

	it("applies all modes and gives matching deny rules priority across command tools", () => {
		const request = { tool: "bash", workspace: directory, input: { command: "git status --short && mystery" } };
		expect(evaluateToolPermission(request, [], "strict")).toBe("deny");
		expect(evaluateToolPermission(request, [], "ask")).toBe("ask");
		expect(evaluateToolPermission(request, [], "allow")).toBe("allow");
		const rules = [
			{ tool: "bash", decision: "allow" },
			{ tool: "terminal.execute", decision: "deny", match: "mystery" },
		] as const;
		expect(evaluateToolPermission(request, [...rules], "allow")).toBe("deny");
	});

	it("does not infer permissions for shell expansions", () => {
		const request = { tool: "bash", workspace: directory, input: { command: "pwd $(printf x)" } };
		expect(evaluateToolPermission(request, [], "ask")).toBe("ask");
		expect(evaluateToolPermission(request, [], "allow")).toBe("allow");
	});

	it("does not automatically allow files reached through external symlinks", () => {
		symlinkSync(tmpdir(), join(directory, "external"), "dir");
		expect(
			evaluateToolPermission({ tool: "write", workspace: directory, input: { path: "external/new" } }, [], "ask"),
		).toBe("ask");
		expect(
			evaluateToolPermission({ tool: "write", workspace: directory, input: { path: "inside/new" } }, [], "ask"),
		).toBe("allow");
	});

	it("loads exact project grants and requires approval again when a rule changes", async () => {
		const store = new ProjectPermissionStore(join(directory, "agent"));
		const input = { command: "npm run check", id: "terminal-id" };
		await Promise.all([
			store.save(directory, {
				workspace: directory,
				tool: "terminal.execute",
				decision: "allow",
				match: toolPermissionFingerprint(input),
			}),
			store.save(directory, { tool: "bash", decision: "deny", match: "npm install" }),
		]);
		const rules = store.load(directory);
		expect(rules).toHaveLength(2);
		expect(evaluateToolPermission({ tool: "terminal.execute", workspace: directory, input }, rules, "ask")).toBe(
			"allow",
		);
		expect(evaluateToolPermission({ tool: "terminal.execute", workspace: tmpdir(), input }, rules, "ask")).toBe(
			"ask",
		);
		expect(
			evaluateToolPermission(
				{ tool: "terminal.execute", workspace: directory, input: { ...input, id: "another" } },
				rules,
				"ask",
			),
		).toBe("ask");
		const path = join(directory, ".pi", "tool-permissions.json");
		writeFileSync(path, readFileSync(path, "utf8").replace("npm run check", "npm run build"));
		expect(store.load(directory)).toMatchObject([{ tool: "bash", decision: "deny" }]);
	});

	it("remembers a grant when reopening its session and prompts in a different session", async () => {
		mkdirSync(join(directory, ".git"));
		writeFileSync(join(directory, ".git", "HEAD"), "ref: refs/heads/main\n");
		const workspace = join(directory, "nested");
		mkdirSync(workspace);
		const sessionDir = join(directory, "sessions");
		const agentDir = join(directory, "agent");
		const original = SessionManager.create(workspace, sessionDir);
		const select = vi.fn(async (_title: string, choices: string[]) => choices[2]);
		const ui = createTestUiContext({ select });
		async function runCommand(sessionManager: SessionManager, reason?: string) {
			const harness = await createHarness({ sessionManager });
			const controls = new ShellControls(agentDir, ui);
			try {
				await controls.attach(harness.session);
				harness.setResponses([
					...(reason
						? [
								fauxAssistantMessage(
									fauxToolCall("tool_use", {
										action: "permission.explain",
										input: { tool: "bash", input: { command: "printf approved" }, reason },
									}),
									{ stopReason: "toolUse" },
								),
							]
						: []),
					fauxAssistantMessage(fauxToolCall("bash", { command: "printf approved" }), { stopReason: "toolUse" }),
					fauxAssistantMessage("Done"),
				]);
				await harness.session.prompt("Run the command");
				expect(getToolResult(harness, "bash").isError).toBe(false);
			} finally {
				await controls.shutdown(true);
				harness.cleanup();
			}
		}
		await runCommand(original, "Verify that the session grant permits this command.");
		expect(select).toHaveBeenCalledTimes(1);
		const path = join(directory, ".pi", "tool-permissions.json");
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject([{ sessionId: original.getSessionId() }]);
		expect(existsSync(join(workspace, ".pi", "tool-permissions.json"))).toBe(false);
		const sessionFile = original.getSessionFile();
		if (!sessionFile) throw new Error("Expected a saved session");
		await runCommand(SessionManager.open(sessionFile));
		expect(select).toHaveBeenCalledTimes(1);
		await runCommand(SessionManager.create(workspace, sessionDir), "Verify approval in a new session.");
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("stops the turn and records the reason when the user denies an approval", async () => {
		const harness = await createHarness({ sessionManager: SessionManager.inMemory(directory) });
		const select = vi.fn(async (_title: string, choices: string[]) => choices[0]);
		const notify = vi.fn();
		const controls = new ShellControls(directory, createTestUiContext({ select, notify }));
		try {
			await controls.attach(harness.session);
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", {
						action: "permission.explain",
						input: {
							tool: "bash",
							input: { command: "printf denied" },
							reason: "Test the user's denial of a command.",
						},
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(
					[
						fauxToolCall("bash", { command: "pwd" }, { id: "before" }),
						fauxToolCall("bash", { command: "printf denied" }, { id: "denied" }),
						fauxToolCall("bash", { command: "printf after" }, { id: "after" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Ready to continue"),
			]);
			await harness.session.prompt("Run three tools");
			expect(harness.getPendingResponseCount()).toBe(1);
			expect(select).toHaveBeenCalledTimes(1);
			expect(notify).toHaveBeenCalledWith("User denied permission for bash. Turn stopped.", "warning");
			const results = harness.sessionManager
				.getEntries()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
				);
			expect(results).toMatchObject([
				{ toolName: "tool_use", isError: false, details: { status: "recorded" } },
				{ toolCallId: "before", isError: true, content: [{ text: "Operation aborted" }] },
				{ toolCallId: "denied", isError: true, content: [{ text: "User denied permission for bash." }] },
				{ toolCallId: "after", isError: true, content: [{ text: "Operation aborted" }] },
			]);
			await harness.session.prompt("Continue without those tools");
			expect(harness.getPendingResponseCount()).toBe(0);
		} finally {
			await controls.shutdown(true);
			harness.cleanup();
		}
	});
});
