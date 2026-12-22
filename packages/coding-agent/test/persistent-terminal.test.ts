// Exercises real PTYs, retained shell state, interactive input, output cursors, and cleanup.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	cleanTerminalOutput,
	PersistentTerminals,
	paintTerminalOutput,
	type TerminalInfo,
} from "../src/core/persistent-terminal.ts";

let directory: string;
let terminals: PersistentTerminals;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "pi-pty-test-"));
	vi.stubEnv("HOME", directory);
	terminals = new PersistentTerminals(() => {});
});
afterEach(async () => {
	await terminals.closeAll();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

async function open(): Promise<TerminalInfo> {
	const info = terminals.open("owner", { name: "Test shell", description: "Exercise a real PTY", cwd: directory });
	terminals.write("owner", info.id, "stty -echo; PS1=''; printf '__%s__\\n' ready\n");
	await vi.waitFor(() => expect(terminals.preview("owner", info.id)).toContain("__ready__"));
	await terminals.read("owner", info.id);
	return info;
}

async function send(id: string, command: string, marker: string): Promise<void> {
	terminals.write("owner", id, `${command}\n`);
	await vi.waitFor(() => expect(terminals.preview("owner", id)).toContain(marker));
}

describe("terminal output", () => {
	it("strips escapes and unsafe controls but preserves readable text", () => {
		expect(
			cleanTerminalOutput("\x1b[31mred\x1b[0m\x1b]0;title\x07\x00\x7f\x85\ufff9\ufffa\ufffb\n中文\ttext\r"),
		).toBe("red\n中文\ttext");
	});

	it("keeps colour codes for a screen and drops everything else", () => {
		expect(paintTerminalOutput("\x1b[1;32mok\x1b[0m \x1b[2Kmoved\x1b[0m\x1b]0;title\x07\x07\r\nnext")).toEqual(
			"\x1b[1;32mok\x1b[0m moved\x1b[0m\nnext",
		);
	});

	it("returns plain output untouched", () => {
		expect(paintTerminalOutput("plain 中文 text\n")).toBe("plain 中文 text\n");
	});
});

describe.skipIf(process.platform === "win32")("persistent terminals", () => {
	it("tracks commands through a configured Bash wrapper with a different filename", async () => {
		const shell = join(directory, "custom-shell");
		symlinkSync("/bin/bash", shell);
		const terminal = terminals.open(
			"owner",
			{ name: "Custom Bash", description: "Respect shellPath", cwd: directory },
			shell,
		);
		const command = terminals.execute("owner", terminal.id, "printf CUSTOM_BASH");
		await vi.waitFor(() => expect(terminals.completions("owner")).toMatchObject([{ id: command.id, exitCode: 0 }]));
	});

	it("tracks grouped commands with exact exit codes while retaining shell state", async () => {
		const info = await open();
		const first = terminals.execute(
			"owner",
			info.id,
			"export PI_COMMAND_STATE=retained\ncd /tmp\nprintf 'COMMAND_%s\\n' DONE\nfalse",
		);
		expect(first.state).toBe("running");
		await vi.waitFor(() => expect(terminals.completions("owner")).toMatchObject([{ id: first.id, exitCode: 1 }]));
		expect(terminals.completions("owner")[0].output).toContain("COMMAND_DONE");
		await terminals.read("owner", info.id);
		expect(terminals.completions("owner")).toHaveLength(1);
		terminals.markReported([first.id]);
		expect(terminals.completions("owner")).toEqual([]);
		const second = terminals.execute("owner", info.id, 'printf \'STATE_%s_%s\\n\' "$PI_COMMAND_STATE" "$PWD"');
		await vi.waitFor(() => expect(terminals.completions("owner")).toMatchObject([{ id: second.id, exitCode: 0 }]));
		expect(terminals.completions("owner")[0].output).toContain("STATE_retained_/tmp");
		expect(terminals.status("owner", info.id).state).toBe("open");
	});

	it("restores the previous Bash prompt hook after reporting completion", async () => {
		const info = await open();
		await send(info.id, "PROMPT_COMMAND='printf ORIGINAL_HOOK'", "ORIGINAL_HOOK");
		const command = terminals.execute("owner", info.id, "false");
		await vi.waitFor(() => expect(terminals.completions("owner")).toMatchObject([{ id: command.id, exitCode: 1 }]));
		await send(
			info.id,
			"test \"$PROMPT_COMMAND\" = 'printf ORIGINAL_HOOK'; printf 'RESTORED_%s\\n' \"$?\"",
			"RESTORED_0",
		);
	});

	it("reports syntax errors and interrupts once without relying on quiet output", async () => {
		const info = await open();
		const invalid = terminals.execute("owner", info.id, "echo )");
		await vi.waitFor(() => expect(terminals.completions("owner")).toMatchObject([{ id: invalid.id, exitCode: 2 }]));
		terminals.markReported([invalid.id]);
		const running = terminals.execute("owner", info.id, "printf 'EXEC_%s\\n' START; sleep 60");
		await vi.waitFor(() => expect(terminals.preview("owner", info.id)).toContain("EXEC_START"));
		expect(terminals.completions("owner")).toEqual([]);
		expect(() => terminals.execute("owner", info.id, "pwd")).toThrow("terminal.interrupt");
		// A hung command can be interrupted and the next one submitted in a single call.
		const next = terminals.execute("owner", info.id, "printf 'AFTER_%s\\n' INTERRUPT", { interrupt: true });
		await vi.waitFor(() =>
			expect(terminals.completions("owner")).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: next.id, exitCode: 0 })]),
			),
		);
		expect(terminals.status("owner", info.id).state).toBe("open");
		// The abandoned command's marker is dropped instead of arriving as the next command's output.
		const interruptedResult = terminals.completions("owner").find((result) => result.id === next.id)!;
		expect(interruptedResult.output).toContain("AFTER_INTERRUPT");
		expect(interruptedResult.output).not.toContain("pi-command");
		// The abandoned command does not queue a second completion the caller never waited for.
		expect(terminals.completions("owner").some((result) => result.id === running.id)).toBe(false);
		expect(terminals.status("owner", info.id).command).toMatchObject({ id: next.id, exitCode: 0 });
	});

	it("does not finish an interactive command at an intermediate prompt", async () => {
		const info = await open();
		const command = terminals.execute(
			"owner",
			info.id,
			"read -r -p 'Answer: ' answer; printf 'ANSWER_%s\\n' \"$answer\"",
		);
		await vi.waitFor(() => expect(terminals.preview("owner", info.id)).toContain("Answer: "));
		expect(terminals.completions("owner")).toEqual([]);
		terminals.write("owner", info.id, "yes\r");
		await vi.waitFor(() => expect(terminals.completions("owner")).toMatchObject([{ id: command.id, exitCode: 0 }]));
		expect(terminals.completions("owner")[0].output).toContain("ANSWER_yes");
	});

	it("finishes pending commands when the shell exits or is closed", async () => {
		const first = await open();
		const command = terminals.execute("owner", first.id, "exit 7");
		await vi.waitFor(() => expect(terminals.completions("owner")).toMatchObject([{ id: command.id, exitCode: 7 }]));
		const second = await open();
		const stopped = terminals.execute("owner", second.id, "sleep 60");
		await terminals.close("owner", second.id);
		expect(terminals.completions("owner").find((result) => result.id === stopped.id)?.exitCode).not.toBe(0);
		expect(terminals.running).toBe(0);
	});

	it("reports launch errors without retaining a phantom terminal", () => {
		expect(() =>
			terminals.open("owner", { name: "Missing", description: "Invalid cwd", cwd: join(directory, "missing") }),
		).toThrow();
		expect(terminals.list("owner")).toEqual([]);
	});

	it("still closes the shell when process enumeration fails", async () => {
		const info = await open();
		vi.stubEnv("PATH", directory);
		await expect(terminals.close("owner", info.id)).rejects.toThrow();
		// 关掉即从列表移除，不保留已退出的壳
		expect(() => terminals.status("owner", info.id)).toThrow("Unknown terminal");
		expect(terminals.list("owner")).toEqual([]);
		expect(terminals.active).toBe(0);
	});
	it("uses a real TTY and preserves cwd and environment across commands", async () => {
		const info = await open();
		mkdirSync(join(directory, "nested"));
		await send(info.id, "test -t 0 && test -t 1 && printf 'REAL_%s\\n' PTY", "REAL_PTY");
		await send(info.id, "cd nested; export PI_PTY_PROBE=retained; printf 'FIRST_%s\\n' DONE", "FIRST_DONE");
		await send(info.id, `printf 'STATE_%s_%s\\n' "$PI_PTY_PROBE" "\${PWD##*/}"`, "STATE_retained_nested");
		expect(terminals.list("owner")).toMatchObject([{ id: info.id, state: "open" }]);
		expect(terminals.active).toBe(1);
	});

	it("continues a REPL and returns to the same shell afterwards", async () => {
		const info = await open();
		const node = `'${process.execPath.replaceAll("'", "'\\''")}'`;
		const command = terminals.execute("owner", info.id, `${node} -i`);
		await vi.waitFor(() => expect(terminals.preview("owner", info.id)).toContain("Welcome to Node.js"));
		await send(info.id, "globalThis.ptyValue = 37; console.log('REPL_' + 'FIRST')", "REPL_FIRST");
		await send(info.id, "console.log('REPL_' + (ptyValue + 5))", "REPL_42");
		terminals.write("owner", info.id, ".exit\n");
		await vi.waitFor(() => expect(terminals.completions("owner")).toMatchObject([{ id: command.id, exitCode: 0 }]));
		await send(info.id, "printf 'BACK_%s\\n' SHELL", "BACK_SHELL");
		expect(terminals.status("owner", info.id).state).toBe("open");
	});

	it("interrupts a foreground command without closing the shell", async () => {
		const info = await open();
		await send(info.id, "printf 'SLEEP_%s\\n' START; sleep 60", "SLEEP_START");
		terminals.write("owner", info.id, "\x03");
		await send(info.id, "printf 'AFTER_%s\\n' INTERRUPT", "AFTER_INTERRUPT");
		expect(terminals.status("owner", info.id).state).toBe("open");
	});

	it("reads incrementally without letting user previews consume the model cursor", async () => {
		const info = await open();
		await send(info.id, "printf 'OUTPUT_%s\\n' 中文", "OUTPUT_中文");
		const preview = terminals.preview("owner", info.id);
		expect(preview).toContain("OUTPUT_中文");
		const first = await terminals.read("owner", info.id);
		expect(first.output).toContain("OUTPUT_中文");
		expect(first.truncated).toBe(false);
		const empty = await terminals.read("owner", info.id);
		expect(empty.output).toBe("");
		expect(empty.offset).toBe(first.nextOffset);
		const replay = await terminals.read("owner", info.id, first.offset);
		expect(replay.output).toBe(first.output);
		await expect(terminals.read("owner", info.id, first.endOffset + 1)).rejects.toThrow("beyond the end");
	});

	it("bounds retained output and reports overwritten data and continuation offsets", async () => {
		const info = await open();
		const node = `'${process.execPath.replaceAll("'", "'\\''")}'`;
		await send(info.id, `${node} -e 'process.stdout.write("x".repeat(300000) + "LARGE_" + "DONE")'`, "LARGE_DONE");
		const first = await terminals.read("owner", info.id, 0);
		expect(first.truncated).toBe(true);
		expect(first.offset).toBeGreaterThan(0);
		expect(first.output.length).toBeLessThanOrEqual(16_384);
		expect(first.endOffset - first.offset).toBeLessThanOrEqual(256 * 1024);
		const second = await terminals.read("owner", info.id);
		expect(second.offset).toBe(first.nextOffset);
		expect(second.truncated).toBe(false);
	});

	it("waits for output, supports cancellation, and times out without inventing completion", async () => {
		const info = await open();
		const waiting = terminals.read("owner", info.id, undefined, 1000);
		terminals.write("owner", info.id, "printf 'WAIT_%s\\n' DONE\n");
		const received = await waiting;
		expect(received.nextOffset).toBeGreaterThan(received.offset);
		await vi.waitFor(() => expect(terminals.preview("owner", info.id)).toContain("WAIT_DONE"));
		await terminals.read("owner", info.id);
		const abort = new AbortController();
		const cancelled = terminals.read("owner", info.id, undefined, 10_000, abort.signal);
		abort.abort(new Error("Cancel read"));
		await expect(cancelled).rejects.toThrow("Cancel read");
		await vi.waitFor(async () => {
			const quiet = await terminals.read("owner", info.id, undefined, 20);
			expect(quiet.output).toBe("");
			expect(quiet.state).toBe("open");
		});
	});

	it("retains output and shell exit status after a natural exit", async () => {
		const info = await open();
		terminals.write("owner", info.id, "printf 'FINAL_%s\\n' OUTPUT; exit 7\n");
		await vi.waitFor(() => expect(terminals.status("owner", info.id).state).toBe("exited"));
		expect(await terminals.read("owner", info.id)).toMatchObject({
			state: "exited",
			exitCode: 7,
			finishedAt: expect.any(Number),
			output: expect.stringContaining("FINAL_OUTPUT"),
		});
		expect(() => terminals.write("owner", info.id, "pwd\n")).toThrow("not open");
		expect(await terminals.close("owner", info.id)).toMatchObject({ state: "exited", exitCode: 7 });
		expect(terminals.active).toBe(0);
		expect(() => terminals.status("owner", info.id)).toThrow("Unknown terminal");
	});

	it("scopes listing, reads, writes, and closing to the owning session", async () => {
		const info = await open();
		expect(terminals.list("other")).toEqual([]);
		await expect(terminals.read("other", info.id)).rejects.toThrow("Unknown terminal");
		expect(() => terminals.write("other", info.id, "exit\n")).toThrow("Unknown terminal");
		await expect(terminals.close("other", info.id)).rejects.toThrow("Unknown terminal");
		expect(() => terminals.status("owner", "missing")).toThrow("Unknown terminal");
		expect(terminals.status("owner", info.id).state).toBe("open");
	});

	it("closes foreground and background children, supports repeated close, and shuts down all shells", async () => {
		const first = await open();
		const second = await open();
		await send(first.id, "sleep 60 & printf 'CHILD_%s\\n' $!; sleep 60", "CHILD_");
		const child = /CHILD_(\d+)/.exec(terminals.preview("owner", first.id));
		if (!child) throw new Error("Missing child pid");
		await Promise.all([terminals.close("owner", first.id), terminals.close("owner", first.id)]);
		await vi.waitFor(() => {
			const process = spawnSync("ps", ["-p", child[1], "-o", "stat="], { encoding: "utf8" });
			expect(process.stdout.trim() === "" || process.stdout.trim().startsWith("Z")).toBe(true);
		});
		expect(() => terminals.status("owner", first.id)).toThrow("Unknown terminal");
		expect(terminals.status("owner", second.id).state).toBe("open");
		await terminals.closeAll();
		expect(terminals.active).toBe(0);
		expect(terminals.list("owner")).toEqual([]);
	});

	it("shows colour to a screen while the model reads plain text", async () => {
		const info = await open();
		terminals.write("owner", info.id, "printf '\\033[31mRED\\033[0m__DONE__\\n'\n");
		await vi.waitFor(() => expect(terminals.preview("owner", info.id)).toContain("__DONE__"));
		expect(terminals.preview("owner", info.id)).toContain("\x1b[31mRED\x1b[0m");
		const read = await terminals.read("owner", info.id);
		expect(read.output).toContain("RED__DONE__");
		expect(read.output).not.toContain("\x1b");
	});
});
