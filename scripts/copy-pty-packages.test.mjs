// Verifies standalone PTY sidecars can load native code without the workspace node_modules.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "copy-pty-packages.mjs");

test("stages host PTY packages that load and spawn from an isolated destination", { timeout: 10_000 }, async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-stage-pty-"));
	try {
		execFileSync(process.execPath, [script, "--out", directory]);
		const require = createRequire(join(directory, "package.json"));
		const { spawn } = require("@lydell/node-pty");
		const terminal = spawn(process.execPath, ["-e", 'process.stdout.write("SIDECAR_OK")'], {
			cwd: directory,
			cols: 80,
			rows: 24,
		});
		let output = "";
		let exited = false;
		try {
			terminal.onData((data) => { output += data; });
			await new Promise((resolve) => terminal.onExit((event) => {
				exited = true;
				resolve(event);
			}));
			assert.match(output, /SIDECAR_OK/);
		} finally {
			if (!exited) terminal.kill();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("rejects unsupported targets before fetching packages", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-stage-pty-"));
	try {
		const result = spawnSync(process.execPath, [script, "--out", directory, "--platform", "unsupported-arch"], { encoding: "utf8" });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Unsupported PTY platform/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
