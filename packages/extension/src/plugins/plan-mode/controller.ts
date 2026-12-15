import {
	type AgentActivity,
	type AgentConfig,
	type AgentStepEvent,
	type ExecutionResult,
	type HistoricalEvent,
	PageAgentCore,
	type PageAgentCoreConfig,
	type PageAgentTool,
	type SupportedLanguage,
	tool,
} from '@page-agent/core'
import * as z from 'zod/v4'

import type { RemotePageController } from '../../agent/RemotePageController'
import type { TabsController } from '../../agent/TabsController'
import { createTabTools } from '../../agent/tabTools'
import {
	type PlanItem,
	type PlanItemStatus,
	buildPlannerSystemPrompt,
	buildSubtaskTaskPrompt,
	buildWorkerSystemPrompt,
	formatCurrentPlan,
} from './prompts'
import {
	DEFAULT_PLAN_MODE_CONFIG,
	type PlanModeConfig,
	loadPlanModeConfig,
	normalizePlanModeConfig,
} from './storage'

const PREFIX = '[PlanMode]'

const DIRECT_DOM_TOOL_NAMES = [
	'click_element_by_index',
	'input_text',
	'select_dropdown_option',
] as const

const MAX_SUBTASK_OUTPUT_CHARS = 3000
const MAX_PLAN_NOTE_CHARS = 160
const MAX_FAILURE_MEMORY_CHARS = 300
const MAX_PLAN_ITEMS = 50

export interface SubtaskMetrics {
	subtaskNumber: number
	planItemId?: string
	goal: string
	success: boolean
	status: 'completed' | 'failed' | 'max_steps' | 'error'
	stepsUsed: number
	maxSteps: number
	maxPromptTokens: number
	totalTokens: number
	durationMs: number
}

export interface SubtaskRecord {
	subtaskNumber: number
	planItemId?: string
	goal: string
	status: 'running' | 'completed' | 'failed' | 'max_steps' | 'error' | 'aborted'
	stepsUsed: number
	maxSteps: number
	maxPromptTokens?: number
	totalTokens?: number
	durationMs?: number
	history: HistoricalEvent[]
}

export interface PlanModeSnapshot {
	enabled: boolean
	items: PlanItem[]
	subtasks: SubtaskRecord[]
}

export interface PlanModeBaseline {
	tools: Map<string, PageAgentTool>
	systemPrompt: string | undefined
	maxSteps: number
}

export interface PlanModeRuntimeOptions {
	tabsController: TabsController
	pageController: RemotePageController
	baseConfig: AgentConfig
	configOverride?: Partial<PlanModeConfig> | false
	language: SupportedLanguage
	loadConfig?: () => Promise<PlanModeConfig>
	createWorkerAgent?: (config: PageAgentCoreConfig) => PageAgentCore
}

export interface PlanModeInstance {
	prepareForTask: (
		agent: PageAgentCore,
		baseline: PlanModeBaseline,
		taskOverride?: Partial<PlanModeConfig>
	) => Promise<PlanModeConfig>
	wrapPageController: (raw: RemotePageController) => RemotePageController
	onAbort: () => void
	onDispose: () => void
	getPlanSnapshot: () => PlanItem[]
	getSubtaskMetrics: () => SubtaskMetrics[]
	getSnapshot: () => PlanModeSnapshot
}

export interface PlanModeCommandParseResult {
	triggered: boolean
	task: string
}

const PLAN_COMMAND_RE = /^\s*\/plan(?:\s+([\s\S]*))?$/i

export function parsePlanModeCommand(rawTask: string): PlanModeCommandParseResult {
	const match = PLAN_COMMAND_RE.exec(rawTask)
	if (!match) {
		return { triggered: false, task: rawTask }
	}
	return {
		triggered: true,
		task: (match[1] ?? '').trim(),
	}
}

const planItemStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'failed'])

const updatePlanInputSchema = z.object({
	items: z
		.array(
			z.object({
				id: z.string().min(1),
				title: z.string().min(1),
				status: planItemStatusSchema,
				note: z.string().optional(),
			})
		)
		.min(1)
		.max(MAX_PLAN_ITEMS),
})

const runSubtaskInputSchema = z.object({
	goal: z.string().min(1).describe('Focused objective for the isolated subtask worker'),
	context: z.string().optional().describe('Only the specific input data needed for this subtask'),
	plan_item_id: z
		.string()
		.optional()
		.describe('Optional plan item ID to auto-update (in_progress -> completed/failed)'),
	max_steps: z
		.number()
		.int()
		.min(1)
		.optional()
		.describe('Optional step cap for this subtask (clamped to configured subtaskMaxSteps)'),
})

function isAbortError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { name?: unknown }).name === 'AbortError'
	)
}

function truncateText(text: string, maxChars: number, suffix = '...'): string {
	if (text.length <= maxChars) return text
	if (maxChars <= suffix.length) return text.slice(0, maxChars)
	return `${text.slice(0, maxChars - suffix.length)}${suffix}`
}

function createSubtaskPageController(raw: RemotePageController): RemotePageController {
	return new Proxy(raw, {
		get(target, prop) {
			if (prop === 'showMask' || prop === 'hideMask') {
				return async () => {}
			}
			if (prop === 'dispose') {
				return () => {}
			}
			const value = Reflect.get(target, prop, target)
			return typeof value === 'function' ? value.bind(target) : value
		},
	})
}

function buildWorkerAgentConfig(
	baseConfig: AgentConfig,
	options: {
		language: SupportedLanguage
		maxSteps: number
		subtaskPageController: RemotePageController
		tabsController: TabsController
		onBeforeStep: NonNullable<AgentConfig['onBeforeStep']>
	}
): PageAgentCoreConfig {
	return {
		baseURL: baseConfig.baseURL,
		model: baseConfig.model,
		apiKey: baseConfig.apiKey,
		...(baseConfig.temperature !== undefined ? { temperature: baseConfig.temperature } : {}),
		maxRetries: baseConfig.maxRetries,
		transformRequestBody: baseConfig.transformRequestBody,
		disableNamedToolChoice: baseConfig.disableNamedToolChoice,
		customFetch: baseConfig.customFetch,
		language: options.language,
		stepDelay: baseConfig.stepDelay,
		transformPageContent: baseConfig.transformPageContent,
		experimentalLlmsTxt: baseConfig.experimentalLlmsTxt,
		instructions: baseConfig.instructions,
		maxSteps: options.maxSteps,
		experimentalScriptExecutionTool: false,
		pageController: options.subtaskPageController as any,
		customTools: createTabTools(options.tabsController) as unknown as Record<
			string,
			PageAgentTool | null
		>,
		customSystemPrompt: buildWorkerSystemPrompt(options.language),
		onBeforeStep: options.onBeforeStep,
	}
}

function extractFailureDiagnostics(history: ExecutionResult['history']): string {
	const stepEvents = history.filter((event): event is AgentStepEvent => event.type === 'step')
	if (stepEvents.length === 0) return ''

	let latestMemory = ''
	const recentSteps = stepEvents.slice(-2)
	for (let i = recentSteps.length - 1; i >= 0; i--) {
		const mem = recentSteps[i]?.reflection?.memory?.trim()
		if (mem) {
			latestMemory = mem
			break
		}
	}

	const lastStep = stepEvents[stepEvents.length - 1]
	const lastAction = lastStep?.action
		? `${lastStep.action.name}: ${truncateText(lastStep.action.output.replace(/\s+/g, ' ').trim(), 140)}`
		: ''

	const parts: string[] = []
	if (latestMemory) parts.push(`Worker memory: ${latestMemory}`)
	if (lastAction) parts.push(`Last action: ${lastAction}`)

	return truncateText(parts.join(' | '), MAX_FAILURE_MEMORY_CHARS)
}

export function createPlanMode(options: PlanModeRuntimeOptions): PlanModeInstance {
	const loadConfig = options.loadConfig ?? loadPlanModeConfig
	const createWorkerAgent =
		options.createWorkerAgent ?? ((cfg: PageAgentCoreConfig) => new PageAgentCore(cfg))

	let taskConfig: PlanModeConfig = { ...DEFAULT_PLAN_MODE_CONFIG }
	let planItems: PlanItem[] = []
	let subtaskCounter = 0
	let subtaskMetrics: SubtaskMetrics[] = []
	let subtaskRecords: SubtaskRecord[] = []
	let activeSubtaskCount = 0
	let activeWorker: PageAgentCore | null = null
	let activePlannerAgent: PageAgentCore | null = null

	function getSnapshot(): PlanModeSnapshot {
		return {
			enabled: taskConfig.enabled,
			items: planItems.map((item) => ({ ...item })),
			subtasks: subtaskRecords.map((record) => ({
				...record,
				history: [...record.history],
			})),
		}
	}

	function emitSnapshot(): void {
		if (!activePlannerAgent) return
		activePlannerAgent.dispatchEvent(
			new CustomEvent<PlanModeSnapshot>('planmodechange', {
				detail: getSnapshot(),
			})
		)
	}

	async function resolveTaskConfig(
		taskOverride?: Partial<PlanModeConfig>
	): Promise<PlanModeConfig> {
		if (options.configOverride === false) {
			return { ...DEFAULT_PLAN_MODE_CONFIG, enabled: false }
		}
		const loaded = await loadConfig()
		const merged: Partial<PlanModeConfig> = {
			...loaded,
			...(options.configOverride && typeof options.configOverride === 'object'
				? options.configOverride
				: {}),
			...(taskOverride ?? {}),
		}
		return normalizePlanModeConfig(merged)
	}

	function setPlanItemStatus(id: string | undefined, status: PlanItemStatus, note?: string): void {
		if (!id) return
		const target = planItems.find((item) => item.id === id)
		if (!target) return
		target.status = status
		if (note !== undefined) {
			const trimmed = note.replace(/\s+/g, ' ').trim()
			target.note = trimmed ? truncateText(trimmed, MAX_PLAN_NOTE_CHARS) : undefined
		}
	}

	async function formatActiveTabSummary(): Promise<string> {
		const tabId = options.tabsController.currentTabId
		if (tabId == null) return 'none'
		try {
			const info = await options.tabsController.getTabInfo(tabId)
			const title = info?.title?.trim() || 'Untitled'
			const url = info?.url?.trim() || 'unknown'
			return `[Tab #${tabId}] ${title} (${url})`
		} catch {
			return `[Tab #${tabId}]`
		}
	}

	const updatePlanTool = tool({
		description:
			'Create or replace the execution plan checklist. Latest plan status is displayed automatically in <browser_state>.',
		inputSchema: updatePlanInputSchema,
		execute: async function (input) {
			const deduped: PlanItem[] = []
			const byId = new Map<string, PlanItem>()

			for (const rawItem of input.items) {
				const id = rawItem.id.trim()
				const title = rawItem.title.trim()
				if (!id || !title) continue

				const rawNote = rawItem.note?.replace(/\s+/g, ' ').trim()
				const note = rawNote ? truncateText(rawNote, MAX_PLAN_NOTE_CHARS) : undefined

				const existing = byId.get(id)
				if (existing) {
					existing.title = title
					existing.status = rawItem.status
					existing.note = note
				} else {
					const normalized: PlanItem = {
						id,
						title,
						status: rawItem.status,
						...(note ? { note } : {}),
					}
					byId.set(id, normalized)
					deduped.push(normalized)
				}
			}

			if (deduped.length === 0) {
				return '❌ Plan update failed: at least one item with non-empty id and title is required.'
			}

			planItems = deduped
			emitSnapshot()

			let completed = 0
			let inProgress = 0
			let pending = 0
			let failed = 0
			let activeItem: PlanItem | undefined
			let nextPending: PlanItem | undefined

			for (const item of planItems) {
				switch (item.status) {
					case 'completed':
						completed += 1
						break
					case 'in_progress':
						inProgress += 1
						if (!activeItem) activeItem = item
						break
					case 'pending':
						pending += 1
						if (!nextPending) nextPending = item
						break
					case 'failed':
						failed += 1
						break
				}
			}

			let focusSuffix = ''
			if (activeItem) {
				focusSuffix = ` Current: (${activeItem.id}) ${activeItem.title}`
			} else if (nextPending) {
				focusSuffix = ` Next: (${nextPending.id}) ${nextPending.title}`
			} else if (failed === 0) {
				focusSuffix = ' All items finished.'
			}

			return `✅ Plan updated (${completed}/${planItems.length} completed, ${inProgress} in_progress, ${pending} pending, ${failed} failed).${focusSuffix}`
		},
	})

	const runSubtaskTool = tool({
		description:
			'Execute one focused subtask in an isolated browser worker context and return a concise summary.',
		inputSchema: runSubtaskInputSchema,
		execute: async function (input, { signal }) {
			signal.throwIfAborted()

			const subtaskNum = ++subtaskCounter
			const effectiveMaxSteps = Math.min(
				Math.max(1, input.max_steps ?? taskConfig.subtaskMaxSteps),
				taskConfig.subtaskMaxSteps
			)
			const planItemId = input.plan_item_id?.trim() || undefined
			if (planItemId) {
				setPlanItemStatus(planItemId, 'in_progress')
			}

			let workerStep = 0
			const subtaskPageController = createSubtaskPageController(options.pageController)
			const workerConfig = buildWorkerAgentConfig(options.baseConfig, {
				language: options.language,
				maxSteps: effectiveMaxSteps,
				subtaskPageController,
				tabsController: options.tabsController,
				onBeforeStep: async (_agent, step) => {
					workerStep = step + 1
					signal.throwIfAborted()
					await options.tabsController.syncTabs()
					signal.throwIfAborted()
					const currentTabId = options.tabsController.currentTabId
					if (!currentTabId) return
					await options.tabsController.waitUntilTabLoaded(currentTabId, { signal })
				},
			})

			const subAgent = createWorkerAgent(workerConfig)
			const startTime = Date.now()

			const forwardActivity = (event: Event) => {
				const planner = activePlannerAgent
				if (!planner) return
				const detail = (event as CustomEvent<AgentActivity>).detail
				if (!detail) return

				const stepLabel = `${workerStep || 1}/${effectiveMaxSteps}`
				const prefix = `[Subtask #${subtaskNum} · ${stepLabel}]`

				if (detail.type === 'thinking') {
					planner.dispatchEvent(
						new CustomEvent<AgentActivity>('activity', {
							detail: { type: 'executing', tool: `${prefix} thinking`, input: undefined },
						})
					)
				} else if (detail.type === 'executing') {
					planner.dispatchEvent(
						new CustomEvent<AgentActivity>('activity', {
							detail: {
								type: 'executing',
								tool: `${prefix} ${detail.tool}`,
								input: detail.input,
							},
						})
					)
				} else if (detail.type === 'retrying') {
					planner.dispatchEvent(
						new CustomEvent<AgentActivity>('activity', {
							detail: {
								type: 'retrying',
								attempt: detail.attempt,
								maxAttempts: detail.maxAttempts,
							},
						})
					)
				}
			}

			const record: SubtaskRecord = {
				subtaskNumber: subtaskNum,
				planItemId,
				goal: input.goal,
				status: 'running',
				stepsUsed: 0,
				maxSteps: effectiveMaxSteps,
				history: [],
			}
			subtaskRecords.push(record)
			emitSnapshot()

			const onWorkerHistoryChange = () => {
				record.history = [...subAgent.history]
				record.stepsUsed = subAgent.history.filter((event) => event.type === 'step').length
				emitSnapshot()
			}

			const onAbortSignal = () => {
				void subAgent.stop()
			}

			let subResult: ExecutionResult | null = null
			let caughtError: unknown = null

			activeSubtaskCount += 1
			activeWorker = subAgent
			subAgent.addEventListener('activity', forwardActivity)
			subAgent.addEventListener('historychange', onWorkerHistoryChange)
			signal.addEventListener('abort', onAbortSignal, { once: true })

			try {
				if (signal.aborted) {
					void subAgent.stop()
					signal.throwIfAborted()
				}
				subResult = await subAgent.execute(
					buildSubtaskTaskPrompt({ goal: input.goal, context: input.context })
				)
			} catch (error) {
				if (signal.aborted || isAbortError(error)) {
					throw error
				}
				caughtError = error
			} finally {
				signal.removeEventListener('abort', onAbortSignal)
				subAgent.removeEventListener('activity', forwardActivity)
				subAgent.removeEventListener('historychange', onWorkerHistoryChange)
				if (activeWorker === subAgent) {
					activeWorker = null
				}
				activeSubtaskCount = Math.max(0, activeSubtaskCount - 1)
				if (signal.aborted && record.status === 'running') {
					record.status = 'aborted'
					record.durationMs = Date.now() - startTime
					record.history = [...subAgent.history]
					record.stepsUsed = subAgent.history.filter((event) => event.type === 'step').length
					emitSnapshot()
				}
				subAgent.dispose()
			}

			// PageAgentCore.execute() catches AbortError and resolves with a failed result.
			// Re-check the outer signal before updating plan state or returning to the planner.
			signal.throwIfAborted()

			const durationMs = Date.now() - startTime
			const history = subResult?.history ?? subAgent.history
			const stepEvents = history.filter((event): event is AgentStepEvent => event.type === 'step')
			const stepsUsed = stepEvents.length
			const maxPromptTokens = stepEvents.reduce(
				(max, event) => Math.max(max, event.usage?.promptTokens ?? 0),
				0
			)
			const totalTokens = stepEvents.reduce(
				(sum, event) => sum + (event.usage?.totalTokens ?? 0),
				0
			)
			const completedViaDone = stepEvents.some((event) => event.action?.name === 'done')

			const success = caughtError == null && Boolean(subResult?.success)
			const errorMessage =
				caughtError instanceof Error
					? caughtError.message
					: typeof caughtError === 'string'
						? caughtError
						: caughtError != null
							? JSON.stringify(caughtError)
							: subResult?.data || 'Subtask failed without details'

			const metricStatus: SubtaskMetrics['status'] =
				caughtError != null
					? 'error'
					: !completedViaDone && errorMessage === 'Step count exceeded maximum limit'
						? 'max_steps'
						: success
							? 'completed'
							: 'failed'

			const metric: SubtaskMetrics = {
				subtaskNumber: subtaskNum,
				planItemId,
				goal: input.goal,
				success,
				status: metricStatus,
				stepsUsed,
				maxSteps: effectiveMaxSteps,
				maxPromptTokens,
				totalTokens,
				durationMs,
			}
			subtaskMetrics.push(metric)

			console.info(PREFIX, `Subtask #${subtaskNum} ${metricStatus}`, {
				planItemId,
				stepsUsed,
				maxSteps: effectiveMaxSteps,
				maxPromptTokens,
				totalTokens,
				durationMs,
			})

			const summaryText = truncateText(
				errorMessage.trim(),
				MAX_SUBTASK_OUTPUT_CHARS,
				'\n... (truncated)'
			)
			const diagnostics = !completedViaDone ? extractFailureDiagnostics(history) : ''

			if (planItemId) {
				const noteSource = success ? summaryText : diagnostics || summaryText
				setPlanItemStatus(planItemId, success ? 'completed' : 'failed', noteSource)
			}

			record.status = metricStatus
			record.stepsUsed = stepsUsed
			record.maxPromptTokens = maxPromptTokens
			record.totalTokens = totalTokens
			record.durationMs = durationMs
			record.history = [...history]
			emitSnapshot()

			const activeTab = await formatActiveTabSummary()
			const lines = [
				success ? `✅ Subtask #${subtaskNum} succeeded` : `❌ Subtask #${subtaskNum} failed`,
				`Result: ${summaryText}`,
			]
			if (diagnostics) {
				lines.push(`Last progress: ${diagnostics}`)
			}
			lines.push(`State: Steps ${stepsUsed}/${effectiveMaxSteps} | Active tab: ${activeTab}`)

			return lines.join('\n')
		},
	})

	async function prepareForTask(
		agent: PageAgentCore,
		baseline: PlanModeBaseline,
		taskOverride?: Partial<PlanModeConfig>
	): Promise<PlanModeConfig> {
		const resolved = await resolveTaskConfig(taskOverride)
		if (agent.disposed) {
			return resolved
		}
		taskConfig = resolved
		planItems = []
		subtaskCounter = 0
		subtaskMetrics = []
		subtaskRecords = []
		activeSubtaskCount = 0
		activeWorker = null
		activePlannerAgent = agent

		// Always restore baseline tools before applying mode-specific overrides.
		agent.tools.clear()
		for (const [name, toolDef] of baseline.tools.entries()) {
			agent.tools.set(name, toolDef)
		}

		if (!resolved.enabled) {
			agent.config.customSystemPrompt = baseline.systemPrompt
			agent.config.maxSteps = baseline.maxSteps
			emitSnapshot()
			return resolved
		}

		if (!resolved.allowDirectDomActionsInPlanner) {
			for (const name of DIRECT_DOM_TOOL_NAMES) {
				agent.tools.delete(name)
			}
		}

		agent.tools.set('update_plan', updatePlanTool)
		agent.tools.set('run_subtask', runSubtaskTool)
		agent.config.customSystemPrompt = buildPlannerSystemPrompt(
			options.language,
			resolved.allowDirectDomActionsInPlanner
		)
		agent.config.maxSteps = resolved.plannerMaxSteps
		emitSnapshot()

		return resolved
	}

	function wrapPageController(raw: RemotePageController): RemotePageController {
		return new Proxy(raw, {
			get(target, prop) {
				if (activeSubtaskCount > 0) {
					if (prop === 'showMask' || prop === 'hideMask') {
						return async () => {}
					}
					if (prop === 'dispose') {
						return () => {}
					}
				}

				if (prop === 'getBrowserState') {
					return async (...args: unknown[]) => {
						const getState = Reflect.get(target, 'getBrowserState', target) as (
							...a: unknown[]
						) => Promise<any>
						const state = await Reflect.apply(getState, target, args)
						if (!taskConfig.enabled || activeSubtaskCount > 0 || planItems.length === 0 || !state) {
							return state
						}
						const planBlock = formatCurrentPlan(planItems)
						if (!planBlock) return state
						return {
							...state,
							header: state.header ? `${state.header}\n\n${planBlock}` : planBlock,
						}
					}
				}

				const value = Reflect.get(target, prop, target)
				return typeof value === 'function' ? value.bind(target) : value
			},
		})
	}

	function onAbort(): void {
		if (activeWorker) {
			void activeWorker.stop()
		}
	}

	function onDispose(): void {
		onAbort()
		activePlannerAgent = null
	}

	return {
		prepareForTask,
		wrapPageController,
		onAbort,
		onDispose,
		getPlanSnapshot: () => planItems.map((item) => ({ ...item })),
		getSubtaskMetrics: () => subtaskMetrics.map((metric) => ({ ...metric })),
		getSnapshot,
	}
}
