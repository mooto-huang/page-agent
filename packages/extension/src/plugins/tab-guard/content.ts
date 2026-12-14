import {
	DEFAULT_TAB_GUARD_CONFIG,
	TAB_GUARD_STORAGE_KEY,
	type TabGuardConfig,
	loadTabGuardConfig,
	normalizeTabGuardConfig,
} from './storage'

interface MaskTargetController {
	initMask: () => void
	showMask: () => Promise<void>
	hideMask: () => Promise<void>
	cleanUpHighlights: () => Promise<void>
}

export interface TabGuardMaskSyncOptions {
	getPC: () => MaskTargetController
	getExistingPC: () => MaskTargetController | null
	disposePC: () => void
	myTabIdPromise: Promise<number | null>
}

let currentConfig: TabGuardConfig = { ...DEFAULT_TAB_GUARD_CONFIG }

let activeHiddenScopes = 0
let origSetTimeout: typeof setTimeout | null = null
let origClearTimeout: typeof clearTimeout | null = null
let origScrollBy: ((...args: any[]) => any) | null = null
let nextSyntheticTimerId = -1
const pendingSyntheticTimers = new Map<number, { cancelled: boolean }>()

function isExtensionContextValid(): boolean {
	if (typeof chrome === 'undefined') return false
	if (chrome.runtime !== undefined && !chrome.runtime.id) return false
	return Boolean(chrome.storage?.local)
}

export function getTabGuardContentConfig(): TabGuardConfig {
	return currentConfig
}

export function setTabGuardContentConfigForTest(config: Partial<TabGuardConfig>): void {
	currentConfig = normalizeTabGuardConfig({ ...currentConfig, ...config })
}

export function initTabGuardMaskSync(options: TabGuardMaskSyncOptions): () => void {
	const { getPC, getExistingPC, disposePC, myTabIdPromise } = options

	let disposed = false
	let syncSeq = 0
	let expiryTimer: ReturnType<typeof setTimeout> | null = null
	let configUpdatedByEvent = false

	const clearExpiryTimer = () => {
		if (expiryTimer !== null) {
			clearTimeout(expiryTimer)
			expiryTimer = null
		}
	}

	const cleanup = (disposeController = false) => {
		if (disposed) return
		disposed = true
		clearExpiryTimer()
		if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
			try {
				chrome.storage.onChanged.removeListener(onStorageChanged)
			} catch {
				// Extension context may have been invalidated.
			}
		}
		if (typeof document !== 'undefined') {
			document.removeEventListener('visibilitychange', onVisibilityChange)
		}
		if (disposeController) {
			disposePC()
		}
	}

	const syncMask = async () => {
		if (disposed) return
		if (!isExtensionContextValid()) {
			cleanup(true)
			return
		}
		const seq = ++syncSeq

		try {
			const [storage, myTabId] = await Promise.all([
				chrome.storage.local.get(['agentHeartbeat', 'isAgentRunning', 'currentTabId']),
				myTabIdPromise,
			])

			if (disposed || seq !== syncSeq) return

			const agentHeartbeat = storage.agentHeartbeat
			const isAgentRunning = Boolean(storage.isAgentRunning)
			const currentTabId = storage.currentTabId
			const now = Date.now()
			const agentInTouch = typeof agentHeartbeat === 'number' && now - agentHeartbeat < 2_000
			const isTargetTab = myTabId != null && currentTabId === myTabId
			const suppressForHidden =
				currentConfig.enabled && typeof document !== 'undefined' && document.hidden

			const shouldShowMask = isAgentRunning && agentInTouch && isTargetTab && !suppressForHidden

			if (shouldShowMask) {
				const pc = getPC()
				pc.initMask()
				await pc.showMask()
				if (disposed || seq !== syncSeq) return

				clearExpiryTimer()
				if (!disposed) {
					expiryTimer = setTimeout(() => {
						expiryTimer = null
						void syncMask()
					}, 2_500)
				}
			} else {
				clearExpiryTimer()
				const existing = getExistingPC()
				if (existing) {
					void existing.hideMask()
					if (!isAgentRunning || !agentInTouch || !isTargetTab) {
						void existing.cleanUpHighlights()
					}
				}
			}

			if (!isAgentRunning && agentInTouch) {
				disposePC()
			}
		} catch {
			if (!isExtensionContextValid()) {
				cleanup(true)
			} else {
				clearExpiryTimer()
			}
		}
	}

	const onStorageChanged = (
		changes: Record<string, chrome.storage.StorageChange>,
		areaName: string
	) => {
		if (!isExtensionContextValid()) {
			cleanup(true)
			return
		}
		if (areaName !== 'local') return
		if (!(
			'agentHeartbeat' in changes ||
			'isAgentRunning' in changes ||
			'currentTabId' in changes ||
			TAB_GUARD_STORAGE_KEY in changes
		)) {
			return
		}
		if (TAB_GUARD_STORAGE_KEY in changes) {
			configUpdatedByEvent = true
			currentConfig = normalizeTabGuardConfig(changes[TAB_GUARD_STORAGE_KEY].newValue)
		}
		void syncMask()
	}

	const onVisibilityChange = () => {
		if (!isExtensionContextValid()) {
			cleanup(true)
			return
		}
		void syncMask()
	}

	if (isExtensionContextValid() && chrome.storage?.onChanged) {
		chrome.storage.onChanged.addListener(onStorageChanged)
	}
	if (typeof document !== 'undefined') {
		document.addEventListener('visibilitychange', onVisibilityChange)
	}

	void loadTabGuardConfig().then((loaded) => {
		if (disposed) return
		if (!configUpdatedByEvent) {
			currentConfig = loaded
		}
		void syncMask()
	})

	return () => cleanup(false)
}

function enterHiddenActionScope(): void {
	if (activeHiddenScopes > 0) {
		activeHiddenScopes += 1
		return
	}

	activeHiddenScopes = 1
	origSetTimeout = globalThis.setTimeout
	origClearTimeout = globalThis.clearTimeout
	const rawScrollBy =
		typeof Element !== 'undefined' ? Reflect.get(Element.prototype, 'scrollBy') : undefined
	origScrollBy = typeof rawScrollBy === 'function' ? (rawScrollBy as (...args: any[]) => any) : null

	const capturedSetTimeout = origSetTimeout
	const capturedClearTimeout = origClearTimeout
	const capturedScrollBy = origScrollBy

	globalThis.setTimeout = ((
		handler: TimerHandler,
		delay?: number,
		...args: any[]
	): ReturnType<typeof setTimeout> => {
		const ms = delay ?? 0
		if (
			typeof document !== 'undefined' &&
			document.hidden &&
			typeof handler === 'function' &&
			ms <= 500 &&
			typeof MessageChannel !== 'undefined'
		) {
			const id = nextSyntheticTimerId--
			const entry = { cancelled: false }
			pendingSyntheticTimers.set(id, entry)
			const channel = new MessageChannel()
			channel.port1.onmessage = () => {
				channel.port1.close()
				channel.port2.close()
				if (!entry.cancelled) {
					pendingSyntheticTimers.delete(id)
					;(handler as (...a: any[]) => void)(...args)
				}
			}
			channel.port2.postMessage(null)
			return id as unknown as ReturnType<typeof setTimeout>
		}
		return Reflect.apply(capturedSetTimeout, globalThis, [handler, delay, ...args])
	}) as unknown as typeof setTimeout

	globalThis.clearTimeout = ((id?: number | ReturnType<typeof setTimeout>) => {
		if (typeof id === 'number' && pendingSyntheticTimers.has(id)) {
			const entry = pendingSyntheticTimers.get(id)!
			entry.cancelled = true
			pendingSyntheticTimers.delete(id)
			return
		}
		return Reflect.apply(capturedClearTimeout, globalThis, [id])
	}) as typeof clearTimeout

	if (capturedScrollBy && typeof Element !== 'undefined') {
		Element.prototype.scrollBy = function patchedScrollBy(...args: any[]) {
			if (
				typeof document !== 'undefined' &&
				document.hidden &&
				args.length === 1 &&
				args[0] &&
				typeof args[0] === 'object' &&
				args[0].behavior === 'smooth'
			) {
				return capturedScrollBy.call(this, { ...args[0], behavior: 'instant' })
			}
			return capturedScrollBy.apply(this, args)
		}
	}
}

function exitHiddenActionScope(): void {
	if (activeHiddenScopes <= 0) return
	activeHiddenScopes -= 1
	if (activeHiddenScopes > 0) return

	if (origSetTimeout) {
		globalThis.setTimeout = origSetTimeout
		origSetTimeout = null
	}
	if (origClearTimeout) {
		globalThis.clearTimeout = origClearTimeout
		origClearTimeout = null
	}
	if (origScrollBy && typeof Element !== 'undefined') {
		Element.prototype.scrollBy = origScrollBy
		origScrollBy = null
	}
}

export async function runGuardedPageAction<T>(action: () => Promise<T>): Promise<T> {
	if (!currentConfig.enabled || typeof document === 'undefined' || !document.hidden) {
		return action()
	}

	enterHiddenActionScope()
	try {
		return await action()
	} finally {
		exitHiddenActionScope()
	}
}
