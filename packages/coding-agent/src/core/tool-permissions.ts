import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { resolveReadPath, resolveToCwd } from "./tools/path-utils.ts";

export type PermissionMode = "strict" | "ask" | "allow";
export type PermissionDecision = "allow" | "deny" | "ask";

export interface PermissionRule {
	workspace?: string;
	tool: string;
	decision: "allow" | "deny";
	match?: string;
}

export interface ToolRequest {
	workspace: string;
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
	const { tool, workspace, input } = request;
	const rawCommand =
		(tool === "bash" || tool === "shell.start") && typeof input.command === "string" ? input.command : undefined;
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
	const selected = rules.filter((rule) => (!rule.workspace || rule.workspace === workspace) && rule.tool === tool);
	const shellDenies =
		rawCommand === undefined
			? []
			: rules.filter(
					(rule) =>
						rule.decision === "deny" &&
						(!rule.workspace || rule.workspace === workspace) &&
						(rule.tool === "bash" || rule.tool === "shell.start") &&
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
	if (projectFile || ["shell.status", "shell.output", "question.ask", "plan.submit"].includes(tool)) return "allow";
	return mode === "strict" ? "deny" : mode;
}

export function toolPermissionFingerprint(input: Record<string, unknown>): string {
	return JSON.stringify(Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b))));
}

export function loadPermissionRules(path: string): PermissionRule[] {
	try {
		const rules: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (
			!Array.isArray(rules) ||
			!rules.every((rule: unknown) => {
				if (rule === null || typeof rule !== "object") return false;
				const { workspace, tool, decision, match } = rule as Partial<PermissionRule>;
				return (
					typeof tool === "string" &&
					(decision === "allow" || decision === "deny") &&
					(workspace === undefined || typeof workspace === "string") &&
					(match === undefined || typeof match === "string")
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

export function savePermissionRule(path: string, rule: PermissionRule): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const lock = `${path}.lock`;
	mkdirSync(lock, { mode: 0o700 });
	try {
		const staged = resolve(lock, "rules.json");
		writeFileSync(staged, `${JSON.stringify([...loadPermissionRules(path), rule], null, 2)}\n`, { mode: 0o600 });
		renameSync(staged, path);
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}
