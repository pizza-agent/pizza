import type { AgentTool } from "../agent/types.js";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.js";

/** Wrap a ToolDefinition into an AgentTool for the core runtime. */
export function wrapToolDefinition<TDetails = unknown>(
	definition: ToolDefinition<any, TDetails>,
	ctxFactory?: (maxOutputBytes?: number) => ExtensionContext,
): AgentTool<any, TDetails> {
	return {
		name: definition.name,
		description: definition.description,
		parameters: definition.parameters,
		prepareArguments: definition.prepareArguments,
		resolve: definition.resolve,
		executionMode: definition.executionMode,
		execute: (toolCallId, params, signal, onUpdate, maxOutputBytes) =>
			definition.execute(toolCallId, params, signal, onUpdate, ctxFactory?.(maxOutputBytes) as ExtensionContext),
	};
}

/** Wrap multiple ToolDefinitions into AgentTools for the core runtime. */
export function wrapToolDefinitions(
	definitions: ToolDefinition<any, any>[],
	ctxFactory?: (maxOutputBytes?: number) => ExtensionContext,
): AgentTool<any>[] {
	return definitions.map((definition) => wrapToolDefinition(definition, ctxFactory));
}

/**
 * Synthesize a minimal ToolDefinition from an AgentTool.
 *
 * This keeps the internal registry definition-first even when a caller
 * provides plain AgentTool overrides that do not include prompt metadata or renderers.
 */
export function createToolDefinitionFromAgentTool(tool: AgentTool<any>): ToolDefinition<any, unknown> {
	return {
		name: tool.name,
		label: (tool as any).label, // label is inherited from Tool interface
		description: tool.description,
		parameters: tool.parameters as any,
		prepareArguments: tool.prepareArguments,
		resolve: tool.resolve,
		executionMode: tool.executionMode,
		execute: async (toolCallId, params, signal, onUpdate) => tool.execute(toolCallId, params, signal, onUpdate),
	};
}
