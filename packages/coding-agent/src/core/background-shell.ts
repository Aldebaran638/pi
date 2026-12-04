import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getShellConfig, killProcessTree, trackDetachedChildPid, untrackDetachedChildPid } from "../utils/shell.ts";

const MAX_OUTPUT = 256 * 1024;

export interface ShellJob {
	id: string;
	sessionId: string;
	name: string;
	description: string;
	command: string;
	cwd: string;
	startedAt: number;
	finishedAt?: number;
	state: "running" | "success" | "failed" | "stopped";
	exitCode?: number | null;
	signal?: string | null;
	error?: string;
	output: string;
	reported?: boolean;
}

export class BackgroundShell {
	readonly jobs = new Map<string, ShellJob>();
	private readonly children = new Map<string, ChildProcess>();
	private readonly stopping = new Set<string>();
	private readonly directory: string;
	private readonly notify: () => void;
	private readonly onStorageError: (error: unknown) => void;

	constructor(directory: string, notify: () => void, onStorageError: (error: unknown) => void) {
		this.directory = directory;
		this.notify = notify;
		this.onStorageError = onStorageError;
	}

	restore(sessionId: string): void {
		const directory = join(this.directory, `session-${encodeURIComponent(sessionId)}`);
		try {
			for (const name of readdirSync(directory)) {
				if (!/^[a-f0-9-]+\.json$/.test(name)) continue;
				const job = JSON.parse(readFileSync(join(directory, name), "utf8")) as ShellJob;
				if (
					job.sessionId === sessionId &&
					job.state !== "running" &&
					name === `${job.id}.json` &&
					!this.jobs.has(job.id)
				) {
					this.jobs.set(job.id, job);
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	start(
		sessionId: string,
		input: { name: string; description: string; command: string; cwd: string },
		shellPath?: string,
	): ShellJob {
		const job: ShellJob = {
			id: randomUUID(),
			sessionId,
			...input,
			startedAt: Date.now(),
			state: "running",
			output: "",
		};
		this.jobs.set(job.id, job);
		const finish = (code: number | null, signal: string | null, error?: string) => {
			if (job.state !== "running") return;
			const pid = this.children.get(job.id)?.pid;
			if (pid) untrackDetachedChildPid(pid);
			this.children.delete(job.id);
			job.state = this.stopping.delete(job.id) ? "stopped" : code === 0 ? "success" : "failed";
			Object.assign(job, { finishedAt: Date.now(), exitCode: code, signal, error });
			try {
				this.save(job);
			} catch (error) {
				this.onStorageError(error);
			} finally {
				this.notify();
			}
		};
		try {
			const shell = getShellConfig(shellPath);
			const child = spawn(shell.shell, [...shell.args, job.command], {
				cwd: job.cwd,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
			this.children.set(job.id, child);
			if (child.pid) trackDetachedChildPid(child.pid);
			for (const stream of [child.stdout, child.stderr]) {
				const decoder = new StringDecoder("utf8");
				stream?.on("data", (chunk: Buffer) => {
					job.output = (job.output + decoder.write(chunk)).slice(-MAX_OUTPUT);
				});
				stream?.on("end", () => {
					job.output = (job.output + decoder.end()).slice(-MAX_OUTPUT);
				});
			}
			child.once("error", (error) => finish(null, null, error.message));
			let drainTimer: ReturnType<typeof setTimeout> | undefined;
			child.once("exit", (code, signal) => {
				// Descendants may own the pipes after the job's shell exits.
				if (child.pid) {
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {
						/* Group already ended. */
					}
					untrackDetachedChildPid(child.pid);
				}
				drainTimer = setTimeout(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
					finish(code, signal);
				}, 250);
			});
			child.once("close", (code, signal) => {
				clearTimeout(drainTimer);
				finish(code, signal);
			});
			this.notify();
		} catch (error) {
			finish(null, null, String(error));
		}
		return job;
	}

	stop(id: string): void {
		const child = this.children.get(id);
		if (!child) return;
		this.stopping.add(id);
		if (child.pid && child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
	}

	async stopAll(): Promise<void> {
		await Promise.all(
			[...this.children].map(async ([id, child]) => {
				const stopped = new Promise<void>((resolve) => {
					child.once("close", () => resolve());
					child.once("error", () => resolve());
				});
				this.stop(id);
				await stopped;
			}),
		);
	}

	markReported(ids: string[]): void {
		for (const id of ids) {
			const job = this.jobs.get(id);
			if (!job || job.reported) continue;
			job.reported = true;
			this.save(job);
		}
	}

	private save(job: ShellJob): void {
		const directory = join(this.directory, `session-${encodeURIComponent(job.sessionId)}`);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const path = join(directory, `${job.id}.json`);
		writeFileSync(`${path}.tmp`, JSON.stringify(job), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
	}
}
