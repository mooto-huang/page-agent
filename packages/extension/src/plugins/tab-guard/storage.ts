export type TabExecutionMode = 'background' | 'foreground' | 'window'

export interface TabGuardConfig {
	enabled: boolean
	tabExecutionMode: TabExecutionMode
	autoWakeStalledTab: boolean
	cdpKeepAlive: boolean
}

export const TAB_GUARD_STORAGE_KEY = 'tabGuardConfig'
export const CDP_KEEPALIVE_PORT_NAME = 'tab-guard-cdp'

export const DEFAULT_TAB_GUARD_CONFIG: TabGuardConfig = {
	enabled: true,
	tabExecutionMode: 'background',
	autoWakeStalledTab: true,
	cdpKeepAlive: false,
}

export type TabGuardFocusWindow = boolean | 'if-minimized'

export type TabGuardAction =
	| 'open_new_window'
	| 'check_window'
	| 'activate_tab'
	| 'set_auto_discardable'
	| 'get_tab_state'
	| 'close_tab'
	| 'cdp_attach'
	| 'cdp_detach'
	| 'cdp_detach_all'

export interface TabStateInfo {
	exists: boolean
	active: boolean
	frozen: boolean
	discarded: boolean
	status?: string
	windowId?: number
	windowFocused?: boolean
	cdpAttached?: boolean
}

const VALID_EXECUTION_MODES = new Set<TabExecutionMode>(['background', 'foreground', 'window'])

function isStorageAvailable(): boolean {
	if (typeof chrome === 'undefined') return false
	if (chrome.runtime !== undefined && !chrome.runtime.id) return false
	return Boolean(chrome.storage?.local)
}

export function isCdpDebuggerSupported(): boolean {
	if (typeof chrome === 'undefined') return false
	if (chrome.runtime !== undefined && !chrome.runtime.id) return false
	return Boolean((chrome as unknown as Record<string, unknown>).debugger)
}

export function normalizeTabGuardConfig(raw: unknown): TabGuardConfig {
	const obj =
		raw && typeof raw === 'object'
			? (raw as Record<string, unknown>)
			: ({} as Record<string, unknown>)

	const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_TAB_GUARD_CONFIG.enabled

	const tabExecutionMode =
		typeof obj.tabExecutionMode === 'string' &&
		VALID_EXECUTION_MODES.has(obj.tabExecutionMode as TabExecutionMode)
			? (obj.tabExecutionMode as TabExecutionMode)
			: DEFAULT_TAB_GUARD_CONFIG.tabExecutionMode

	const autoWakeStalledTab =
		typeof obj.autoWakeStalledTab === 'boolean'
			? obj.autoWakeStalledTab
			: DEFAULT_TAB_GUARD_CONFIG.autoWakeStalledTab

	const cdpKeepAlive =
		typeof obj.cdpKeepAlive === 'boolean' ? obj.cdpKeepAlive : DEFAULT_TAB_GUARD_CONFIG.cdpKeepAlive

	return {
		enabled,
		tabExecutionMode,
		autoWakeStalledTab,
		cdpKeepAlive,
	}
}

export async function loadTabGuardConfig(): Promise<TabGuardConfig> {
	try {
		if (!isStorageAvailable()) {
			return { ...DEFAULT_TAB_GUARD_CONFIG }
		}
		const result = await chrome.storage.local.get(TAB_GUARD_STORAGE_KEY)
		return normalizeTabGuardConfig(result[TAB_GUARD_STORAGE_KEY])
	} catch {
		return { ...DEFAULT_TAB_GUARD_CONFIG }
	}
}

let saveQueue: Promise<unknown> = Promise.resolve()

export function saveTabGuardConfig(patch: Partial<TabGuardConfig>): Promise<TabGuardConfig> {
	const run = async (): Promise<TabGuardConfig> => {
		const current = await loadTabGuardConfig()
		const next = normalizeTabGuardConfig({ ...current, ...patch })
		if (isStorageAvailable()) {
			await chrome.storage.local.set({ [TAB_GUARD_STORAGE_KEY]: next })
		}
		return next
	}

	const result = saveQueue.then(run, run)
	saveQueue = result.catch(() => {})
	return result
}

export function subscribeTabGuardConfig(listener: (config: TabGuardConfig) => void): () => void {
	if (
		typeof chrome === 'undefined' ||
		(chrome.runtime !== undefined && !chrome.runtime.id) ||
		!chrome.storage?.onChanged
	) {
		return () => {}
	}

	const onChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
		if (areaName !== 'local' || !(TAB_GUARD_STORAGE_KEY in changes)) return
		listener(normalizeTabGuardConfig(changes[TAB_GUARD_STORAGE_KEY].newValue))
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
