import {
	type AgentActivity,
	type AgentConfig,
	PageAgentCore,
	type PageAgentCoreConfig,
} from '@page-agent/core'
import type { BrowserState } from '@page-agent/page-controller'
import { describe, expect, it, vi } from 'vitest'

import type { RemotePageController } from '../../agent/RemotePageController'
import type { TabsController } from '../../agent/TabsController'
import {
	type PlanModeBaseline,
	type PlanModeSnapshot,
	createPlanMode,
	parsePlanModeCommand,
} from './controller'
import { DEFAULT_PLAN_MODE_CONFIG, type PlanModeConfig } from './storage'

type TestFetch = (...args: Parameters<typeof globalThis.fetch>) => Promise<Response>

interface CapturedRequest {
	systemPrompt: string
	userPrompt: string
	toolsJson: string
}

function agentResponse(
	args: unknown,
	usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } = {
		prompt_tokens: 120,
		completion_tokens: 30,
		total_tokens: 150,
	}
): Response {
	return new Response(
		JSON.stringify({
			choices: [
				{
					finish_reason: 'tool_calls',
					message: {
						tool_calls: [
							{
								function: {
									name: 'AgentOutput',
									arguments: JSON.stringify(args),
								},
							},
						],
					},
				},
			],
			usage,
		})
	)
}

function createCapturingFetch(responses: (Response | (() => Promise<Response>))[]) {
	const requests: CapturedRequest[] = []
	let index = 0

	const customFetch: TestFetch = async (_url, init) => {
		const rawBody = typeof init?.body === 'string' ? init.body : '{}'
		const body = JSON.parse(rawBody) as {
			messages?: { role: string; content: string }[]
			tools?: unknown
		}
		const systemPrompt = body.messages?.find((m) => m.role === 'system')?.content ?? ''
		const userPrompt = body.messages?.find((m) => m.role === 'user')?.content ?? ''
		requests.push({
			systemPrompt,
			userPrompt,
			toolsJson: JSON.stringify(body.tools ?? []),
		})

		const item = responses[index++]
		if (!item) {
			throw new Error(`Unexpected LLM call #${index}`)
		}
		return typeof item === 'function' ? item() : item
	}

	return { customFetch, requests }
}

function createMockTabsController(overrides: Partial<TabsController> = {}): TabsController {
	return {
		currentTabId: 10,
		getTabInfo: vi.fn(async (tabId: number) => ({
			title: `Tab ${tabId}`,
			url: `https://example.test/tab-${tabId}`,
		})),
		syncTabs: vi.fn(async () => {}),
		waitUntilTabLoaded: vi.fn(async () => {}),
		openNewTab: vi.fn(async () => 'Opened tab'),
		switchToTab: vi.fn(async () => 'Switched tab'),
		closeTab: vi.fn(async () => 'Closed tab'),
		summarizeTabs: vi.fn(async () => '| Tab ID | URL | Title | Status | Current |'),
		init: vi.fn(async () => {}),
		dispose: vi.fn(),
		...overrides,
	} as unknown as TabsController
}

function createMockPageController(browserState: Partial<BrowserState> = {}) {
	const state: BrowserState = {
		url: 'https://example.test/list',
		title: 'Source List',
		header: '| Tab ID | URL |\n| 10 | https://example.test/list |',
		content: '[0]<button>Next</button>',
		footer: '',
		...browserState,
	}

	return {
		showMask: vi.fn(async () => {}),
		hideMask: vi.fn(async () => {}),
		dispose: vi.fn(),
		cleanUpHighlights: vi.fn(async () => {}),
		getLastUpdateTime: vi.fn(async () => Date.now()),
		getBrowserState: vi.fn(async () => ({ ...state })),
		updateTree: vi.fn(async () => {}),
		clickElement: vi.fn(async () => ({ success: true, message: '✅ Clicked element' })),
		inputText: vi.fn(async () => ({ success: true, message: '✅ Typed text' })),
		selectOption: vi.fn(async () => ({ success: true, message: '✅ Selected option' })),
		scroll: vi.fn(async () => ({ success: true, message: '✅ Scrolled' })),
		scrollHorizontally: vi.fn(async () => ({ success: true, message: '✅ Scrolled horizontally' })),
	}
}

function setupHarness(options: {
	responses?: (Response | (() => Promise<Response>))[]
	customFetch?: TestFetch
	config?: Partial<PlanModeConfig>
	configOverride?: Partial<PlanModeConfig> | false
	baseConfig?: Partial<AgentConfig>
	tabsController?: TabsController
	pageController?: ReturnType<typeof createMockPageController>
	createWorkerAgent?: (config: PageAgentCoreConfig) => PageAgentCore
}) {
	const capture = options.customFetch
		? { customFetch: options.customFetch, requests: [] as CapturedRequest[] }
		: createCapturingFetch(options.responses ?? [])

	const tabsController = options.tabsController ?? createMockTabsController()
	const rawPageController = options.pageController ?? createMockPageController()

	const baseConfig: AgentConfig = {
		baseURL: 'https://llm.test',
		model: 'test-model',
		maxRetries: 0,
		stepDelay: 0,
		maxSteps: 40,
		customFetch: capture.customFetch,
		...options.baseConfig,
	}

	const planModeConfig: PlanModeConfig = {
		...DEFAULT_PLAN_MODE_CONFIG,
		enabled: true,
		...options.config,
	}

	let currentConfig = planModeConfig
	const planMode = createPlanMode({
		tabsController,
		pageController: rawPageController as unknown as RemotePageController,
		baseConfig,
		configOverride: options.configOverride,
		language: 'en-US',
		loadConfig: async () => currentConfig,
		createWorkerAgent: options.createWorkerAgent,
	})

	const wrappedPageController = planMode.wrapPageController(
		rawPageController as unknown as RemotePageController
	)

	const outerAgent = new PageAgentCore({
		...baseConfig,
		customSystemPrompt: 'BASELINE_SYSTEM_PROMPT',
		pageController: wrappedPageController as any,
	})

	const baseline: PlanModeBaseline = {
		tools: new Map(outerAgent.tools),
		systemPrompt: outerAgent.config.customSystemPrompt,
		maxSteps: outerAgent.config.maxSteps,
	}

	return {
		planMode,
		outerAgent,
		baseline,
		rawPageController,
		tabsController,
		requests: capture.requests,
		setLoadedConfig: (next: Partial<PlanModeConfig>) => {
			currentConfig = { ...DEFAULT_PLAN_MODE_CONFIG, ...next }
		},
	}
}

describe('plan-mode controller', () => {
	it('isolates worker context across sequential subtasks and hides planner tools from workers', async () => {
		const { planMode, outerAgent, baseline, requests } = setupHarness({
			responses: [
				// Planner step 0 -> run subtask 1
				agentResponse({
					memory: 'Start batch 1',
					action: {
						run_subtask: {
							goal: 'Process SKU-001',
							context: 'qty=2',
						},
					},
				}),
				// Worker 1 step 0 -> click element
				agentResponse({
					memory: 'SUBTASK_ONE_UNIQUE_MEMORY_TOKEN',
					action: { click_element_by_index: { index: 0 } },
				}),
				// Worker 1 step 1 -> done
				agentResponse({
					action: { done: { text: 'SUBTASK_ONE_DONE_SUMMARY', success: true } },
				}),
				// Planner step 1 -> run subtask 2
				agentResponse({
					memory: 'Batch 1 finished',
					action: {
						run_subtask: {
							goal: 'Process SKU-002',
							context: 'qty=5',
						},
					},
				}),
				// Worker 2 step 0 -> done
				agentResponse({
					action: { done: { text: 'SUBTASK_TWO_DONE_SUMMARY', success: true } },
				}),
				// Planner step 2 -> done
				agentResponse({
					action: { done: { text: 'All batches completed', success: true } },
				}),
			],
		})

		await planMode.prepareForTask(outerAgent, baseline)
		const result = await outerAgent.execute('Process 2 SKUs')

		expect(result.success).toBe(true)
		expect(result.data).toBe('All batches completed')
		expect(requests).toHaveLength(6)

		// Worker 1 request (index 1) and Worker 2 request (index 4) must not expose planner tools.
		expect(requests[1].toolsJson).not.toContain('run_subtask')
		expect(requests[1].toolsJson).not.toContain('update_plan')
		expect(requests[4].toolsJson).not.toContain('run_subtask')
		expect(requests[4].toolsJson).not.toContain('update_plan')

		// Subtask #2 prompt must not contain Subtask #1's step memory or action output.
		expect(requests[4].userPrompt).toContain('<subtask_goal>\nProcess SKU-002\n</subtask_goal>')
		expect(requests[4].userPrompt).not.toContain('SUBTASK_ONE_UNIQUE_MEMORY_TOKEN')
		expect(requests[4].userPrompt).not.toContain('SUBTASK_ONE_DONE_SUMMARY')
		expect(requests[4].userPrompt).not.toContain('<step_1>')

		// Planner step 2 receives summary of subtask 1 & 2, not worker's internal step memory.
		expect(requests[5].userPrompt).toContain('SUBTASK_ONE_DONE_SUMMARY')
		expect(requests[5].userPrompt).toContain('SUBTASK_TWO_DONE_SUMMARY')
		expect(requests[5].userPrompt).not.toContain('SUBTASK_ONE_UNIQUE_MEMORY_TOKEN')
	})

	it('injects <current_plan> into planner <browser_state> only and keeps update_plan output compact', async () => {
		const { planMode, outerAgent, baseline, requests } = setupHarness({
			responses: [
				// Planner step 0: update_plan
				agentResponse({
					action: {
						update_plan: {
							items: [
								{ id: 'b1', title: 'Unique Batch One Title', status: 'pending' },
								{ id: 'b2', title: 'Unique Batch Two Title', status: 'pending' },
							],
						},
					},
				}),
				// Planner step 1: run_subtask
				agentResponse({
					action: {
						run_subtask: {
							plan_item_id: 'b1',
							goal: 'Run batch 1',
						},
					},
				}),
				// Worker step 0: done
				agentResponse({
					action: { done: { text: 'Batch 1 ok', success: true } },
				}),
				// Planner step 2: done
				agentResponse({
					action: { done: { text: 'Finished', success: true } },
				}),
			],
		})

		await planMode.prepareForTask(outerAgent, baseline)
		const result = await outerAgent.execute('Run two batches')

		expect(result.success).toBe(true)

		const step0 = result.history.find((e) => e.type === 'step' && e.stepIndex === 0)
		expect(step0?.type === 'step' && step0.action.output).toContain(
			'✅ Plan updated (0/2 completed, 0 in_progress, 2 pending, 0 failed).'
		)
		expect(step0?.type === 'step' && step0.action.output).not.toContain('Unique Batch Two Title')

		// Planner step 1 prompt includes <current_plan> in <browser_state>, NOT repeated in step 0 history.
		expect(requests[1].userPrompt).toContain('<current_plan>')
		expect(requests[1].userPrompt).toContain('Unique Batch Two Title')

		// Worker prompt (requests[2]) must NOT receive <current_plan>.
		expect(requests[2].userPrompt).not.toContain('<current_plan>')

		// Planner step 2 reflects b1 auto-updated to completed.
		expect(requests[3].userPrompt).toContain('- [completed] (b1) Unique Batch One Title')
	})

	it('auto-tracks plan_item_id across in_progress -> completed/failed', async () => {
		let snapshotDuringWorker: ReturnType<typeof planMode.getPlanSnapshot> = []
		const baseCreateWorker = (cfg: PageAgentCoreConfig) => new PageAgentCore(cfg)

		const { planMode, outerAgent, baseline } = setupHarness({
			createWorkerAgent: (cfg) => {
				snapshotDuringWorker = planMode.getPlanSnapshot()
				return baseCreateWorker(cfg)
			},
			responses: [
				agentResponse({
					action: {
						update_plan: {
							items: [
								{ id: 'item-1', title: 'First', status: 'pending' },
								{ id: 'item-2', title: 'Second', status: 'pending' },
							],
						},
					},
				}),
				agentResponse({
					action: { run_subtask: { plan_item_id: 'item-1', goal: 'Do first' } },
				}),
				agentResponse({
					action: { done: { text: 'First done', success: true } },
				}),
				agentResponse({
					action: { run_subtask: { plan_item_id: 'item-2', goal: 'Do second' } },
				}),
				agentResponse({
					action: { done: { text: 'Could not find button', success: false } },
				}),
				agentResponse({
					action: { done: { text: 'Completed with failure', success: false } },
				}),
			],
		})

		await planMode.prepareForTask(outerAgent, baseline)
		await outerAgent.execute('Track plan items')

		// During worker #2 execution, item-1 was completed and item-2 was in_progress.
		expect(snapshotDuringWorker).toEqual([
			{ id: 'item-1', title: 'First', status: 'completed', note: 'First done' },
			{ id: 'item-2', title: 'Second', status: 'in_progress' },
		])

		expect(planMode.getPlanSnapshot()).toEqual([
			{ id: 'item-1', title: 'First', status: 'completed', note: 'First done' },
			{ id: 'item-2', title: 'Second', status: 'failed', note: 'Could not find button' },
		])
	})

	it('prevents workers from calling showMask, hideMask, or dispose while allowing cleanUpHighlights', async () => {
		const rawPageController = createMockPageController()
		let workerMaskCallsDuringRun = 0
		let workerDisposeCallsDuringRun = 0

		const { planMode, outerAgent, baseline } = setupHarness({
			pageController: rawPageController,
			responses: [
				agentResponse({
					action: { run_subtask: { goal: 'Click once' } },
				}),
				async () => {
					workerMaskCallsDuringRun =
						rawPageController.showMask.mock.calls.length +
						rawPageController.hideMask.mock.calls.length
					workerDisposeCallsDuringRun = rawPageController.dispose.mock.calls.length
					return agentResponse({
						action: { done: { text: 'Clicked', success: true } },
					})
				},
				agentResponse({
					action: { done: { text: 'All done', success: true } },
				}),
			],
		})

		await planMode.prepareForTask(outerAgent, baseline)
		await outerAgent.execute('Test mask isolation')

		// Outer execute() called showMask once at start and hideMask once at end.
		expect(workerMaskCallsDuringRun).toBe(1) // Only outer showMask before worker started
		expect(workerDisposeCallsDuringRun).toBe(0)
		expect(rawPageController.showMask).toHaveBeenCalledTimes(1)
		expect(rawPageController.hideMask).toHaveBeenCalledTimes(1)
		// Subtask cleanUpHighlights + outer cleanUpHighlights both ran.
		expect(rawPageController.cleanUpHighlights).toHaveBeenCalledTimes(2)
		expect(rawPageController.dispose).not.toHaveBeenCalled()

		outerAgent.dispose()
		expect(rawPageController.dispose).toHaveBeenCalledTimes(1)
	})

	it('cascades AbortSignal to active worker, waits for settlement, and does not mark item failed', async () => {
		let workerAgentRef: PageAgentCore | null = null
		const baseCreateWorker = (cfg: PageAgentCoreConfig) => {
			workerAgentRef = new PageAgentCore(cfg)
			return workerAgentRef
		}

		const { planMode, outerAgent, baseline } = setupHarness({
			createWorkerAgent: baseCreateWorker,
			responses: [
				agentResponse({
					action: {
						update_plan: {
							items: [{ id: 'b1', title: 'Slow step', status: 'pending' }],
						},
					},
				}),
				agentResponse({
					action: { run_subtask: { plan_item_id: 'b1', goal: 'Wait long' } },
				}),
				agentResponse({
					action: { wait: { seconds: 10 } },
				}),
			],
		})

		await planMode.prepareForTask(outerAgent, baseline)

		const subtaskWaitStarted = new Promise<void>((resolve) => {
			const onActivity = (event: Event) => {
				const detail = (event as CustomEvent<AgentActivity>).detail
				if (detail?.type === 'executing' && detail.tool.includes('] wait')) {
					outerAgent.removeEventListener('activity', onActivity)
					resolve()
				}
			}
			outerAgent.addEventListener('activity', onActivity)
		})

		const execPromise = outerAgent.execute('Abortable task')
		await subtaskWaitStarted

		planMode.onAbort()
		await outerAgent.stop()
		const result = await execPromise

		expect(outerAgent.status).toBe('stopped')
		expect(result).toMatchObject({ success: false, data: 'Task aborted' })
		expect(workerAgentRef).not.toBeNull()
		expect(workerAgentRef!.disposed).toBe(true)
		expect(planMode.getPlanSnapshot()).toEqual([
			{ id: 'b1', title: 'Slow step', status: 'in_progress' },
		])
		expect(planMode.getSnapshot().subtasks[0]).toMatchObject({
			subtaskNumber: 1,
			status: 'aborted',
		})
	})

	it('reports partial progress diagnostics on worker max_steps and catches onBeforeStep errors', async () => {
		const tabsController = createMockTabsController()
		let shouldThrowBeforeStep = false
		;(tabsController.waitUntilTabLoaded as ReturnType<typeof vi.fn>).mockImplementation(
			async () => {
				if (shouldThrowBeforeStep) {
					throw new Error('Tab 10 is unloaded.')
				}
			}
		)

		const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})

		const { planMode, outerAgent, baseline, requests } = setupHarness({
			tabsController,
			config: { subtaskMaxSteps: 3 },
			responses: [
				// Step 0: run subtask 1 with max_steps=1 (runs steps 0 and 1, then fails step > maxSteps)
				agentResponse({
					action: {
						run_subtask: {
							goal: 'Batch A',
							max_steps: 1,
						},
					},
				}),
				// Worker step 0
				agentResponse(
					{
						memory: 'Submitted SKU-1 and SKU-2; SKU-3 remaining',
						action: { click_element_by_index: { index: 0 } },
					},
					{ prompt_tokens: 450, completion_tokens: 40, total_tokens: 490 }
				),
				// Worker step 1 (still not done -> triggers maxSteps exceeded)
				agentResponse(
					{
						memory: 'Entered SKU-3 qty, about to submit',
						action: { input_text: { index: 1, text: '5' } },
					},
					{ prompt_tokens: 620, completion_tokens: 45, total_tokens: 665 }
				),
				// Planner step 1 -> launch subtask 2 where onBeforeStep fails
				async () => {
					shouldThrowBeforeStep = true
					return agentResponse({
						action: { run_subtask: { goal: 'Batch B' } },
					})
				},
				// Planner step 2 -> recovers and calls done
				agentResponse({
					action: { done: { text: 'Handled max steps and tab error', success: false } },
				}),
			],
		})

		await planMode.prepareForTask(outerAgent, baseline)
		const result = await outerAgent.execute('Recover from worker failures')

		expect(result.success).toBe(false)
		expect(result.data).toBe('Handled max steps and tab error')

		// Planner step 1 saw last worker memory, last action, and active tab.
		expect(requests[3].userPrompt).toContain('❌ Subtask #1 failed')
		expect(requests[3].userPrompt).toContain('Entered SKU-3 qty, about to submit')
		expect(requests[3].userPrompt).toContain('input_text: ✅ Typed text')
		expect(requests[3].userPrompt).toContain('Active tab: [Tab #10] Tab 10')

		// Planner step 2 received structured error from onBeforeStep failure without crashing outer loop.
		expect(requests[4].userPrompt).toContain('❌ Subtask #2 failed')
		expect(requests[4].userPrompt).toContain('Tab 10 is unloaded.')

		const metrics = planMode.getSubtaskMetrics()
		expect(metrics).toHaveLength(2)
		expect(metrics[0]).toMatchObject({
			subtaskNumber: 1,
			status: 'max_steps',
			stepsUsed: 2,
			maxSteps: 1,
			maxPromptTokens: 620,
			totalTokens: 1155,
		})
		expect(metrics[1]).toMatchObject({
			subtaskNumber: 2,
			status: 'error',
			stepsUsed: 0,
		})
		expect(infoSpy).toHaveBeenCalled()
	})

	it('toggles cleanly on the same agent instance and supports allowDirectDomActionsInPlanner', async () => {
		const { planMode, outerAgent, baseline, setLoadedConfig, requests } = setupHarness({
			config: { enabled: true, plannerMaxSteps: 80, allowDirectDomActionsInPlanner: false },
			responses: [
				agentResponse({ action: { done: { text: 'Plan mode run', success: true } } }),
				agentResponse({ action: { done: { text: 'Standard run', success: true } } }),
				agentResponse({ action: { done: { text: 'Permissive plan run', success: true } } }),
			],
		})

		// Run 1: Plan mode strict (DOM action tools removed, planner tools added, maxSteps = 80)
		await planMode.prepareForTask(outerAgent, baseline)
		expect(outerAgent.tools.has('run_subtask')).toBe(true)
		expect(outerAgent.tools.has('update_plan')).toBe(true)
		expect(outerAgent.tools.has('click_element_by_index')).toBe(false)
		expect(outerAgent.tools.has('input_text')).toBe(false)
		expect(outerAgent.tools.has('select_dropdown_option')).toBe(false)
		expect(outerAgent.config.maxSteps).toBe(80)
		await outerAgent.execute('Task 1')
		expect(requests[0].systemPrompt).toContain('coordinator AI agent')

		// Run 2: Disabled -> baseline tools, systemPrompt, and maxSteps restored
		setLoadedConfig({ enabled: false })
		await planMode.prepareForTask(outerAgent, baseline)
		expect(outerAgent.tools.has('run_subtask')).toBe(false)
		expect(outerAgent.tools.has('update_plan')).toBe(false)
		expect(outerAgent.tools.has('click_element_by_index')).toBe(true)
		expect(outerAgent.config.customSystemPrompt).toBe('BASELINE_SYSTEM_PROMPT')
		expect(outerAgent.config.maxSteps).toBe(40)
		await outerAgent.execute('Task 2')
		expect(requests[1].systemPrompt).toBe('BASELINE_SYSTEM_PROMPT')

		// Run 3: Re-enabled with allowDirectDomActionsInPlanner = true
		setLoadedConfig({ enabled: true, plannerMaxSteps: 60, allowDirectDomActionsInPlanner: true })
		await planMode.prepareForTask(outerAgent, baseline)
		expect(outerAgent.tools.has('run_subtask')).toBe(true)
		expect(outerAgent.tools.has('click_element_by_index')).toBe(true)
		expect(outerAgent.config.maxSteps).toBe(60)
		await outerAgent.execute('Task 3')
	})

	it('forwards prefixed worker activity events and inherits user instructions without outer hooks', async () => {
		const onBeforeTaskSpy = vi.fn()
		const onDisposeSpy = vi.fn()
		const observedActivities: AgentActivity[] = []

		const { planMode, outerAgent, baseline, requests } = setupHarness({
			baseConfig: {
				instructions: { system: 'ALWAYS_USE_UPPERCASE_CODES' },
				onBeforeTask: onBeforeTaskSpy,
				onDispose: onDisposeSpy,
			},
			responses: [
				agentResponse({ action: { run_subtask: { goal: 'Do work' } } }),
				agentResponse({ action: { click_element_by_index: { index: 0 } } }),
				agentResponse({ action: { done: { text: 'Done work', success: true } } }),
				agentResponse({ action: { done: { text: 'Finished', success: true } } }),
			],
		})

		outerAgent.addEventListener('activity', (event) => {
			observedActivities.push((event as CustomEvent<AgentActivity>).detail)
		})

		await planMode.prepareForTask(outerAgent, baseline)
		await outerAgent.execute('Verify activity and instructions')

		// Worker inherited user system instruction.
		expect(requests[1].userPrompt).toContain('ALWAYS_USE_UPPERCASE_CODES')

		// Outer lifecycle hooks from baseConfig must NOT be invoked for Worker.
		expect(onBeforeTaskSpy).toHaveBeenCalledTimes(1)
		expect(onDisposeSpy).not.toHaveBeenCalled()

		const forwardedTools = observedActivities
			.filter((a): a is Extract<AgentActivity, { type: 'executing' }> => a.type === 'executing')
			.map((a) => a.tool)
		expect(forwardedTools).toContain('[Subtask #1 · 1/25] thinking')
		expect(forwardedTools).toContain('[Subtask #1 · 1/25] click_element_by_index')
		expect(forwardedTools).toContain('[Subtask #1 · 2/25] done')
	})

	it('respects configOverride=false, clamps max_steps to subtaskMaxSteps, and deduplicates plan items', async () => {
		const disabledHarness = setupHarness({
			config: { enabled: true, plannerMaxSteps: 90 },
			configOverride: false,
			responses: [agentResponse({ action: { done: { text: 'Direct', success: true } } })],
		})

		await disabledHarness.planMode.prepareForTask(
			disabledHarness.outerAgent,
			disabledHarness.baseline
		)
		expect(disabledHarness.outerAgent.tools.has('run_subtask')).toBe(false)
		expect(disabledHarness.outerAgent.config.maxSteps).toBe(40)
		await disabledHarness.outerAgent.execute('Disabled by override')

		const clampedHarness = setupHarness({
			config: { enabled: false, subtaskMaxSteps: 4 },
			configOverride: { enabled: true, subtaskMaxSteps: 5, plannerMaxSteps: 75 },
			responses: [
				agentResponse({
					action: {
						update_plan: {
							items: [
								{ id: ' b1 ', title: 'Initial title', status: 'pending' },
								{ id: 'b1', title: 'Updated title', status: 'in_progress', note: '  deduped  ' },
							],
						},
					},
				}),
				agentResponse({
					action: {
						run_subtask: {
							plan_item_id: 'b1',
							goal: 'Run clamped subtask',
							max_steps: 99,
						},
					},
				}),
				agentResponse({
					action: { done: { text: 'Done clamped', success: true } },
				}),
				agentResponse({
					action: { done: { text: 'Planner done', success: true } },
				}),
			],
		})

		await clampedHarness.planMode.prepareForTask(clampedHarness.outerAgent, clampedHarness.baseline)
		expect(clampedHarness.outerAgent.config.maxSteps).toBe(75)
		await clampedHarness.outerAgent.execute('Test override and clamping')

		expect(clampedHarness.planMode.getPlanSnapshot()).toEqual([
			{ id: 'b1', title: 'Updated title', status: 'completed', note: 'Done clamped' },
		])
		expect(clampedHarness.planMode.getSubtaskMetrics()[0]).toMatchObject({
			maxSteps: 5,
			stepsUsed: 1,
		})
	})

	it('emits planmodechange snapshots with live worker history and final subtask metrics', async () => {
		const snapshots: PlanModeSnapshot[] = []
		let snapshotDuringWorkerStep2: PlanModeSnapshot | null = null

		const { planMode, outerAgent, baseline } = setupHarness({
			responses: [
				agentResponse({
					action: {
						update_plan: {
							items: [{ id: 'p1', title: 'Step one', status: 'pending' }],
						},
					},
				}),
				agentResponse({
					action: {
						run_subtask: { plan_item_id: 'p1', goal: 'Execute step one' },
					},
				}),
				agentResponse(
					{ action: { click_element_by_index: { index: 0 } } },
					{ prompt_tokens: 310, completion_tokens: 20, total_tokens: 330 }
				),
				async () => {
					snapshotDuringWorkerStep2 = planMode.getSnapshot()
					return agentResponse(
						{ action: { done: { text: 'Subtask finished', success: true } } },
						{ prompt_tokens: 420, completion_tokens: 25, total_tokens: 445 }
					)
				},
				agentResponse({
					action: { done: { text: 'All complete', success: true } },
				}),
			],
		})

		outerAgent.addEventListener('planmodechange', (event) => {
			snapshots.push((event as CustomEvent<PlanModeSnapshot>).detail)
		})

		await planMode.prepareForTask(outerAgent, baseline)
		await outerAgent.execute('Track live subtask snapshots')

		expect(snapshotDuringWorkerStep2).not.toBeNull()
		expect(snapshotDuringWorkerStep2!.subtasks[0]).toMatchObject({
			subtaskNumber: 1,
			planItemId: 'p1',
			status: 'running',
			stepsUsed: 1,
		})
		expect(snapshotDuringWorkerStep2!.subtasks[0].history.some((e) => e.type === 'step')).toBe(true)

		const finalSnapshot = planMode.getSnapshot()
		expect(finalSnapshot.enabled).toBe(true)
		expect(finalSnapshot.items).toEqual([
			{ id: 'p1', title: 'Step one', status: 'completed', note: 'Subtask finished' },
		])
		expect(finalSnapshot.subtasks[0]).toMatchObject({
			subtaskNumber: 1,
			status: 'completed',
			stepsUsed: 2,
			maxPromptTokens: 420,
			totalTokens: 775,
		})
		expect(finalSnapshot.subtasks[0].history.filter((e) => e.type === 'step')).toHaveLength(2)
		expect(snapshots.length).toBeGreaterThanOrEqual(4)
	})

	it('parses /plan slash commands strictly at message start without false positives', () => {
		expect(parsePlanModeCommand('/plan Process 10 orders')).toEqual({
			triggered: true,
			task: 'Process 10 orders',
		})
		expect(parsePlanModeCommand('  /PLAN\nStep 1\nStep 2  ')).toEqual({
			triggered: true,
			task: 'Step 1\nStep 2',
		})
		expect(parsePlanModeCommand('/plan   ')).toEqual({
			triggered: true,
			task: '',
		})
		expect(parsePlanModeCommand('/planning trip')).toEqual({
			triggered: false,
			task: '/planning trip',
		})
		expect(parsePlanModeCommand('Open https://example.com/plan page')).toEqual({
			triggered: false,
			task: 'Open https://example.com/plan page',
		})
	})

	it('enables plan mode for one task via taskOverride and restores disabled baseline afterward', async () => {
		const { planMode, outerAgent, baseline } = setupHarness({
			config: { enabled: false, plannerMaxSteps: 85 },
			responses: [
				agentResponse({ action: { done: { text: 'One-shot plan task', success: true } } }),
				agentResponse({ action: { done: { text: 'Normal task', success: true } } }),
			],
		})

		// Task 1: temporarily enabled via taskOverride (e.g. /plan)
		await planMode.prepareForTask(outerAgent, baseline, { enabled: true })
		expect(outerAgent.tools.has('run_subtask')).toBe(true)
		expect(outerAgent.tools.has('click_element_by_index')).toBe(false)
		expect(outerAgent.config.maxSteps).toBe(85)
		await outerAgent.execute('One-shot plan task')

		// Task 2: without taskOverride, reverts cleanly to stored disabled config
		await planMode.prepareForTask(outerAgent, baseline)
		expect(outerAgent.tools.has('run_subtask')).toBe(false)
		expect(outerAgent.tools.has('click_element_by_index')).toBe(true)
		expect(outerAgent.config.maxSteps).toBe(40)
		await outerAgent.execute('Normal task')

		// configOverride=false retains top priority over taskOverride
		const hardDisabled = setupHarness({
			config: { enabled: false },
			configOverride: false,
		})
		await hardDisabled.planMode.prepareForTask(hardDisabled.outerAgent, hardDisabled.baseline, {
			enabled: true,
		})
		expect(hardDisabled.outerAgent.tools.has('run_subtask')).toBe(false)
		expect(hardDisabled.outerAgent.config.maxSteps).toBe(40)
	})
})
