import { InvokeError, InvokeErrorTypes } from '@page-agent/llms'
import { describe, expect, it } from 'vitest'
import * as z from 'zod/v4'

import type { PageAgentTool } from '../tools'
import { normalizeResponse } from './autoFixer'

const tools = new Map<string, PageAgentTool>([
	[
		'click_element_by_index',
		{
			description: 'Click element by index',
			inputSchema: z.object({ index: z.number().int().min(0) }),
			execute: async () => 'clicked',
		},
	],
	[
		'open_new_tab',
		{
			description: 'Open a new browser tab',
			inputSchema: z.object({ url: z.string() }),
			execute: async () => 'opened',
		},
	],
	[
		'wait',
		{
			description: 'Wait for seconds',
			inputSchema: z.object({ seconds: z.number().default(1) }),
			execute: async () => 'waited',
		},
	],
])

function toolCallResponse(name: string, args: unknown) {
	return {
		choices: [
			{
				index: 0,
				finish_reason: 'tool_calls' as const,
				message: {
					role: 'assistant' as const,
					tool_calls: [
						{
							id: 'call_1',
							type: 'function' as const,
							function: {
								name,
								arguments: typeof args === 'string' ? args : JSON.stringify(args),
							},
						},
					],
				},
			},
		],
	}
}

function contentResponse(content: string | null) {
	return {
		choices: [
			{
				index: 0,
				finish_reason: 'stop' as const,
				message: {
					role: 'assistant' as const,
					content: content ?? undefined,
				},
			},
		],
	}
}

function parseNormalizedArgs(normalized: any) {
	return JSON.parse(normalized.choices[0].message.tool_calls[0].function.arguments)
}

describe('normalizeResponse', () => {
	it('preserves function.name when the model calls an action tool directly (#1)', () => {
		const res = normalizeResponse(
			toolCallResponse('open_new_tab', { url: 'https://a.test' }),
			tools
		)
		expect(res.choices[0].message.tool_calls[0].function.name).toBe('AgentOutput')
		expect(parseNormalizedArgs(res)).toEqual({
			action: { open_new_tab: { url: 'https://a.test' } },
		})
	})

	it('coerces primitive args on direct action tool calls', () => {
		const res = normalizeResponse(toolCallResponse('click_element_by_index', '13'), tools)
		expect(parseNormalizedArgs(res)).toEqual({
			action: { click_element_by_index: { index: 13 } },
		})
	})

	it('keeps AgentOutput-shaped args even when function.name is not AgentOutput', () => {
		const payload = {
			evaluation_previous_goal: 'ok',
			action: { click_element_by_index: { index: 5 } },
		}
		const res = normalizeResponse(toolCallResponse('click_element_by_index', payload), tools)
		expect(parseNormalizedArgs(res)).toEqual(payload)
	})

	it('reports the unknown function.name instead of the first arg key (#1)', () => {
		const raw = toolCallResponse('go_to_url', { url: 'https://a.test' })
		let err: unknown
		try {
			normalizeResponse(raw, tools)
		} catch (e) {
			err = e
		}

		expect(err).toBeInstanceOf(InvokeError)
		expect(err).toMatchObject({
			type: InvokeErrorTypes.INVALID_TOOL_ARGS,
			message: expect.stringContaining('Unknown action "go_to_url"'),
			rawResponse: raw,
		})
	})

	it('extracts tool name and JSON args from leaked DeepSeek native tool-call tokens in content', () => {
		const content =
			'<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>open_new_tab\n' +
			'```json\n{"url": "https://a.test"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>'
		const res = normalizeResponse(contentResponse(content), tools)
		expect(parseNormalizedArgs(res)).toEqual({
			action: { open_new_tab: { url: 'https://a.test' } },
		})
	})

	it('handles ASCII-bar DeepSeek tool-call tokens without closing tags', () => {
		const content = '<|tool_call_begin|>function<|tool_sep|>click_element_by_index\n{"index": 7}'
		const res = normalizeResponse(contentResponse(content), tools)
		expect(parseNormalizedArgs(res)).toEqual({
			action: { click_element_by_index: { index: 7 } },
		})
	})

	it('parses AgentOutput JSON prefixed with <agent_output> in message.content', () => {
		const content =
			'<agent_output>\n{"evaluation_previous_goal":"ok","memory":"m","next_goal":"click","action":{"click_element_by_index":{"index":13}}}'
		const res = normalizeResponse(contentResponse(content), tools)
		expect(parseNormalizedArgs(res)).toEqual({
			evaluation_previous_goal: 'ok',
			memory: 'm',
			next_goal: 'click',
			action: { click_element_by_index: { index: 13 } },
		})
	})

	it('preserves tool name in content-wrapped tool call objects (#2 and #3)', () => {
		const wrappedName = contentResponse(
			JSON.stringify({ name: 'open_new_tab', arguments: '{"url":"https://a.test"}' })
		)
		expect(parseNormalizedArgs(normalizeResponse(wrappedName, tools))).toEqual({
			action: { open_new_tab: { url: 'https://a.test' } },
		})

		const wrappedFunction = contentResponse(
			JSON.stringify({
				type: 'function',
				function: { name: 'open_new_tab', arguments: { url: 'https://b.test' } },
			})
		)
		expect(parseNormalizedArgs(normalizeResponse(wrappedFunction, tools))).toEqual({
			action: { open_new_tab: { url: 'https://b.test' } },
		})
	})

	it('wraps action-level-only JSON in content (#4) and falls back to wait when action is omitted (#5)', () => {
		const actionOnly = contentResponse('{"click_element_by_index": 2}')
		expect(parseNormalizedArgs(normalizeResponse(actionOnly, tools))).toEqual({
			action: { click_element_by_index: { index: 2 } },
		})

		const reflectionOnly = contentResponse('{"evaluation_previous_goal": "waiting"}')
		expect(parseNormalizedArgs(normalizeResponse(reflectionOnly, tools))).toEqual({
			evaluation_previous_goal: 'waiting',
			action: { wait: { seconds: 1 } },
		})
	})

	it('throws retryable InvokeError with rawResponse when content has invalid JSON or no tool call', () => {
		const malformed = contentResponse('<agent_output>\n{"action": {"click_element_by_index": ')
		let err1: unknown
		try {
			normalizeResponse(malformed, tools)
		} catch (e) {
			err1 = e
		}
		expect(err1).toBeInstanceOf(InvokeError)
		expect(err1).toMatchObject({
			type: InvokeErrorTypes.NO_TOOL_CALL,
			retryable: true,
			rawResponse: malformed,
		})

		const empty = contentResponse(null)
		let err2: unknown
		try {
			normalizeResponse(empty, tools)
		} catch (e) {
			err2 = e
		}
		expect(err2).toMatchObject({
			type: InvokeErrorTypes.NO_TOOL_CALL,
			retryable: true,
			rawResponse: empty,
		})
	})

	it('throws INVALID_TOOL_ARGS with rawResponse when normalized arguments are not an object', () => {
		const raw = toolCallResponse('AgentOutput', 'null')
		let err: unknown
		try {
			normalizeResponse(raw, tools)
		} catch (e) {
			err = e
		}
		expect(err).toMatchObject({
			type: InvokeErrorTypes.INVALID_TOOL_ARGS,
			retryable: true,
			rawResponse: raw,
		})
	})
})
