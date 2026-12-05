// Checks command framing and completion-marker decoding independently of PTY chunk boundaries.
import { describe, expect, it } from "vitest";
import { frameTerminalCommand, TerminalCommandDecoder } from "../src/core/terminal-command.ts";

const marker = "\x1b]pi-command;command-id;7\x07";

describe("terminal command protocol", () => {
	it("decodes a marker split at every possible boundary exactly once", () => {
		for (let split = 0; split <= marker.length; split++) {
			const decoder = new TerminalCommandDecoder("command-id");
			const events = [
				...decoder.push(`before${marker.slice(0, split)}`),
				...decoder.push(`${marker.slice(split)}after`),
			];
			expect(events.filter((event) => event.kind === "completed")).toEqual([{ kind: "completed", exitCode: 7 }]);
			expect(events.flatMap((event) => (event.kind === "output" ? [event.data] : [])).join("")).toBe("beforeafter");
			expect(decoder.push(marker)).toEqual([{ kind: "output", data: marker }]);
		}
	});

	it("preserves unrelated escapes, wrong command IDs, and malformed statuses", () => {
		const decoder = new TerminalCommandDecoder("command-id");
		const output = "\x1b[31mred\x1b[0m\x1b]pi-command;other;0\x07\x1b]pi-command;command-id;bad\x07";
		expect(decoder.push(output)).toEqual([
			{ kind: "output", data: output.slice(0, output.indexOf("\x1b]pi-command;command-id;")) },
			{ kind: "output", data: "\x1b]pi-command;command-id;bad\x07" },
		]);
		expect(decoder.push("\x1b]pi-command;command-id;-2147483648\x07")).toEqual([
			{ kind: "completed", exitCode: -2147483648 },
		]);
	});

	it("bounds incomplete marker buffering and flushes a partial marker on exit", () => {
		const decoder = new TerminalCommandDecoder("command-id");
		expect(decoder.push("\x1b]pi-command;command-id;")).toEqual([]);
		expect(decoder.flush()).toBe("\x1b]pi-command;command-id;");
		const data = `\x1b]pi-command;command-id;${"x".repeat(1000)}`;
		expect(
			decoder
				.push(data)
				.flatMap((event) => (event.kind === "output" ? [event.data] : []))
				.join(""),
		).toBe(data);
	});

	it("quotes user code so syntax errors cannot break the outer completion frame", () => {
		const bash = frameTerminalCommand("echo 'quoted'; echo )", "command-id", "bash");
		expect(bash).toContain("eval ' echo '\\''quoted'\\''; echo )'");
		expect(bash).toContain("PROMPT_COMMAND=");
		expect(bash).toContain("pi-command;command-id;%s");
		const powershell = frameTerminalCommand("Write-Output 'quoted'", "command-id", "powershell");
		expect(powershell).toContain("Invoke-Expression 'Write-Output ''quoted''' ".trimEnd());
		expect(powershell).toContain("$global:LASTEXITCODE = 0");
	});
});
