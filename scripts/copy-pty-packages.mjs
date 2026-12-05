#!/usr/bin/env node
// Stages lockfile-pinned PTY packages beside standalone executables, including cross-built targets.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const agentDir = join(root, "packages/coding-agent");
const require = createRequire(join(agentDir, "package.json"));
const { values } = parseArgs({ options: { platform: { type: "string" }, out: { type: "string" } } });
if (!values.out) throw new Error("Usage: copy-pty-packages.mjs --out <directory> [--platform <os-arch>]");
const platform = (values.platform ?? `${process.platform}-${process.arch}`).replace(/^windows-/, "win32-");
const loaderPath = join(dirname(require.resolve("@lydell/node-pty")), "package.json");
const loader = JSON.parse(readFileSync(loaderPath, "utf8"));
const nativeName = `@lydell/node-pty-${platform}`;
const version = loader.optionalDependencies[nativeName];
if (!version) throw new Error(`Unsupported PTY platform: ${platform}`);
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
const pinned = lock.packages[`node_modules/${nativeName}`];
if (pinned?.version !== version || !pinned.resolved || !pinned.integrity?.startsWith("sha512-")) {
	throw new Error(`Missing SHA-512 lock entry for ${nativeName}@${version}`);
}
const destination = resolve(values.out, "node_modules/@lydell");
mkdirSync(destination, { recursive: true });
cpSync(dirname(loaderPath), join(destination, "node-pty"), { recursive: true });
const nativeDestination = join(destination, `node-pty-${platform}`);
let installedPath;
try {
	// The pinned platform packages export lib/index.js, not their package.json.
	installedPath = join(dirname(dirname(require.resolve(nativeName))), "package.json");
} catch (error) {
	if (error.code !== "MODULE_NOT_FOUND") throw error;
}
if (installedPath && JSON.parse(readFileSync(installedPath, "utf8")).version === version) {
	cpSync(dirname(installedPath), nativeDestination, { recursive: true });
} else {
	// Cross-build targets are optional dependencies absent from the host install. Verify the
	// exact reviewed lockfile artifact before extracting; no dependency lifecycle code runs.
	const response = await fetch(pinned.resolved, { signal: AbortSignal.timeout(60_000) });
	if (!response.ok) throw new Error(`Fetching ${nativeName}: HTTP ${response.status}`);
	const archive = Buffer.from(await response.arrayBuffer());
	const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
	if (integrity !== pinned.integrity) throw new Error(`Integrity mismatch for ${nativeName}`);
	const temporary = mkdtempSync(join(tmpdir(), "pi-pty-package-"));
	try {
		const archivePath = join(temporary, "package.tgz");
		writeFileSync(archivePath, archive);
		mkdirSync(nativeDestination, { recursive: true });
		execFileSync("tar", ["-xzf", archivePath, "-C", nativeDestination, "--strip-components=1"]);
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
}
console.log(`Staged @lydell/node-pty and ${nativeName}@${version} in ${destination}`);
