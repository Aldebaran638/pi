// The tool_use opening line is the default; a host may replace it without losing the action list.

import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { createToolUse, TOOL_USE_INTRO } from "../src/core/tool-use.ts";

const actions = new Map([
	[
		"question.ask",
		{
			description: "Ask the user",
			parameters: Type.Object({ question: Type.String() }),
			execute: async () => ({ content: [] }),
		},
	],
]);

describe("tool_use description", () => {
	it("starts with the built-in intro when nothing is configured", () => {
		const tool = createToolUse(actions as never);
		expect(tool.description?.startsWith(TOOL_USE_INTRO)).toBe(true);
		expect(tool.description).toContain("question.ask");
	});

	it("uses the host text and keeps the action list", () => {
		const tool = createToolUse(actions as never, "自定义开头：这是唯一入口。");
		expect(tool.description?.startsWith("自定义开头：这是唯一入口。")).toBe(true);
		expect(tool.description).not.toContain("Call this tool");
		expect(tool.description).toContain("question.ask: Ask the user");
	});
});
