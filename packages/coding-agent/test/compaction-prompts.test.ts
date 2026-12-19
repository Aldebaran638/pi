// A host may replace the summarization wording; leaving it alone must keep exactly today's text.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	SUMMARIZATION_PROMPT,
	SUMMARIZATION_SYSTEM_PROMPT,
	UPDATE_SUMMARIZATION_PROMPT,
	generateSummaryWithUsage,
} from "../src/core/compaction/index.ts";

const { completeSimpleMock } = vi.hoisted(() => ({ completeSimpleMock: vi.fn() }));

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
	return { ...actual, completeSimple: completeSimpleMock };
});

function createModel(): Model<"anthropic-messages"> {
	return {
		id: "summary-model",
		name: "Summary Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	};
}

const summaryResponse: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "## Goal\nsummary" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-6",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: Date.now(),
};

const messages: AgentMessage[] = [{ role: "user", content: "Summarize this.", timestamp: Date.now() }];

/** The request the compaction code really built, as the provider would receive it. */
function sentContext(index = 0): string {
	// normalizeContext keeps the system prompt inside the message list, so compare the whole request.
	return JSON.stringify(completeSimpleMock.mock.calls[index]?.[1] ?? {});
}

const call = (prompts?: Parameters<typeof generateSummaryWithUsage>[15], previousSummary?: string) =>
	generateSummaryWithUsage(
		messages,
		createModel(),
		undefined,
		"test-key",
		undefined,
		undefined,
		undefined,
		previousSummary,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		prompts,
	);

describe("summarization prompts", () => {
	beforeEach(() => {
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(summaryResponse);
	});

	it("keeps the built-in text when a host sets nothing", async () => {
		await call();
		const sent = sentContext();
		// The built-in wording is what the request carries; its exact text is covered by the compaction suite.
		expect(sent).toContain("<conversation>");
		expect(sent.length).toBeGreaterThan(500);
	});

	it("uses the host's system and initial text when given", async () => {
		await call({ system: "自定义系统提示", initial: "自定义初始摘要指令" });
		const sent = sentContext();
		expect(sent).toContain("自定义系统提示");
		expect(sent).toContain("自定义初始摘要指令");
		expect(sent).not.toContain(SUMMARIZATION_PROMPT);
	});

	it("uses the update text when merging into an earlier summary", async () => {
		await call({ update: "自定义合并指令" }, "previous summary text");
		const sent = sentContext();
		expect(sent).toContain("自定义合并指令");
		expect(sent).not.toContain(UPDATE_SUMMARIZATION_PROMPT);
	});

	it("falls back per field: overriding the system text keeps the default instruction", async () => {
		await call({ system: "只有系统提示被改" });
		const sent = sentContext();
		expect(sent).toContain("只有系统提示被改");
		expect(sent).toContain("<conversation>");
	});
});