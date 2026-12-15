import { type AgentConfig, type ExecutionResult, PageAgentCore } from '@page-agent/core'

import {
	type PlanModeBaseline,
	type PlanModeConfig,
	type PlanModeInstance,
	type PlanModeSnapshot,
	createPlanMode,
	parsePlanModeCommand,
} from '@/plugins/plan-mode'
import { type TabGuardInstance, createTabGuard } from '@/plugins/tab-guard/controller'

import { RemotePageController } from './RemotePageController'
import { TabsController } from './TabsController'
import SYSTEM_PROMPT from './system_prompt.md?raw'
import { createTabTools } from './tabTools'

/** Detect user language from browser settings */
function detectLanguage(): 'en-US' | 'zh-CN' {
	const lang = navigator.language || navigator.languages?.[0] || 'en-US'
	return lang.startsWith('zh') ? 'zh-CN' : 'en-US'
}

export interface MultiPageAgentConfig extends AgentConfig {
	includeInitialTab?: boolean
	experimentalIncludeAllTabs?: boolean
	planMode?: Partial<PlanModeConfig> | false
}

/**
 * MultiPageAgent
 * - use with extension
 * - can be used from a side panel or a content script
 */
export class MultiPageAgent extends PageAgentCore {
	#tabGuard: TabGuardInstance
	#planMode: PlanModeInstance
	#baseline: PlanModeBaseline
	#configOverride: Partial<PlanModeConfig> | false | undefined
	#preparingTask = false

	constructor(config: MultiPageAgentConfig) {
		// multi page controller
		const tabGuard = createTabGuard()
		const tabsController = tabGuard.wrapTabsController(new TabsController())
		const guardedPageController = tabGuard.wrapPageController(
			new RemotePageController(tabsController),
			tabsController
		)
		const customTools = createTabTools(tabsController)

		// system prompt - auto-detect language if not specified
		const language = config.language ?? detectLanguage()
		const targetLanguage = language === 'zh-CN' ? '中文' : 'English'
		const systemPrompt = SYSTEM_PROMPT.replace(
			/Default working language: \*\*.*?\*\*/,
			`Default working language: **${targetLanguage}**`
		)

		const planMode = createPlanMode({
			tabsController,
			pageController: guardedPageController,
			baseConfig: config,
			configOverride: config.planMode,
			language,
		})
		const pageController = planMode.wrapPageController(guardedPageController)

		const includeInitialTab = config.includeInitialTab ?? true
		const experimentalIncludeAllTabs = config.experimentalIncludeAllTabs ?? false

		/**
		 * Project agent status into chrome.storage. The content script polls
		 * `isAgentRunning` + `agentHeartbeat` (eventually consistent by design).
		 *
		 * When the agent is in side-panel and user closed the side-panel.
		 * There is no chance for isAgentRunning to be set false.
		 * (unload event doesn't work well in side panel.)
		 * (I'm trying not to use long-lived connection because the lifecycle of a sw is hard to predict.)
		 * This heartbeat mechanism acts as a backup.
		 */
		let heartBeatInterval: number | null = null

		super({
			...config,
			// Disabled: AbortSignal cannot cross contexts
			experimentalScriptExecutionTool: false,
			pageController: pageController as any,
			customTools: customTools,
			customSystemPrompt: systemPrompt,

			onBeforeTask: async (agent) => {
				await tabsController.init(agent.task, { includeInitialTab, experimentalIncludeAllTabs })
			},

			onBeforeStep: async (agent) => {
				// pull latest tab state so that tabs changes can be observed
				await tabsController.syncTabs()
				if (!tabsController.currentTabId) return
				// make sure the current tab is loaded before the step starts
				await tabsController.waitUntilTabLoaded(tabsController.currentTabId)
			},

			onDispose: () => {
				if (heartBeatInterval) {
					clearInterval(heartBeatInterval)
					heartBeatInterval = null
				}
				chrome.storage.local.set({ isAgentRunning: false }).catch(console.error)

				planMode.onDispose()
				tabsController.dispose()
				tabGuard.onDispose()
			},
		})

		this.#tabGuard = tabGuard
		this.#planMode = planMode
		this.#configOverride = config.planMode
		this.#baseline = {
			tools: new Map(this.tools),
			systemPrompt: this.config.customSystemPrompt,
			maxSteps: this.config.maxSteps,
		}

		this.addEventListener('statuschange', () => {
			const running = this.status === 'running'

			if (running && !heartBeatInterval) {
				heartBeatInterval = window.setInterval(() => {
					void chrome.storage.local.set({ agentHeartbeat: Date.now() })
				}, 1_000)
			} else if (!running && heartBeatInterval) {
				clearInterval(heartBeatInterval)
				heartBeatInterval = null
			}

			if (!running) {
				void tabGuard.onTaskEnd()
			}

			chrome.storage.local.set({ isAgentRunning: running }).catch(console.error)
		})
	}

	get planModeSnapshot(): PlanModeSnapshot {
		return this.#planMode.getSnapshot()
	}

	override async execute(task: string): Promise<ExecutionResult> {
		if (this.disposed || this.status === 'running' || !task) {
			return super.execute(task)
		}
		if (this.#preparingTask) {
			throw new Error('A task is already running.')
		}

		let effectiveTask = task
		let taskOverride: Partial<PlanModeConfig> | undefined

		if (this.#configOverride !== false) {
			const parsed = parsePlanModeCommand(task)
			if (parsed.triggered) {
				effectiveTask = parsed.task
				taskOverride = { enabled: true }
			}
		}

		if (!effectiveTask) {
			return super.execute('')
		}

		this.#preparingTask = true
		try {
			await this.#planMode.prepareForTask(this, this.#baseline, taskOverride)
		} finally {
			this.#preparingTask = false
		}
		return super.execute(effectiveTask)
	}

	override async stop(): Promise<void> {
		if (this.status === 'running') {
			this.#planMode.onAbort()
			this.#tabGuard.onAbort()
		}
		return super.stop()
	}
}
