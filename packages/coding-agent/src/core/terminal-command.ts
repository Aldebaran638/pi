// Frames commands in the existing shell and decodes explicit completion markers from PTY output.
export type TerminalCommandEvent = { kind: "output"; data: string } | { kind: "completed"; exitCode: number };
export type TerminalShell = "bash" | "powershell";

/** Groups a command in the current shell and emits its exit status without closing the shell. */
export function frameTerminalCommand(command: string, id: string, shell: TerminalShell): string {
	const variable = `__pi_status_${id.replaceAll("-", "")}`;
	if (shell === "powershell") {
		const saved = `${variable}_prompt`;
		const hook = `$${variable} = if ($?) { 0 } elseif ($global:LASTEXITCODE) { $global:LASTEXITCODE } else { 1 }; Set-Item Function:global:prompt -Value $global:${saved}; Remove-Variable ${saved} -Scope Global; [Console]::Write(([char]27).ToString() + ']pi-command;${id};' + $${variable} + [char]7); prompt`;
		const script = [
			". {",
			`$global:${saved} = (Get-Item Function:prompt).ScriptBlock`,
			"$global:LASTEXITCODE = 0",
			`Set-Item Function:global:prompt -Value ([scriptblock]::Create('${hook.replaceAll("'", "''")}'))`,
			`Invoke-Expression '${command.replaceAll("'", "''")}'`,
			"}",
		]
			.join("\n")
			.replace(/\r?\n/g, "\r");
		return `${script}\r`;
	}
	const saved = `${variable}_prompt`;
	// A one-shot prompt hook still runs after Ctrl+C aborts eval and the enclosing command group.
	const hook = `${variable}=$?; unset PROMPT_COMMAND; eval "$${saved}"; printf '\\033]pi-command;${id};%s\\007' "$${variable}"; unset ${variable} ${saved}`;
	const script = [
		"{",
		`${saved}=$(declare -p PROMPT_COMMAND 2>/dev/null || :)`,
		"unset PROMPT_COMMAND",
		`PROMPT_COMMAND='${hook.replaceAll("'", "'\\''")}'`,
		`eval ' ${command.replaceAll("'", "'\\''")}'`,
		"}",
	].join("\n");
	return `${script}\r`;
}

const FRAME_PREFIX = "\x1b]pi-command;";
// Any command's frame, used to drop one that belongs to a command this decoder does not own.
const FOREIGN = FRAME_PREFIX;

/** Recognizes one command's marker even when PTY chunks split it, without mistaking silence for completion. */
export class TerminalCommandDecoder {
	private readonly prefix: string;
	private buffer = "";
	private completed = false;

	constructor(id: string) {
		this.prefix = `${FRAME_PREFIX}${id};`;
	}

	/** Returns output and at most one completion event; completion markers are not part of the transcript. */
	push(data: string): TerminalCommandEvent[] {
		if (this.completed) return [{ kind: "output", data }];
		this.buffer += data;
		const events: TerminalCommandEvent[] = [];
		while (this.buffer) {
			const start = this.buffer.indexOf(this.prefix);
			// A frame belonging to a command that was interrupted or abandoned is noise: drop it instead
			// of handing its marker to the model as ordinary output.
			const foreign = this.buffer.indexOf(FOREIGN);
			if (start < 0 && foreign >= 0) {
				if (foreign) events.push({ kind: "output", data: this.buffer.slice(0, foreign) });
				this.buffer = this.buffer.slice(foreign);
				const end = this.buffer.indexOf("\x07", FOREIGN.length);
				if (end < 0) break;
				this.buffer = this.buffer.slice(end + 1);
				continue;
			}
			if (start < 0) {
				const escapeIndex = this.buffer.lastIndexOf("\x1b");
				const keep =
					escapeIndex >= 0 && this.prefix.startsWith(this.buffer.slice(escapeIndex))
						? escapeIndex
						: this.buffer.length;
				if (keep) events.push({ kind: "output", data: this.buffer.slice(0, keep) });
				this.buffer = this.buffer.slice(keep);
				break;
			}
			if (start) events.push({ kind: "output", data: this.buffer.slice(0, start) });
			this.buffer = this.buffer.slice(start);
			const end = this.buffer.indexOf("\x07", this.prefix.length);
			if (end < 0 && this.buffer.length <= this.prefix.length + 12) break;
			const status = end < 0 ? "" : this.buffer.slice(this.prefix.length, end);
			// PTY output is a trust boundary: only a bounded integer status is a completion marker.
			if (end >= 0 && /^-?\d{1,10}$/.test(status)) {
				events.push({ kind: "completed", exitCode: Number(status) });
				this.completed = true;
				this.buffer = this.buffer.slice(end + 1);
				if (this.buffer) events.push({ kind: "output", data: this.buffer });
				this.buffer = "";
				break;
			}
			const take = end < 0 ? 1 : end + 1;
			events.push({ kind: "output", data: this.buffer.slice(0, take) });
			this.buffer = this.buffer.slice(take);
		}
		return events;
	}

	/** Releases an incomplete marker as ordinary output when the shell exits. */
	flush(): string {
		const output = this.buffer;
		this.buffer = "";
		return output;
	}
}
