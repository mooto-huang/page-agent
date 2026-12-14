import { InvokeError, InvokeErrorTypes } from '@page-agent/llms'
import chalk from 'chalk'
import * as z from 'zod/v4'

import type { PageAgentTool } from '../tools'

const log = console.log.bind(console, chalk.yellow('[autoFixer]'))

// DeepSeek models leak native tool-call tokens into `content` when the server's tool parser is off or fails.
const DEEPSEEK_TOOL_CALL_RE =
	/<[｜|]tool[▁_]call[▁_]begin[｜|]>function<[｜|]tool[▁_]sep[｜|]>([^\s<]+)\s*([\s\S]*?)(?:<[｜|]tool[▁_]call[▁_]end[｜|]>|$)/

/**
 * Normalize LLM response and fix common format issues.
 *
 * Handles:
 * - No tool_calls but JSON in message.content (fallback)
 * - Leaked DeepSeek native tool-call tokens in message.content
 * - Model returns action name as tool call instead of AgentOutput
 * - Arguments wrapped as double JSON string
 * - Nested function call format
 * - Missing action field (fallback to wait)
 * - Primitive action input for single-field tools (e.g. `{"click_element_by_index": 2}`)
 * - etc.
 */
export function normalizeResponse(response: any, tools?: Map<string, PageAgentTool>): any {
	let resolvedArguments: any

	const choice = (response as { choices?: Choice[] }).choices?.[0]
	if (!choice) {
		throw new InvokeError(
			InvokeErrorTypes.INVALID_SCHEMA,
			'No choices in response',
			undefined,
			response
		)
	}

	const message = choice.message
	if (!message) {
		throw new InvokeError(
			InvokeErrorTypes.INVALID_SCHEMA,
			'No message in choice',
			undefined,
			response
		)
	}

	const toolCall = message.tool_calls?.[0]

	// fix level and location of arguments

	if (
		typeof toolCall?.function?.arguments === 'string' &&
		toolCall.function.arguments.trim() !== ''
	) {
		const fnName = toolCall.function.name
		if (fnName && fnName !== 'AgentOutput') {
			log(`#1: fixing tool_call (${fnName})`)
		}
		resolvedArguments = resolveToolCallArgs(fnName, toolCall.function.arguments)
	} else if (message.content) {
		// case: sometimes the model returns json or leaked tool-call tokens in content instead of tool_calls
		const content = message.content.trim()
		const leakedToolCall = extractLeakedToolCall(content)
		if (leakedToolCall) {
			log(`#1b: fixing leaked tool_call in content (${leakedToolCall.name})`)
			resolvedArguments = resolveToolCallArgs(leakedToolCall.name, leakedToolCall.arguments)
		} else {
			const jsonInContent = retrieveJsonFromString(content)
			if (!jsonInContent) {
				throw new InvokeError(
					InvokeErrorTypes.NO_TOOL_CALL,
					'No tool_call and the message content does not contain valid JSON',
					undefined,
					response
				)
			}

			const parsedContent = safeJsonParse(jsonInContent)
			let toolName: string | undefined
			let rawArgs: unknown = parsedContent

			// case: sometimes the content json includes upper level wrapper
			if (
				parsedContent?.type === 'function' &&
				parsedContent.function &&
				typeof parsedContent.function === 'object'
			) {
				log(`#3: fixing tool_call`)
				toolName = parsedContent.function.name
				rawArgs = parsedContent.function.arguments
			} else if (
				parsedContent &&
				typeof parsedContent === 'object' &&
				typeof parsedContent.name === 'string' &&
				'arguments' in parsedContent
			) {
				log(`#2: fixing tool_call`)
				toolName = parsedContent.name
				rawArgs = parsedContent.arguments
			}

			resolvedArguments = resolveToolCallArgs(toolName, rawArgs)
		}
	} else {
		throw new InvokeError(
			InvokeErrorTypes.NO_TOOL_CALL,
			'No tool_call nor message content is present',
			undefined,
			response
		)
	}

	if (
		typeof resolvedArguments !== 'object' ||
		resolvedArguments === null ||
		Array.isArray(resolvedArguments)
	) {
		throw new InvokeError(
			InvokeErrorTypes.INVALID_TOOL_ARGS,
			'Normalized tool arguments must be a JSON object',
			undefined,
			response
		)
	}

	// fix double stringified action
	if (resolvedArguments.action) {
		resolvedArguments.action = safeJsonParse(resolvedArguments.action)
	}

	// validate and fix action input using tool schemas
	if (resolvedArguments.action && tools) {
		resolvedArguments.action = validateAction(resolvedArguments.action, tools, response)
	}

	// fix incomplete formats
	if (!resolvedArguments.action) {
		log(`#5: fixing tool_call`)
		resolvedArguments.action = { wait: { seconds: 1 } }
	}

	// pack back to standard format
	return {
		...response,
		choices: [
			{
				...choice,
				message: {
					...message,
					tool_calls: [
						{
							...(toolCall || {}),
							function: {
								...(toolCall?.function || {}),
								name: 'AgentOutput',
								arguments: JSON.stringify(resolvedArguments),
							},
						},
					],
				},
			},
		],
	}
}

/**
 * Unwrap double-stringified arguments and wrap direct action-tool calls into `{ action: { [toolName]: args } }`.
 */
function resolveToolCallArgs(toolName: string | undefined, rawArgs: unknown): unknown {
	let parsed = safeJsonParse(rawArgs)
	if (typeof parsed === 'string') {
		parsed = safeJsonParse(parsed)
	}

	if (toolName && toolName !== 'AgentOutput') {
		// Some models emit a full AgentOutput payload even under a non-AgentOutput function name.
		return isAgentOutputLike(parsed) ? parsed : { action: { [toolName]: parsed } }
	}

	// Action-level-only payload (e.g. `{"click_element_by_index": {"index": 2}}`)
	if (
		typeof parsed === 'object' &&
		parsed !== null &&
		!Array.isArray(parsed) &&
		!isAgentOutputLike(parsed)
	) {
		log(`#4: fixing tool_call`)
		return { action: parsed }
	}

	return parsed
}

function isAgentOutputLike(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
	return (
		'action' in value ||
		'evaluation_previous_goal' in value ||
		'memory' in value ||
		'next_goal' in value ||
		'thinking' in value
	)
}

function extractLeakedToolCall(content: string): { name: string; arguments: unknown } | null {
	const match = DEEPSEEK_TOOL_CALL_RE.exec(content)
	if (!match) return null
	const parsedArgs = retrieveJsonFromString(match[2])
	if (parsedArgs === null) return null
	return { name: match[1], arguments: parsedArgs }
}

/**
 * Validate action against tool schemas. Provides clear error messages
 * instead of letting the union schema produce unreadable errors.
 *
 * Also coerces primitive inputs for single-field tools:
 * e.g. `{"click_element_by_index": 2}` → `{"click_element_by_index": {"index": 2}}`
 */
function validateAction(action: any, tools: Map<string, PageAgentTool>, response?: unknown): any {
	if (typeof action !== 'object' || action === null) return action

	const toolName = Object.keys(action)[0]
	if (!toolName) return action

	const tool = tools.get(toolName)
	if (!tool) {
		const available = Array.from(tools.keys()).join(', ')
		throw new InvokeError(
			InvokeErrorTypes.INVALID_TOOL_ARGS,
			`Unknown action "${toolName}". Available: ${available}`,
			undefined,
			response
		)
	}

	let value = action[toolName]
	const schema = tool.inputSchema

	// coerce primitive input for single-field tools
	if (schema instanceof z.ZodObject && value !== null && typeof value !== 'object') {
		const requiredKey = Object.keys(schema.shape).find(
			(k) => !(schema.shape as Record<string, z.ZodType>)[k].safeParse(undefined).success
		)
		if (requiredKey) {
			log(`coercing primitive action input for "${toolName}"`)
			value = { [requiredKey]: value }
		}
	}

	const result = schema.safeParse(value)
	if (!result.success) {
		throw new InvokeError(
			InvokeErrorTypes.INVALID_TOOL_ARGS,
			`Invalid input for action "${toolName}": ${z.prettifyError(result.error)}`,
			result.error,
			response
		)
	}

	return { [toolName]: result.data }
}

/**
 * Safely parse JSON, return original input if not json.
 */
function safeJsonParse(input: any): any {
	if (typeof input === 'string') {
		try {
			return JSON.parse(input.trim())
		} catch {
			return input
		}
	}
	return input
}

/**
 * Extract and parse JSON from a string.
 * - Treat content between the first `{` and the last `}` as JSON.
 * - Try to parse that content as JSON and return the parsed value (object/array/primitive) if successful, otherwise return null.
 */
function retrieveJsonFromString(str: string): any {
	try {
		const json = /({[\s\S]*})/.exec(str) ?? []
		if (json.length === 0) {
			return null
		}
		return JSON.parse(json[0]!)
	} catch {
		return null
	}
}

interface Choice {
	message?: {
		role?: 'assistant'
		content?: string
		tool_calls?: {
			id?: string
			type?: 'function'
			function?: {
				name?: string
				arguments?: string
			}
		}[]
	}
	index?: 0
	finish_reason?: 'tool_calls'
}
