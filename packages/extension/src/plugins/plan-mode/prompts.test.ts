import { describe, expect, it } from 'vitest'

import {
	buildPlannerSystemPrompt,
	buildSubtaskTaskPrompt,
	buildWorkerSystemPrompt,
	formatCurrentPlan,
} from './prompts'

describe('plan-mode prompts', () => {
	it('injects target language into both planner and worker system prompts', () => {
		const zhPlanner = buildPlannerSystemPrompt('zh-CN', false)
		const enPlanner = buildPlannerSystemPrompt('en-US', false)
		const zhWorker = buildWorkerSystemPrompt('zh-CN')
		const enWorker = buildWorkerSystemPrompt('en-US')

		expect(zhPlanner).toContain('Default working language: **中文**')
		expect(enPlanner).toContain('Default working language: **English**')
		expect(zhWorker).toContain('Default working language: **中文**')
		expect(enWorker).toContain('Default working language: **English**')
		expect(zhWorker).toContain('<subtask_rules>')
	})

	it('isolates planner examples and switches DOM guidance based on allowDirectDomActions', () => {
		const strictPlanner = buildPlannerSystemPrompt('en-US', false)
		expect(strictPlanner).toContain('disabled in planner mode')
		expect(strictPlanner).toContain('delegate ALL clicking, typing, selecting, pagination')
		expect(strictPlanner).not.toContain('Add to Cart')
		expect(strictPlanner).not.toContain('{"click_element_by_index"')

		const permissivePlanner = buildPlannerSystemPrompt('en-US', true)
		expect(permissivePlanner).toContain('Direct DOM tools')
		expect(permissivePlanner).toContain('enabled for trivial one-off interactions')
	})

	it('builds subtask prompt with and without context', () => {
		expect(buildSubtaskTaskPrompt({ goal: '  Submit row 1  ' })).toBe(
			'<subtask_goal>\nSubmit row 1\n</subtask_goal>'
		)

		expect(
			buildSubtaskTaskPrompt({
				goal: 'Submit row 1',
				context: '  SKU: A1, Qty: 2  ',
			})
		).toBe(
			'<subtask_goal>\nSubmit row 1\n</subtask_goal>\n\n<subtask_context>\nSKU: A1, Qty: 2\n</subtask_context>'
		)

		expect(
			buildSubtaskTaskPrompt({
				goal: 'Submit row 1',
				context: '   ',
			})
		).toBe('<subtask_goal>\nSubmit row 1\n</subtask_goal>')
	})

	it('formats <current_plan> cleanly and returns empty string when there are no items', () => {
		expect(formatCurrentPlan([])).toBe('')

		const formatted = formatCurrentPlan([
			{ id: 'b1', title: 'Batch 1', status: 'completed', note: '5 rows saved' },
			{ id: 'b2', title: 'Batch 2', status: 'in_progress' },
			{ id: 'b3', title: 'Batch 3', status: 'pending' },
			{ id: 'b4', title: 'Batch 4', status: 'failed', note: 'Tab closed' },
		])

		expect(formatted).toContain('<current_plan>')
		expect(formatted).toContain('Progress: 1/4 completed, 1 in_progress, 1 pending, 1 failed')
		expect(formatted).toContain('- [completed] (b1) Batch 1 — 5 rows saved')
		expect(formatted).toContain('- [in_progress] (b2) Batch 2')
		expect(formatted).toContain('- [pending] (b3) Batch 3')
		expect(formatted).toContain('- [failed] (b4) Batch 4 — Tab closed')
		expect(formatted).toContain('</current_plan>')
	})
})
