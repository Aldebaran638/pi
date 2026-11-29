import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { createHarness, getAssistantTexts, getMessageText, type Harness } from "./harness.ts";

const decision = 'PI_TASK_RESUME {"decision":"continue","nextStep":"Verify the changes"}';
const oldContext = "old context ".repeat(190);
const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

async function setup(tools: AgentTool[] = []) {
	const harness = await createHarness({
		models: [{ id: "faux-1", contextWindow: 2400, maxTokens: 300 }],
		settings: { compaction: { enabled: true, reserveTokens: 1600, keepRecentTokens: 30 } },
		tools,
	});
	harnesses.push(harness);
	harness.sessionManager.appendMessage({ role: "user", content: oldContext, timestamp: Date.now() - 2 });
	harness.sessionManager.appendMessage(fauxAssistantMessage("Previous task complete", { timestamp: Date.now() - 1 }));
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
	return harness;
}

it("compacts after tool results and continues the same run without repeating the tool", async () => {
	const execute = vi.fn(async () => ({
		content: [{ type: "text" as const, text: "tool output ".repeat(70) }],
		details: {},
	}));
	const harness = await setup([
		{ name: "check", label: "Check", description: "Check", parameters: Type.Object({}), execute },
	]);
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("check", {}), { stopReason: "toolUse" }),
		(context) => {
			expect(context.messages.map(getMessageText).join()).not.toContain("PI_TASK_RESUME");
			return fauxAssistantMessage("Earlier context summarized");
		},
		fauxAssistantMessage("The check was started"),
		(context) => {
			expect(context.messages.map(getMessageText).join()).not.toContain(oldContext);
			expect(context.messages.map(getMessageText).join()).toContain("Earlier context summarized");
			expect(context.messages.at(-1)?.role).toBe("toolResult");
			return fauxAssistantMessage("Done");
		},
	]);

	await harness.session.prompt("Run the check and report the result.");

	expect(harness.eventsOfType("compaction_end").at(0)).toMatchObject({
		reason: "threshold",
		result: { summary: expect.stringContaining("Earlier context summarized") },
	});
	expect(execute).toHaveBeenCalledTimes(1);
	expect(harness.faux.state.callCount).toBe(4);
	expect(harness.eventsOfType("agent_end")).toHaveLength(1);
	expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
	expect(getAssistantTexts(harness).at(-1)).toBe("Done");
});

it("does not make another request when between-turn compaction is cancelled", async () => {
	const execute = vi.fn(async () => ({
		content: [{ type: "text" as const, text: "tool output ".repeat(70) }],
		details: {},
	}));
	const harness = await setup([
		{ name: "check", label: "Check", description: "Check", parameters: Type.Object({}), execute },
	]);
	harness.session.subscribe((event) => {
		if (event.type === "compaction_start") harness.session.abortCompaction();
	});
	harness.setResponses([fauxAssistantMessage(fauxToolCall("check", {}), { stopReason: "toolUse" })]);

	await harness.session.prompt("Run the check and report the result.");

	expect(execute).toHaveBeenCalledTimes(1);
	expect(harness.faux.state.callCount).toBe(1);
	expect(harness.eventsOfType("compaction_end").at(0)).toMatchObject({ aborted: true, willRetry: false });
	expect(harness.eventsOfType("agent_end")).toHaveLength(1);
	expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
});

it("uses the saved summary and an internal handoff to resume an unfinished task", async () => {
	const harness = await setup();
	harness.setResponses([
		fauxAssistantMessage("I made the changes. Verification is pending."),
		(context) => {
			const prompt = context.messages.map(getMessageText).join();
			expect(prompt).toContain("Apply the changes and verify them.");
			expect(prompt).toContain("Verification is pending.");
			return fauxAssistantMessage(`Progress summarized\n${decision}`);
		},
		(context) => {
			expect(getMessageText(context.messages.at(-1))).toContain("Verify the changes");
			return fauxAssistantMessage("Verified the changes.");
		},
	]);

	await harness.session.prompt(`Apply the changes and verify them. ${"Details ".repeat(60)}`);

	expect(harness.eventsOfType("compaction_end").at(0)).toMatchObject({
		reason: "threshold",
		result: { summary: "Progress summarized" },
		willRetry: false,
	});
	expect(harness.faux.state.callCount).toBe(3);
	expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
	expect(getAssistantTexts(harness).at(-1)).toBe("Verified the changes.");
});

it.each([
	'PI_TASK_RESUME {"decision":"stop"}',
	'PI_TASK_RESUME {"decision":"continue","nextStep":""}',
	"PI_TASK_RESUME malformed",
])("saves the summary and stops for %s", async (marker) => {
	const harness = await setup();
	harness.setResponses([
		fauxAssistantMessage("Which version should I use?"),
		fauxAssistantMessage(`Progress summarized\n${marker}`),
	]);

	await harness.session.prompt(`Update the dependency. ${"Details ".repeat(60)}`);

	expect(harness.faux.state.callCount).toBe(2);
	expect(harness.eventsOfType("compaction_end").at(0)?.result?.summary).toBe("Progress summarized");
});

it("honors queued user input instead of the summary's next step", async () => {
	const harness = await setup();
	harness.setResponses([
		fauxAssistantMessage("Verification is pending."),
		async () => {
			await harness.session.steer("Skip verification.");
			return fauxAssistantMessage(`Progress summarized\n${decision}`);
		},
		(context) => {
			expect(getMessageText(context.messages.at(-1))).toBe("Skip verification.");
			return fauxAssistantMessage("Verification skipped.");
		},
	]);

	await harness.session.prompt(`Make and verify the changes. ${"Details ".repeat(60)}`);

	expect(harness.faux.state.callCount).toBe(3);
	expect(getAssistantTexts(harness).at(-1)).toBe("Verification skipped.");
});

it("does not send a continuation request when automatic compaction is cancelled", async () => {
	const harness = await setup();
	harness.session.subscribe((event) => {
		if (event.type === "compaction_start") harness.session.abortCompaction();
	});
	harness.setResponses([
		fauxAssistantMessage("Verification is pending."),
		fauxAssistantMessage(`Progress summarized\n${decision}`),
	]);

	await harness.session.prompt(`Make and verify the changes. ${"Details ".repeat(60)}`);

	expect(harness.eventsOfType("compaction_end").at(0)).toMatchObject({ aborted: true, willRetry: false });
	expect(harness.faux.state.callCount).toBe(1);
	expect(getAssistantTexts(harness).at(-1)).toBe("Verification is pending.");
});

it("only resumes once for the same user request even if it compacts again", async () => {
	const harness = await setup();
	harness.setResponses([
		fauxAssistantMessage("Verification is pending."),
		fauxAssistantMessage(`Progress summarized\n${decision}`),
		() => fauxAssistantMessage(`Verification output: ${"result ".repeat(500)}`, { timestamp: Date.now() + 1 }),
		(context) => {
			expect(context.messages.map(getMessageText).join()).not.toContain("PI_TASK_RESUME");
			return fauxAssistantMessage("Verification output summarized");
		},
		fauxAssistantMessage("Latest progress summarized"),
	]);

	await harness.session.prompt(`Make and verify the changes. ${"Details ".repeat(60)}`);

	expect(harness.eventsOfType("compaction_end")).toHaveLength(2);
	expect(harness.eventsOfType("compaction_end").at(-1)?.result?.summary).toContain("Verification output summarized");
	expect(harness.eventsOfType("agent_start")).toHaveLength(2);
	expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
});

it("does not judge whether to resume after a terminating tool", async () => {
	const execute = vi.fn(async () => ({
		content: [{ type: "text" as const, text: "Waiting for user confirmation" }],
		details: {},
		terminate: true,
	}));
	const harness = await setup([
		{ name: "approval", label: "Approval", description: "Ask for approval", parameters: Type.Object({}), execute },
	]);
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("approval", {}), { stopReason: "toolUse" }),
		(context) => {
			expect(context.messages.map(getMessageText).join()).not.toContain("PI_TASK_RESUME");
			return fauxAssistantMessage("The user still needs to approve the plan.");
		},
	]);

	await harness.session.prompt(`Propose a plan and wait for my approval. ${"Details ".repeat(60)}`);

	expect(execute).toHaveBeenCalledTimes(1);
	expect(harness.faux.state.callCount).toBe(2);
	expect(harness.eventsOfType("compaction_end").at(0)?.result?.summary).toBe(
		"The user still needs to approve the plan.",
	);
	expect(harness.eventsOfType("agent_start")).toHaveLength(1);
});
