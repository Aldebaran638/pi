import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME } from "../config.ts";
import { canonicalizePath } from "../utils/paths.ts";
import { findGitPaths } from "./footer-data-provider.ts";
import { resolveReadPath, resolveToCwd } from "./tools/path-utils.ts";

export type PermissionMode = "strict" | "ask" | "allow";
export type PermissionDecision = "allow" | "deny" | "ask";

export interface PermissionRule {
	workspace?: string;
	sessionId?: string;
	tool: string;
	decision: "allow" | "deny";
	match?: string;
}

export interface ToolRequest {
	workspace: string;
	sessionId?: string;
	tool: string;
	input: Record<string, unknown>;
}

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const parent = dirname(path);
		if (parent === path) throw error;
		// A broken symlink can point outside the workspace. Treat it as unclassifiable.
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw error;
		return resolve(canonicalPath(parent), relative(parent, path));
	}
}

function literalCommands(command: string): string[] | undefined {
	const parts = command.trim().split(/ *(&&|\|\||[|;\n]) */);
	const commands = parts.filter((_, index) => index % 2 === 0);
	if (!commands.every((part) => /^[-\w./:]+(?:[ \t]+[-\w./:]+)*$/.test(part.trim()))) return undefined;
	return commands.map((part) =>
		part
			.trim()
			.split(/[ \t]+/)
			.join(" "),
	);
}

const FILE_TOOLS = new Set(["read", "write", "edit", "find", "grep", "ls"]);

export function evaluateToolPermission(
	request: ToolRequest,
	rules: PermissionRule[],
	mode: PermissionMode,
): PermissionDecision {
	const { tool, workspace, sessionId, input } = request;
	const rawCommand =
		(tool === "bash" || tool === "terminal.execute") && typeof input.command === "string" ? input.command : undefined;
	const commands = rawCommand === undefined ? undefined : literalCommands(rawCommand);
	let filePath: string | undefined;
	let projectFile = false;
	if (FILE_TOOLS.has(tool) && (input.path === undefined || typeof input.path === "string")) {
		try {
			const resolvePath = tool === "read" ? resolveReadPath : resolveToCwd;
			filePath = canonicalPath(resolvePath(input.path ?? ".", workspace));
			const path = relative(canonicalPath(workspace), filePath);
			projectFile = !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
		} catch {
			// An unresolvable path receives the current mode's unmatched decision.
		}
	}
	const scoped = rules.filter(
		(rule) => (!rule.workspace || rule.workspace === workspace) && (!rule.sessionId || rule.sessionId === sessionId),
	);
	const selected = scoped.filter((rule) => rule.tool === tool);
	const shellDenies =
		rawCommand === undefined
			? []
			: scoped.filter(
					(rule) =>
						rule.decision === "deny" &&
						(rule.tool === "bash" || rule.tool === "terminal.execute") &&
						rule.tool !== tool,
				);
	const fingerprint = toolPermissionFingerprint(input);
	const matches = (rule: PermissionRule, value: string | undefined) =>
		rule.match === undefined || rule.match === value || rule.match === fingerprint;
	if (
		[...selected, ...shellDenies].some(
			(rule) =>
				rule.decision === "deny" &&
				(matches(rule, rawCommand ?? filePath) || commands?.some((command) => matches(rule, command))),
		)
	)
		return "deny";
	if (selected.some((rule) => rule.decision === "allow" && matches(rule, rawCommand ?? filePath))) return "allow";
	if (
		commands?.every(
			(command) =>
				(tool === "bash" && (command === "pwd" || command === "git status --short")) ||
				selected.some((rule) => rule.decision === "allow" && matches(rule, command)),
		)
	)
		return "allow";
	if (
		projectFile ||
		[
			"terminal.list",
			"terminal.read",
			"question.ask",
			"plan.submit",
			"permission.explain",
			"feedback.submit",
		].includes(tool)
	)
		return "allow";
	return mode === "strict" ? "deny" : mode;
}

export function toolPermissionFingerprint(input: Record<string, unknown>): string {
	return JSON.stringify(Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b))));
}

type StoredPermissionRule = PermissionRule & { approval?: string };

export function getPermissionProjectRoot(cwd: string): string {
	const workspace = canonicalizePath(resolve(cwd));
	return findGitPaths(workspace)?.repoDir ?? workspace;
}

function loadPermissionRules(path: string): StoredPermissionRule[] {
	try {
		if (!lstatSync(path).isFile()) throw new Error("The tool permissions path must be a regular file");
		const rules: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (
			!Array.isArray(rules) ||
			!rules.every((rule: unknown) => {
				if (rule === null || typeof rule !== "object") return false;
				const { workspace, sessionId, tool, decision, match, approval } = rule as Partial<StoredPermissionRule>;
				return (
					typeof tool === "string" &&
					(decision === "allow" || decision === "deny") &&
					(workspace === undefined || typeof workspace === "string") &&
					(sessionId === undefined || (typeof sessionId === "string" && sessionId.length > 0)) &&
					(match === undefined || typeof match === "string") &&
					(approval === undefined || typeof approval === "string")
				);
			})
		)
			throw new Error("Malformed tool permission rules");
		return rules;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function signRule(projectRoot: string, rule: PermissionRule, key: Buffer): Buffer {
	const { workspace, sessionId, tool, decision, match } = rule;
	return createHmac("sha256", key)
		.update(JSON.stringify([projectRoot, workspace, sessionId, tool, decision, match]))
		.digest();
}

/** Project files can restrict tools directly. Only locally approved rules can grant permission. */
export class ProjectPermissionStore {
	private readonly keyPath: string;

	constructor(agentDir: string) {
		this.keyPath = join(agentDir, "tool-permissions.key");
	}

	load(projectRoot: string): PermissionRule[] {
		const projectDir = join(projectRoot, CONFIG_DIR_NAME);
		if (lstatSync(projectDir, { throwIfNoEntry: false })?.isSymbolicLink()) return [];
		const rules = loadPermissionRules(join(projectDir, "tool-permissions.json"));
		if (!rules.some((rule) => rule.approval)) return rules.filter((rule) => rule.decision === "deny");
		const key = this.readKey();
		return rules.filter((rule) => {
			if (rule.decision === "deny") return true;
			if (!key || !rule.approval || !/^[0-9a-f]{64}$/.test(rule.approval)) return false;
			return timingSafeEqual(signRule(projectRoot, rule, key), Buffer.from(rule.approval, "hex"));
		});
	}

	async save(projectRoot: string, rule: PermissionRule): Promise<void> {
		const projectDir = join(projectRoot, CONFIG_DIR_NAME);
		mkdirSync(projectDir, { recursive: true, mode: 0o700 });
		if (lstatSync(projectDir).isSymbolicLink())
			throw new Error("The project configuration directory must not be a symlink");
		const path = join(projectDir, "tool-permissions.json");
		const release = await lockfile.lock(path, { realpath: false, retries: { retries: 5, minTimeout: 20 } });
		try {
			const key = this.readKey() ?? this.createKey();
			const approval = signRule(projectRoot, rule, key).toString("hex");
			const rules = loadPermissionRules(path).filter((existing) => existing.approval !== approval);
			const staged = mkdtempSync(join(projectDir, ".tool-permissions-"));
			try {
				const next = join(staged, "rules.json");
				writeFileSync(next, `${JSON.stringify([...rules, { ...rule, approval }], null, 2)}\n`, { mode: 0o600 });
				renameSync(next, path);
			} finally {
				rmSync(staged, { recursive: true, force: true });
			}
		} finally {
			await release();
		}
	}

	private readKey(): Buffer | undefined {
		try {
			const key = readFileSync(this.keyPath);
			if (key.length !== 32) throw new Error("Invalid tool permission approval key");
			return key;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}

	private createKey(): Buffer {
		const agentDir = dirname(this.keyPath);
		mkdirSync(agentDir, { recursive: true, mode: 0o700 });
		const staged = mkdtempSync(join(agentDir, ".tool-permissions-"));
		try {
			const key = randomBytes(32);
			const path = join(staged, "key");
			writeFileSync(path, key, { mode: 0o600 });
			try {
				linkSync(path, this.keyPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") {
					const existing = this.readKey();
					if (existing) return existing;
				}
				throw error;
			}
			return key;
		} finally {
			rmSync(staged, { recursive: true, force: true });
		}
	}
}
