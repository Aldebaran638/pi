import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readSessionTailId } from "../src/core/session-tail.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

it.each([
	["", undefined],
	['{"type":"session","id":"header"}\n', undefined],
	['{"type":"message","id":"first"}\n', "first"],
	['{"type":"message","id":"first"}\n{"type":"message","id":"incomplete"}', "first"],
	['{"type":"message","id":"first"}\ninvalid\n\n', "first"],
	['{"type":"message","id":"first"}\n{"type":"context_edit","id":"last"}\n', "last"],
	[`${JSON.stringify({ type: "message", id: "large", content: "中文".repeat(9000) })}\n`, "large"],
])("reads the last complete entry from %s", async (content, expected) => {
	const directory = await mkdtemp(join(tmpdir(), "pi-session-tail-"));
	directories.push(directory);
	const file = join(directory, "session.jsonl");
	await writeFile(file, content);
	expect(await readSessionTailId(file, (await stat(file)).size)).toBe(expected);
});

it("returns no ID if the file shrinks after stat", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-session-tail-"));
	directories.push(directory);
	const file = join(directory, "session.jsonl");
	await writeFile(file, '{"type":"message","id":"old"}\n');
	const { size } = await stat(file);
	await writeFile(file, "");
	expect(await readSessionTailId(file, size)).toBeUndefined();
});
