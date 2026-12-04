import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundShell } from "../src/core/background-shell.ts";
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
	directory = mkdtempSync(join(tmpdir(), "pi-shell-test-"));
});
afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("tool permissions", () => {
	it("applies all three modes and gives matching deny rules priority", () => {
		const request = { tool: "bash", workspace: directory, input: { command: "git status --short && mystery" } };
		expect(evaluateToolPermission(request, [], "strict")).toBe("deny");
		expect(evaluateToolPermission(request, [], "ask")).toBe("ask");
		expect(evaluateToolPermission(request, [], "allow")).toBe("allow");
		expect(
			evaluateToolPermission(
				request,
				[
					{ tool: "bash", decision: "allow" },
					{ tool: "bash", decision: "deny", match: "mystery" },
				],
				"allow",
			),
		).toBe("deny");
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
		const input = { command: "npm run check", cwd: "packages" };
		await Promise.all([
			store.save(directory, {
				workspace: directory,
				tool: "shell.start",
				decision: "allow",
				match: toolPermissionFingerprint(input),
			}),
			store.save(directory, { tool: "bash", decision: "deny", match: "npm install" }),
		]);
		const rules = store.load(directory);
		expect(rules).toHaveLength(2);
		expect(evaluateToolPermission({ tool: "shell.start", workspace: directory, input }, rules, "ask")).toBe("allow");
		expect(evaluateToolPermission({ tool: "shell.start", workspace: tmpdir(), input }, rules, "ask")).toBe("ask");
		expect(
			evaluateToolPermission(
				{ tool: "shell.start", workspace: directory, input: { ...input, cwd: "." } },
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

		async function runCommand(sessionManager: SessionManager) {
			const harness = await createHarness({ sessionManager });
			const controls = new ShellControls(agentDir, ui);
			try {
				await controls.attach(harness.session);
				harness.setResponses([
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

		await runCommand(original);
		expect(select).toHaveBeenCalledTimes(1);
		const path = join(directory, ".pi", "tool-permissions.json");
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject([{ sessionId: original.getSessionId() }]);
		expect(existsSync(join(workspace, ".pi", "tool-permissions.json"))).toBe(false);
		const sessionFile = original.getSessionFile();
		if (!sessionFile) throw new Error("Expected a saved session");
		await runCommand(SessionManager.open(sessionFile));
		expect(select).toHaveBeenCalledTimes(1);
		await runCommand(SessionManager.create(workspace, sessionDir));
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

describe.skipIf(process.platform === "win32")("background shell", () => {
	it("batches jobs that complete while a response is streaming", async () => {
		const harness = await createHarness({ sessionManager: SessionManager.inMemory(directory) });
		const controls = new ShellControls(
			directory,
			createTestUiContext({ select: async (_title, choices) => choices[1] }),
		);
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			controls.attach(harness.session);
			harness.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("tool_use", {
							action: "shell.start",
							input: { name: "First job", description: "Wait briefly", command: "sleep 0.1" },
						}),
						fauxToolCall("tool_use", {
							action: "shell.start",
							input: { name: "Second job", description: "Wait a little longer", command: "sleep 0.3" },
						}),
					],
					{ stopReason: "toolUse" },
				),
				async () => {
					await vi.waitFor(() => expect(controls.running).toBe(0));
					return fauxAssistantMessage(
						fauxToolCall("tool_use", { action: "shell.status", input: { id: "missing" } }),
						{ stopReason: "toolUse" },
					);
				},
				(context) => {
					const messages = JSON.stringify(context.messages);
					expect(messages.match(/Background shell results/g)).toHaveLength(1);
					expect(messages).toMatch(/Background shell results.*First job.*Second job/);
					return fauxAssistantMessage("Done");
				},
			]);
			await harness.session.prompt("Start both jobs");
			expect(harness.getPendingResponseCount()).toBe(0);
			expect(harness.session.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [expect.objectContaining({ type: "text", text: "Done" })],
			});
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("keeps a running job after abort and delivers its result only to the originating session", async () => {
		const original = await createHarness({
			provider: "shell-original",
			sessionManager: SessionManager.inMemory(directory),
		});
		const other = await createHarness({
			provider: "shell-other",
			sessionManager: SessionManager.inMemory(directory),
		});
		const controls = new ShellControls(
			directory,
			createTestUiContext({ select: async (_title, choices) => choices[1] }),
		);
		const unsubscribe = original.session.subscribe((event) => controls.onEvent(event));
		const release = join(original.sessionManager.getCwd(), "release-shell-task");
		try {
			controls.attach(original.session);
			original.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", {
						action: "shell.start",
						input: {
							name: "Esc test",
							description: "Wait for a release file and report the result",
							command: "while ! test -f release-shell-task; do sleep 0.05; done; printf result",
						},
					}),
					{ stopReason: "toolUse" },
				),
				async (_context, options) => {
					await new Promise<void>((resolve) => {
						if (options?.signal?.aborted) resolve();
						else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return fauxAssistantMessage("Interrupted");
				},
				fauxAssistantMessage("Completed in original session"),
			]);
			const run = original.session.prompt("Start");
			await vi.waitFor(() => expect(original.getPendingResponseCount()).toBe(1));
			await original.session.abort();
			await run;
			expect(controls.running).toBe(1);
			controls.attach(other.session);
			writeFileSync(release, "");
			await vi.waitFor(() => expect(controls.running).toBe(0));
			expect(original.getPendingResponseCount()).toBe(1);
			expect(other.session.messages).toHaveLength(0);
			controls.attach(original.session);
			await vi.waitFor(() => {
				expect(original.getPendingResponseCount()).toBe(0);
				expect(
					original.session.messages.filter(
						(message) => message.role === "custom" && message.customType === "background-shell-finished",
					),
				).toHaveLength(1);
			});
			await original.session.waitForIdle();
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			rmSync(release, { force: true });
			original.cleanup();
			other.cleanup();
		}
	});

	it("validates tool_use, approves only the actual action, and wakes an idle model on exit", async () => {
		const harness = await createHarness();
		const ui = createTestUiContext({ select: async (_title, choices) => choices[1] });
		const controls = new ShellControls(directory, ui);
		const unsubscribe = harness.session.subscribe((event) => controls.onEvent(event));
		try {
			controls.attach(harness.session);
			expect(harness.session.getActiveToolNames()).toContain("tool_use");
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", {
						action: "shell.start",
						input: {
							name: "Long task",
							description: "Wait and print a result",
							command: "sleep 0.3; printf result",
						},
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Started"),
				(context) => {
					expect(JSON.stringify(context.messages)).toContain("Background shell results");
					return fauxAssistantMessage("Saw the result");
				},
			]);
			await harness.session.prompt("Start");
			expect(getToolResult(harness, "tool_use").isError).toBe(false);
			await vi.waitFor(() =>
				expect(harness.session.messages).toContainEqual(
					expect.objectContaining({
						role: "assistant",
						content: expect.arrayContaining([expect.objectContaining({ type: "text", text: "Saw the result" })]),
					}),
				),
			);
			await harness.session.waitForIdle();
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("tool_use", {
						action: "shell.status",
						input: { id: 42 },
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Invalid args"),
			]);
			await harness.session.prompt("Bad input");
			expect(getToolResult(harness, "tool_use").isError).toBe(true);
		} finally {
			unsubscribe();
			await controls.shutdown(true);
			harness.cleanup();
		}
	});

	it("starts immediately, gathers both streams, and restores outcomes for the owning session", async () => {
		const storageError = vi.fn();
		const shell = new BackgroundShell(directory, () => {}, storageError);
		const job = shell.start("original", {
			name: "Probe",
			description: "Collect both output streams and a nonzero exit code",
			cwd: directory,
			command: "printf out; sleep 0.2; printf err >&2; exit 7",
		});
		try {
			expect(job.state).toBe("running");
			await vi.waitFor(() => expect(job.output).toContain("out"));
			await vi.waitFor(() => expect(job.state).toBe("failed"));
			expect(job.exitCode).toBe(7);
			expect(job.output).toContain("err");
			const restored = new BackgroundShell(directory, () => {}, storageError);
			restored.restore("other");
			expect(restored.jobs.size).toBe(0);
			restored.restore("original");
			expect(restored.jobs.get(job.id)?.state).toBe("failed");
			expect(restored.jobs.get(job.id)?.description).toBe(job.description);
			restored.markReported([job.id]);
			expect(storageError).not.toHaveBeenCalled();
		} finally {
			await shell.stopAll();
		}
	});

	it("distinguishes explicit stop from a failure to launch", async () => {
		const shell = new BackgroundShell(
			directory,
			() => {},
			() => {},
		);
		const missing = shell.start("session", {
			name: "Missing",
			description: "Try a missing directory",
			cwd: join(directory, "missing"),
			command: "pwd",
		});
		const running = shell.start("session", {
			name: "Slow",
			description: "Wait for interruption",
			cwd: directory,
			command: "sleep 60",
		});
		try {
			shell.stop(running.id);
			await vi.waitFor(() => expect(running.state).toBe("stopped"));
			await vi.waitFor(() => expect(missing.state).toBe("failed"));
			expect(missing.error).toBeTruthy();
		} finally {
			await shell.stopAll();
		}
	});
});
