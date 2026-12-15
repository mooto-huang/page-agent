export interface PlanModeConfig {
	enabled: boolean
	plannerMaxSteps: number
	subtaskMaxSteps: number
	allowDirectDomActionsInPlanner: boolean
}

export const PLAN_MODE_STORAGE_KEY = 'planModeConfig'

export const PLAN_MODE_LIMITS = {
	plannerMaxSteps: { min: 5, max: 500 },
	subtaskMaxSteps: { min: 3, max: 100 },
} as const

export const DEFAULT_PLAN_MODE_CONFIG: PlanModeConfig = {
	enabled: false,
	plannerMaxSteps: 100,
	subtaskMaxSteps: 25,
	allowDirectDomActionsInPlanner: false,
}

function isStorageAvailable(): boolean {
	if (typeof chrome === 'undefined') return false
	if (chrome.runtime !== undefined && !chrome.runtime.id) return false
	return Boolean(chrome.storage?.local)
}

function normalizeBoundedInt(
	raw: unknown,
	fallback: number,
	limits: { min: number; max: number }
): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw)) {
		return fallback
	}
	return Math.min(limits.max, Math.max(limits.min, Math.round(raw)))
}

export function normalizePlanModeConfig(raw: unknown): PlanModeConfig {
	const obj =
		raw && typeof raw === 'object'
			? (raw as Record<string, unknown>)
			: ({} as Record<string, unknown>)

	const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_PLAN_MODE_CONFIG.enabled

	const plannerMaxSteps = normalizeBoundedInt(
		obj.plannerMaxSteps,
		DEFAULT_PLAN_MODE_CONFIG.plannerMaxSteps,
		PLAN_MODE_LIMITS.plannerMaxSteps
	)

	const subtaskMaxSteps = normalizeBoundedInt(
		obj.subtaskMaxSteps,
		DEFAULT_PLAN_MODE_CONFIG.subtaskMaxSteps,
		PLAN_MODE_LIMITS.subtaskMaxSteps
	)

	const allowDirectDomActionsInPlanner =
		typeof obj.allowDirectDomActionsInPlanner === 'boolean'
			? obj.allowDirectDomActionsInPlanner
			: DEFAULT_PLAN_MODE_CONFIG.allowDirectDomActionsInPlanner

	return {
		enabled,
		plannerMaxSteps,
		subtaskMaxSteps,
		allowDirectDomActionsInPlanner,
	}
}

export async function loadPlanModeConfig(): Promise<PlanModeConfig> {
	try {
		if (!isStorageAvailable()) {
			return { ...DEFAULT_PLAN_MODE_CONFIG }
		}
		const result = await chrome.storage.local.get(PLAN_MODE_STORAGE_KEY)
		return normalizePlanModeConfig(result[PLAN_MODE_STORAGE_KEY])
	} catch {
		return { ...DEFAULT_PLAN_MODE_CONFIG }
	}
}

let saveQueue: Promise<unknown> = Promise.resolve()

export function savePlanModeConfig(patch: Partial<PlanModeConfig>): Promise<PlanModeConfig> {
	const run = async (): Promise<PlanModeConfig> => {
		const current = await loadPlanModeConfig()
		const next = normalizePlanModeConfig({ ...current, ...patch })
		if (isStorageAvailable()) {
			await chrome.storage.local.set({ [PLAN_MODE_STORAGE_KEY]: next })
		}
		return next
	}

	const result = saveQueue.then(run, run)
	saveQueue = result.catch(() => {})
	return result
}

export function subscribePlanModeConfig(listener: (config: PlanModeConfig) => void): () => void {
	if (
		typeof chrome === 'undefined' ||
		(chrome.runtime !== undefined && !chrome.runtime.id) ||
		!chrome.storage?.onChanged
	) {
		return () => {}
	}

	const onChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
		if (areaName !== 'local' || !(PLAN_MODE_STORAGE_KEY in changes)) return
		listener(normalizePlanModeConfig(changes[PLAN_MODE_STORAGE_KEY].newValue))
	}

	chrome.storage.onChanged.addListener(onChanged)
	return () => {
		try {
			chrome.storage.onChanged.removeListener(onChanged)
		} catch {
			// Extension context may have been invalidated.
		}
	}
}
