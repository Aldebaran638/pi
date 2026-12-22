// Owns session-scoped PTYs and bounded, cursor-addressed output for the lifetime of Pi.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import type { IPty, spawn } from "@lydell/node-pty";
import { getPackageJsonPath, isBunBinary } from "../config.ts";
import {
	getPowerShellConfig,
	getShellConfig,
	getShellEnv,
	killProcessTree,
	sanitizeBinaryOutput,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../utils/shell.ts";
import { frameTerminalCommand, TerminalCommandDecoder, type TerminalShell } from "./terminal-command.ts";

export type TerminalCommandInfo = {
	id: string;
	terminalId: string;
	sessionId: string;
	command: string;
	startedAt: number;
} & ({ state: "running" } | { state: "finished"; exitCode: number; finishedAt: number; interrupted?: boolean });

export type TerminalCommandResult = TerminalCommandInfo & {
	state: "finished";
	terminalName: string;
	output: string;
	truncated: boolean;
};

export type TerminalState =
	| { state: "open" }
	| { state: "closing" }
	| { state: "exited"; exitCode: number; signal?: number; finishedAt: number };

export type TerminalInfo = {
	id: string;
	sessionId: string;
	name: string;
	description: string;
	cwd: string;
	shell: string;
	startedAt: number;
	command?: TerminalCommandInfo;
} & TerminalState;

interface TerminalEntry {
	info: TerminalInfo;
	pty: IPty;
	output: string;
	endOffset: number;
	readOffset: number;
	listeners: Set<() => void>;
	exited: Promise<void>;
	closing?: Promise<void>;
	shell: TerminalShell | "untracked";
	pending?: { info: TerminalCommandInfo; decoder: TerminalCommandDecoder; startOffset: number };
	// Set when a command was interrupted: its remaining text is discarded until its frame arrives.
	draining?: TerminalCommandDecoder;
}

const require = createRequire(isBunBinary ? getPackageJsonPath() : import.meta.url);
const execFileAsync = promisify(execFile);
const MAX_OUTPUT = 256 * 1024;
const READ_LIMIT = 16_384;

/** Keeps real interactive shells alive until explicitly closed or Pi shuts down. */
export class PersistentTerminals {
	private readonly entries = new Map<string, TerminalEntry>();
	private readonly results = new Map<string, TerminalCommandResult>();
	private readonly changed: () => void;

	constructor(changed: () => void) {
		this.changed = changed;
	}

	/** Opens a PTY without tying its lifetime to a command or an agent turn. */
	open(
		sessionId: string,
		input: { name: string; description: string; cwd: string },
		shellPath?: string,
	): TerminalInfo {
		// Filesystem boundary: native PTY implementations do not consistently reject a missing cwd.
		if (!statSync(input.cwd).isDirectory()) throw new Error("Terminal cwd must be a directory");
		// Defer loading native code so unsupported platforms can still use the rest of Pi.
		const ptyModule = require("@lydell/node-pty") as { spawn: typeof spawn };
		const shell =
			process.platform === "win32" && !shellPath ? getPowerShellConfig().shell : getShellConfig(shellPath).shell;
		const args = process.platform === "win32" && !shellPath ? ["-NoLogo", "-NoProfile"] : ["-i"];
		const pty = ptyModule.spawn(shell, args, {
			cwd: input.cwd,
			env: getShellEnv(),
			name: "xterm-256color",
			cols: 120,
			rows: 30,
		});
		const info: TerminalInfo = { id: randomUUID(), sessionId, ...input, shell, startedAt: Date.now(), state: "open" };
		let onExit!: () => void;
		const entry: TerminalEntry = {
			info,
			pty,
			output: "",
			endOffset: 0,
			readOffset: 0,
			shell:
				process.platform === "win32" && !shellPath
					? "powershell"
					: shellPath || /^bash(?:\.exe)?$/i.test(basename(shell))
						? "bash"
						: "untracked",
			listeners: new Set(),
			exited: new Promise<void>((resolve) => {
				onExit = resolve;
			}),
		};
		this.entries.set(info.id, entry);
		trackDetachedChildPid(pty.pid);
		const dataSubscription = pty.onData((data) => {
			// An interrupted command keeps writing for a moment. Drop that tail instead of showing it as
			// the next command's output; its own completion frame ends the drain.
			if (entry.draining) {
				if (entry.draining.push(data).some((event) => event.kind === "completed")) entry.draining = undefined;
				for (const listener of entry.listeners) listener();
				this.changed();
				return;
			}
			if (entry.pending) {
				for (const event of entry.pending.decoder.push(data)) {
					switch (event.kind) {
						case "output":
							this.appendOutput(entry, event.data);
							break;
						case "completed":
							this.complete(entry, event.exitCode);
							break;
					}
				}
			} else this.appendOutput(entry, data);
			for (const listener of entry.listeners) listener();
			this.changed();
		});
		const exitSubscription = pty.onExit(({ exitCode, signal }) => {
			if (entry.pending) {
				this.appendOutput(entry, entry.pending.decoder.flush());
				this.complete(entry, signal ? 128 + signal : exitCode);
			}
			entry.info = { ...entry.info, state: "exited", exitCode, signal, finishedAt: Date.now() };
			untrackDetachedChildPid(pty.pid);
			dataSubscription.dispose();
			exitSubscription.dispose();
			// 退出即移除：跟关闭一样，列表里不再留已退出的壳，避免一次会话里越堆越多。
			this.entries.delete(entry.info.id);
			for (const listener of entry.listeners) listener();
			entry.listeners.clear();
			onExit();
			this.changed();
		});
		this.changed();
		return entry.info;
	}

	/** Lists only the owning session's terminals. Closed terminals are removed, not archived. */
	list(sessionId: string): TerminalInfo[] {
		return [...this.entries.values()]
			.filter((entry) => entry.info.sessionId === sessionId)
			.map((entry) => entry.info);
	}

	/** Returns metadata for a terminal owned by this session. */
	status(sessionId: string, id: string): TerminalInfo {
		return this.get(sessionId, id).info;
	}

	/** Counts live or closing shells across this Pi process. */
	get active(): number {
		return [...this.entries.values()].filter((entry) => entry.info.state !== "exited").length;
	}

	/** Counts commands still waiting for an explicit completion marker or shell exit. */
	get running(): number {
		return [...this.entries.values()].filter((entry) => entry.pending !== undefined).length;
	}

	/** Reads bounded output using UTF-16 offsets; omitted offsets continue the model's last read. */
	async read(sessionId: string, id: string, offset?: number, waitMs = 0, signal?: AbortSignal) {
		const entry = this.get(sessionId, id);
		signal?.throwIfAborted();
		const requested = offset ?? entry.readOffset;
		// Schema-checked offsets cannot express this relationship to the current output length.
		if (requested > entry.endOffset) throw new Error("Terminal offset is beyond the end of output");
		if (requested === entry.endOffset && entry.info.state === "open" && waitMs > 0) {
			await new Promise<void>((resolve, reject) => {
				const cleanup = () => {
					clearTimeout(timer);
					entry.listeners.delete(finish);
					signal?.removeEventListener("abort", abort);
				};
				const finish = () => {
					cleanup();
					resolve();
				};
				const abort = () => {
					cleanup();
					reject(signal?.reason);
				};
				const timer = setTimeout(finish, waitMs);
				entry.listeners.add(finish);
				signal?.addEventListener("abort", abort, { once: true });
			});
			signal?.throwIfAborted();
		}
		const startOffset = entry.endOffset - entry.output.length;
		const actual = Math.max(requested, startOffset);
		const nextOffset = Math.min(entry.endOffset, actual + READ_LIMIT);
		entry.readOffset = nextOffset;
		return {
			...entry.info,
			output: cleanTerminalOutput(entry.output.slice(actual - startOffset, nextOffset - startOffset)),
			offset: actual,
			nextOffset,
			endOffset: entry.endOffset,
			truncated: requested < startOffset,
		};
	}

	/** Returns recent output for the user without advancing the model's read cursor, keeping colour. */
	preview(sessionId: string, id: string): string {
		return paintTerminalOutput(this.get(sessionId, id).output);
	}

	/** Submits one grouped command, keeping shell state and reporting an explicit completion exactly once. */
	execute(sessionId: string, id: string, command: string, options?: { interrupt?: boolean }): TerminalCommandInfo {
		const entry = this.get(sessionId, id);
		if (entry.info.state !== "open") throw new Error("Terminal is not open");
		// A new command wins over an unfinished drain: the worst case is one stale line, not silent output.
		entry.draining = undefined;
		if (entry.pending) {
			if (!options?.interrupt)
				throw new Error("A command is already running; use terminal.interrupt to stop it, then run this command");
			// Ctrl-C ends the running command; the shell reads the new one once it is back at the prompt.
			// The old command is reported as interrupted so its slot is free immediately.
			entry.pty.write("\u0003");
			this.abandon(entry);
		}
		if (entry.shell === "untracked")
			throw new Error("Tracked commands require Bash or PowerShell; configure shellPath to use Bash");
		const info: TerminalCommandInfo = {
			id: randomUUID(),
			terminalId: id,
			sessionId,
			command,
			startedAt: Date.now(),
			state: "running",
		};
		entry.pending = { info, decoder: new TerminalCommandDecoder(info.id), startOffset: entry.endOffset };
		entry.info = { ...entry.info, command: info };
		entry.pty.write(frameTerminalCommand(command, info.id, entry.shell));
		this.changed();
		return info;
	}

	/** Sends Ctrl-C to the running command; its completion still arrives with the shell's exit code. */
	interrupt(sessionId: string, id: string): TerminalInfo {
		const entry = this.get(sessionId, id);
		if (entry.info.state !== "open") throw new Error("Terminal is not open");
		if (entry.pending) entry.pty.write("\u0003");
		return entry.info;
	}

	/** Lists completed commands awaiting delivery to the owning session. Reading output does not consume results. */
	completions(sessionId: string): TerminalCommandResult[] {
		return [...this.results.values()].filter((result) => result.sessionId === sessionId);
	}

	/** Removes results only after their completion notice has been committed to the transcript. */
	markReported(ids: readonly string[]): void {
		for (const id of ids) this.results.delete(id);
	}

	/** Sends exact input; callers include a newline to execute a command, or control bytes for keys. */
	write(sessionId: string, id: string, data: string): TerminalInfo {
		const entry = this.get(sessionId, id);
		if (entry.info.state !== "open") throw new Error("Terminal is not open");
		entry.pty.write(data);
		return entry.info;
	}

	/** Closes the terminal and its process tree and drops it from the list (no archive). */
	async close(sessionId: string, id: string): Promise<TerminalInfo> {
		const entry = this.get(sessionId, id);
		try {
			if (entry.info.state !== "exited") {
				entry.closing ??= this.terminate(entry);
				await entry.closing;
			}
			return entry.info;
		} finally {
			// 关闭即移除：终端列表不再保留已关闭的壳，避免一次会话里越堆越多。
			this.entries.delete(id);
			entry.listeners.clear();
			this.changed();
		}
	}

	/** Closes all live PTYs before Pi exits. */
	async closeAll(): Promise<void> {
		// 快照里的终端可能在关之前已经自然退出并被移出列表；那不算错误。
		await Promise.all(
			[...this.entries.values()].map((entry) =>
				this.close(entry.info.sessionId, entry.info.id).catch(() => undefined),
			),
		);
	}

	private appendOutput(entry: TerminalEntry, data: string): void {
		entry.output = (entry.output + data).slice(-MAX_OUTPUT);
		entry.endOffset += data.length;
	}

	private complete(entry: TerminalEntry, exitCode: number): void {
		const pending = entry.pending;
		if (!pending) return;
		const info: TerminalCommandInfo & { state: "finished" } = {
			...pending.info,
			state: "finished",
			exitCode,
			finishedAt: Date.now(),
		};
		const start = entry.endOffset - entry.output.length;
		const available = Math.max(pending.startOffset, start, entry.endOffset - READ_LIMIT);
		this.results.set(info.id, {
			...info,
			terminalName: entry.info.name,
			output: cleanTerminalOutput(entry.output.slice(available - start)),
			truncated: pending.startOffset < available,
		});
		entry.info = { ...entry.info, command: info };
		entry.pending = undefined;
	}

	/** Frees the command slot after Ctrl-C without queueing a completion the caller did not wait for. */
	private abandon(entry: TerminalEntry): void {
		const pending = entry.pending;
		if (!pending) return;
		// Keep the old decoder as a drain: whatever the interrupted command still writes is dropped
		// until its own completion frame arrives, so the next command starts from a clean line.
		entry.draining = pending.decoder;
		entry.info = {
			...entry.info,
			command: { ...pending.info, state: "finished", exitCode: 130, finishedAt: Date.now(), interrupted: true },
		};
		entry.pending = undefined;
		this.changed();
	}

	private get(sessionId: string, id: string): TerminalEntry {
		const entry = this.entries.get(id);
		if (!entry || entry.info.sessionId !== sessionId) throw new Error("Unknown terminal in this session");
		return entry;
	}

	private async terminate(entry: TerminalEntry): Promise<void> {
		entry.info = { ...entry.info, state: "closing" };
		this.changed();
		const pids = [entry.pty.pid];
		try {
			// Interactive job control puts children into separate process groups, unlike bash -c jobs.
			if (process.platform !== "win32") {
				const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid="], { timeout: 5000 });
				const children = new Map<number, number[]>();
				for (const line of stdout.trim().split("\n")) {
					const [pid, parent] = line.trim().split(/\s+/).map(Number);
					if (!Number.isInteger(pid) || !Number.isInteger(parent)) continue; // OS process-list boundary.
					const siblings = children.get(parent) ?? [];
					siblings.push(pid);
					children.set(parent, siblings);
				}
				for (let i = 0; i < pids.length; i++) pids.push(...(children.get(pids[i]) ?? []));
			}
		} finally {
			// A failed process listing must not leave the terminal itself open during shutdown.
			// A natural exit removes the entry, so a missing entry also skips the kill.
			const current = this.entries.get(entry.info.id);
			if (current && current.info.state !== "exited") {
				killProcessTree(entry.pty.pid);
				for (const pid of pids.slice(1).reverse()) killProcessTree(pid);
			}
			await entry.exited;
		}
	}
}

/** Removes terminal escape sequences and unsafe controls before output reaches a model or Pi's renderer. */
export function cleanTerminalOutput(text: string): string {
	return sanitizeBinaryOutput(stripVTControlCharacters(text)).replace(/[\r\x7f-\x9f]/g, "");
}

// SGR (colour and weight) is the only escape family a screen renders as text style. Everything else
// moves the cursor or sets the title, which would corrupt a plain output block.
const SGR = /^\u001b\[([0-9;:]*)m/;
const ESCAPE = /^\u001b\[[0-9;:?<>=!]*[ -/]*[@-~]|^\u001b\][^\u0007\u001b]{0,512}(?:\u0007|\u001b\\)/;

/** Keeps colour codes and drops every other escape, so a screen shows what the PTY wrote without cursor noise. */
export function paintTerminalOutput(text: string): string {
	if (!text.includes("\u001b")) return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
	let kept = "";
	let index = 0;
	while (index < text.length) {
		const next = text.indexOf("\u001b", index);
		if (next < 0) {
			kept += text.slice(index);
			break;
		}
		kept += text.slice(index, next);
		const rest = text.slice(next, next + 520);
		const match = SGR.exec(rest) ?? ESCAPE.exec(rest);
		if (!match) {
			index = next + 1;
			continue;
		}
		if (SGR.test(rest)) kept += match[0];
		index = next + match[0].length;
	}
	// ESC (0x1b) stays only inside the codes kept above; every other control byte goes.
	return kept.replace(/[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/g, "");
}
