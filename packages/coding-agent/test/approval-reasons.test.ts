// Verifies that interactive approval requires a request-bound explanation without changing automatic permissions.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { ProjectPermissionStore } from "../src/core/tool-permissions.ts";
import { ShellControls } from "../src/modes/interactive/shell-controls.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./suite/harness.ts";

let directory: string;
let workspace: string;
let harness: Harness;
let controls: ShellControls;
let unsubscribe: () => void;
const select = vi.fn(async (_title: string, choices: string[]): Promise<string | undefined> => choices[1]);

beforeAll(() => initTheme("dark"));
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "pi-approval-reasons-"));
	workspace = join(directory, "project");
	mkdirSync(workspace);
	select.mockReset();
	select.mockImplementation(async (_title, choices) => choices[1]);
	harness = await createHarness({ sessionManager: SessionManager.inMemory(workspace) });
	controls = new ShellControls(join(directory, "agent"), createTestUiContext({ select }));
	unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
	await controls.attach(harness.session);
});
afterEach(async () => {
	unsubscribe();
	await controls.shutdown(true);
	harness.cleanup();
	rmSync(directory, { recursive: true, force: true });
});

function call(tool: string, input: JsonObject) {
	return fauxAssistantMessage(fauxToolCall(tool, input), { stopReason: "toolUse" });
}

function explain(
	tool: string,
	input: JsonObject,
	reason = "Check the command output to verify the requested behavior.",
) {
	return call("tool_use", { action: "permission.explain", input: { tool, input, reason } });
}

async function run(responses: FauxResponseStep[]) {
	harness.setResponses([...responses, fauxAssistantMessage("Done")]);
	await harness.session.prompt("Perform the requested operation");
}

describe("approval reasons", () => {
	it("blocks an unexplained request before execution or an approval dialog", async () => {
		const marker = join(directory, "executed");
		await run([call("bash", { command: `touch ${marker}` })]);
		expect(getToolResult(harness, "bash")).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("permission.explain") }],
		});
		expect(existsSync(marker)).toBe(false);
		expect(select).not.toHaveBeenCalled();
	});

	it("displays the supplied purpose and outcome before asking for approval", async () => {
		const input = { command: "printf approved" };
		const reason = "Check command execution; expect the output approved.";
		await run([explain("bash", input, reason), call("bash", input)]);
		expect(getToolResult(harness, "bash").isError).toBe(false);
		expect(select).toHaveBeenCalledTimes(1);
		expect(select.mock.calls[0][0]).toContain(`Reason (AI-provided):\n    ${reason}`);
		expect(select.mock.calls[0][0]).toContain('Arguments: {"command":"printf approved"}');
		expect(harness.session.agent.state.systemPrompt).toContain("Only tool requests requiring user approval");
	});

	it("does not execute or approve anything when an explanation is recorded", async () => {
		await run([explain("bash", { command: "printf approved" })]);
		expect(getToolResult(harness, "tool_use")).toMatchObject({ isError: false, details: { status: "recorded" } });
		expect(
			harness.session.messages.some((message) => message.role === "toolResult" && message.toolName === "bash"),
		).toBe(false);
		expect(select).not.toHaveBeenCalled();
	});

	it("requires identical arguments and the same tool", async () => {
		await run([
			explain("bash", { command: "printf approved" }),
			call("bash", { command: "printf different" }),
			call("tool_use", { action: "terminal.execute", input: { id: "missing", command: "printf approved" } }),
		]);
		expect(getToolResult(harness, "bash").isError).toBe(true);
		expect(getToolResult(harness, "tool_use")).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("Approval reason required for terminal.execute") }],
		});
		expect(select).not.toHaveBeenCalled();
	});

	it("uses effective action names for wrapped tool_use requests", async () => {
		const input = { id: "missing", command: "printf approved" };
		await run([explain("terminal.execute", input), call("tool_use", { action: "terminal.execute", input })]);
		expect(select).toHaveBeenCalledTimes(1);
		expect(select.mock.calls[0][0]).toContain("Approval required for terminal.execute");
		expect(select.mock.calls[0][0]).toContain("Reason (AI-provided)");
	});

	it("does not require reasons for automatically allowed commands", async () => {
		await run([call("bash", { command: "pwd" })]);
		expect(getToolResult(harness, "bash").isError).toBe(false);
		expect(select).not.toHaveBeenCalled();
	});

	it("does not require reasons in allow mode", async () => {
		harness.sessionManager.appendCustomEntry("tool-permission-mode", { mode: "allow" });
		await controls.attach(harness.session);
		await run([call("bash", { command: "printf approved" })]);
		expect(getToolResult(harness, "bash").isError).toBe(false);
		expect(select).not.toHaveBeenCalled();
	});

	it("does not let an explanation override a deny rule", async () => {
		await new ProjectPermissionStore(join(directory, "agent")).save(workspace, { tool: "bash", decision: "deny" });
		const input = { command: "printf approved" };
		await run([explain("bash", input), call("bash", input)]);
		expect(getToolResult(harness, "bash")).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("Permission denied for bash") }],
		});
		expect(select).not.toHaveBeenCalled();
	});

	it("does not require extra fields in third-party tool schemas", async () => {
		const execute = vi.fn(async (_id: string, _input: unknown) => ({
			content: [{ type: "text" as const, text: "deployed" }],
			details: undefined,
		}));
		const other = await createHarness({
			provider: "approval-custom",
			sessionManager: SessionManager.inMemory(workspace),
			initialActiveToolNames: ["deploy"],
			tools: [
				{
					name: "deploy",
					label: "Deploy",
					description: "Deploy a target",
					parameters: Type.Object({ target: Type.String() }, { additionalProperties: false }),
					execute,
				},
			],
		});
		try {
			await controls.attach(other.session);
			other.setResponses([
				explain("deploy", { target: "staging" }, "Deploy staging to verify the requested change."),
				call("deploy", { target: "staging" }),
				fauxAssistantMessage("Done"),
			]);
			await other.session.prompt("Deploy staging");
			expect(getToolResult(other, "deploy").isError).toBe(false);
			expect(execute).toHaveBeenCalledTimes(1);
			expect(execute.mock.calls[0][1]).toEqual({ target: "staging" });
			expect(select).toHaveBeenCalledTimes(1);
		} finally {
			await controls.attach(harness.session);
			other.cleanup();
		}
	});

	it("does not let a reason bypass strict mode", async () => {
		harness.sessionManager.appendCustomEntry("tool-permission-mode", { mode: "strict" });
		await controls.attach(harness.session);
		const input = { command: "printf approved" };
		await run([explain("bash", input), call("bash", input)]);
		expect(getToolResult(harness, "bash")).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("Permission denied for bash") }],
		});
		expect(select).not.toHaveBeenCalled();
	});

	it("does not execute when an explained approval is dismissed", async () => {
		select.mockResolvedValueOnce(undefined);
		const marker = join(directory, "dismissed");
		const input = { command: `touch ${marker}` };
		await run([explain("bash", input), call("bash", input)]);
		expect(getToolResult(harness, "bash")).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("Approval dismissed for bash") }],
		});
		expect(existsSync(marker)).toBe(false);
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("consumes the reason on one approval attempt, not on every repeated call", async () => {
		const input = { command: "printf approved" };
		await run([explain("bash", input), call("bash", input), call("bash", input)]);
		expect(select).toHaveBeenCalledTimes(1);
		expect(getToolResult(harness, "bash")).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("Approval reason required") }],
		});
	});

	it.each([" ", "\u001b[31m\n", "\t", "\u0000", "x".repeat(2049)])(
		"rejects an empty, control-only or overlong explanation (%#)",
		async (reason) => {
			const input = { command: "printf approved" };
			await run([explain("bash", input, reason), call("bash", input)]);
			expect(getToolResult(harness, "tool_use").isError).toBe(true);
			expect(getToolResult(harness, "bash").isError).toBe(true);
			expect(select).not.toHaveBeenCalled();
		},
	);

	it("removes terminal controls before showing the reason", async () => {
		const input = { command: "printf approved" };
		await run([explain("bash", input, "\u001b[31mCheck output\u001b[0m"), call("bash", input)]);
		expect(select.mock.calls[0][0]).toContain("    Check output");
		expect(select.mock.calls[0][0]).not.toContain("\u001b");
	});

	it("discards unused explanations at the end of the turn", async () => {
		const input = { command: "printf approved" };
		await run([explain("bash", input)]);
		await run([call("bash", input)]);
		expect(getToolResult(harness, "bash").isError).toBe(true);
		expect(select).not.toHaveBeenCalled();
	});

	it("discards explanations when switching away from their owning session", async () => {
		const other = await createHarness({
			provider: "approval-other",
			sessionManager: SessionManager.inMemory(workspace),
		});
		const input = { command: "printf approved" };
		try {
			await run([
				explain("bash", input),
				async () => {
					await controls.attach(other.session);
					await controls.attach(harness.session);
					return call("bash", input);
				},
			]);
			expect(getToolResult(harness, "bash").isError).toBe(true);
			expect(select).not.toHaveBeenCalled();
		} finally {
			other.cleanup();
		}
	});

	it("allows explanations for an external read in plan mode without allowing command execution", async () => {
		const path = join(directory, "external.txt");
		writeFileSync(path, "external reference");
		await controls.collaboration.command("");
		const input = { path };
		await run([
			explain("read", input, "Read the external reference to complete the plan."),
			call("read", input),
			explain("bash", { command: "printf approved" }),
			call("bash", { command: "printf approved" }),
		]);
		expect(getToolResult(harness, "read").isError).toBe(false);
		expect(getToolResult(harness, "bash")).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("Plan mode blocks bash") }],
		});
		expect(select).toHaveBeenCalledTimes(1);
	});
});
