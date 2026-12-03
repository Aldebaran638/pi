import { type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import type { ToolDefinition } from "./extensions/index.ts";

export interface ToolUseAction {
	description: string;
	parameters: TSchema;
	execute(input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | unknown;
	terminate?: boolean;
}

const PARAMETERS = Type.Object(
	{ action: Type.String(), input: Type.Record(Type.String(), Type.Unknown()) },
	{ additionalProperties: false },
);

export function createToolUse(actions: ReadonlyMap<string, ToolUseAction>): ToolDefinition<typeof PARAMETERS> {
	return {
		name: "tool_use",
		label: "Tool use",
		description: [...actions]
			.map(([name, action]) => `${name}: ${action.description} Parameters: ${JSON.stringify(action.parameters)}`)
			.join("\n"),
		promptSnippet: "Run a registered special action by name with structured arguments",
		parameters: PARAMETERS,
		executionMode: "sequential",
		async execute(_id, { action, input }, signal) {
			signal?.throwIfAborted();
			const handler = actions.get(action);
			if (!handler) throw new Error(`Unknown tool_use action: ${action}`);
			if (!Value.Check(handler.parameters, input)) throw new Error(`Invalid arguments for ${action}`);
			const result = await handler.execute(input, signal);
			return {
				content: [{ type: "text", text: JSON.stringify(result) }],
				details: result,
				terminate: handler.terminate,
			};
		},
	};
}
