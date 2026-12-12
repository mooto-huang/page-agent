import { isContentScriptAllowed } from '../../agent/RemotePageController'
import { CDP_KEEPALIVE_PORT_NAME, isCdpDebuggerSupported } from './storage'

const PREFIX = '[TabGuard.cdp]'

const CDP_PROTOCOL_VERSION = '1.3'
const DEFAULT_COMMAND_TIMEOUT_MS = 2_000
const DEFAULT_ORPHAN_CHECK_INTERVAL_MS = 5_000
const DEFAULT_HEARTBEAT_STALE_MS = 90_000
const DEFAULT_PORT_DISCONNECT_GRACE_MS = 1_500

const WEB_STORE_PATTERN =
	/^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)(\/|$)/i

export interface CdpAttachResult {
	success: boolean
	attached?: boolean
	skipped?: boolean
	reason?: string
	error?: string
}

export interface CdpGuardOptions {
	commandTimeoutMs?: number
	orphanCheckIntervalMs?: number
	heartbeatStaleMs?: number
	portDisconnectGraceMs?: number
}

export interface CdpGuard {
	attachTab: (tabId: number) => Promise<CdpAttachResult>
	detachTab: (tabId: number) => Promise<{ success: boolean }>
	detachAll: (tabIds?: number[]) => Promise<{ success: boolean }>
	resetCancelState: () => void
	getAttachedTabIds: () => number[]
	isAttached: (tabId: number) => boolean
	touchActivity: () => void
	dispose: () => void
}

function isDebuggableUrl(url: string | undefined): boolean {
	if (!url || !isContentScriptAllowed(url)) return false
	return !WEB_STORE_PATTERN.test(url)
}

export function createCdpGuard(options: CdpGuardOptions = {}): CdpGuard {
	const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
	const orphanCheckIntervalMs = options.orphanCheckIntervalMs ?? DEFAULT_ORPHAN_CHECK_INTERVAL_MS
	const heartbeatStaleMs = options.heartbeatStaleMs ?? DEFAULT_HEARTBEAT_STALE_MS
	const portDisconnectGraceMs = options.portDisconnectGraceMs ?? DEFAULT_PORT_DISCONNECT_GRACE_MS

	const attachedTabIds = new Set<number>()
	const pendingAttaches = new Map<number, Promise<CdpAttachResult>>()
	const tabEpochs = new Map<number, number>()
	const activePorts = new Set<chrome.runtime.Port>()
	const portDisconnectListeners = new Map<chrome.runtime.Port, () => void>()
	let globalEpoch = 0
	let userCanceled = false
	let watchersActive = false
	let lastActivityAt = 0
	let orphanTimer: ReturnType<typeof setInterval> | null = null
	let portDisconnectTimer: ReturnType<typeof setTimeout> | null = null

	function clearPortDisconnectTimer(): void {
		if (portDisconnectTimer !== null) {
			clearTimeout(portDisconnectTimer)
			portDisconnectTimer = null
		}
	}

	async function sendCommandWithTimeout(
		tabId: number,
		method: string,
		commandParams?: Record<string, unknown>
	): Promise<boolean> {
		if (!isCdpDebuggerSupported()) return false
		let timer: ReturnType<typeof setTimeout> | null = null
		try {
			const cmdPromise = chrome.debugger
				.sendCommand({ tabId }, method, commandParams)
				.then(() => true as const)
				.catch((error) => {
					console.warn(PREFIX, method, `failed for tab ${tabId}:`, error)
					return false as const
				})

			const timeoutPromise = new Promise<'timeout'>((resolve) => {
				timer = setTimeout(() => resolve('timeout'), commandTimeoutMs)
			})

			const res = await Promise.race([cmdPromise, timeoutPromise])
			if (res === 'timeout') {
				console.warn(PREFIX, method, `timed out after ${commandTimeoutMs}ms for tab ${tabId}`)
				return false
			}
			return res
		} finally {
			if (timer !== null) {
				clearTimeout(timer)
			}
		}
	}

	async function applyCdpEmulation(tabId: number): Promise<void> {
		if (!attachedTabIds.has(tabId)) return
		await Promise.all([
			sendCommandWithTimeout(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }),
			sendCommandWithTimeout(tabId, 'Page.setWebLifecycleState', { state: 'active' }),
		])
	}

	const onDetach = (source: chrome.debugger.Debuggee, reason: string) => {
		if (source.tabId != null) {
			attachedTabIds.delete(source.tabId)
		}
		if (reason === 'canceled_by_user') {
			userCanceled = true
			attachedTabIds.clear()
		}
		maybeStopWatchers()
	}

	const onTabUpdated = (
		tabId: number,
		changeInfo: chrome.tabs.OnUpdatedInfo,
		tab: chrome.tabs.Tab
	) => {
		if (!attachedTabIds.has(tabId)) return
		const nextUrl = changeInfo.url || tab.url || tab.pendingUrl
		if (nextUrl && !isDebuggableUrl(nextUrl)) {
			void detachTab(tabId)
			return
		}
		if (changeInfo.status !== 'complete') return
		void applyCdpEmulation(tabId)
	}

	const onTabRemoved = (tabId: number) => {
		attachedTabIds.delete(tabId)
		tabEpochs.delete(tabId)
		maybeStopWatchers()
	}

	const onConnect = (port: chrome.runtime.Port) => {
		if (port.name !== CDP_KEEPALIVE_PORT_NAME) return
		activePorts.add(port)
		lastActivityAt = Date.now()
		clearPortDisconnectTimer()

		const onPortDisconnect = () => {
			portDisconnectListeners.delete(port)
			if (!activePorts.delete(port)) return
			if (activePorts.size === 0 && attachedTabIds.size > 0) {
				clearPortDisconnectTimer()
				portDisconnectTimer = setTimeout(() => {
					portDisconnectTimer = null
					if (activePorts.size === 0 && attachedTabIds.size > 0) {
						void detachAll()
					}
				}, portDisconnectGraceMs)
			}
		}

		portDisconnectListeners.set(port, onPortDisconnect)
		port.onDisconnect?.addListener(onPortDisconnect)
	}

	async function checkOrphanedAttachments(): Promise<void> {
		if (attachedTabIds.size === 0) {
			maybeStopWatchers()
			return
		}
		if (typeof chrome === 'undefined' || !chrome.storage?.local) {
			return
		}

		try {
			const storage = await chrome.storage.local.get(['isAgentRunning', 'agentHeartbeat'])
			if (attachedTabIds.size === 0) {
				maybeStopWatchers()
				return
			}

			if (storage.isAgentRunning === false) {
				await detachAll()
				return
			}

			if (activePorts.size > 0) {
				return
			}

			const now = Date.now()
			const activityFresh = now - lastActivityAt < heartbeatStaleMs
			const heartbeatFresh =
				typeof storage.agentHeartbeat === 'number' &&
				now - storage.agentHeartbeat <= heartbeatStaleMs

			if (!activityFresh && !heartbeatFresh) {
				await detachAll()
			}
		} catch {
			// Best-effort orphan cleanup watchdog.
		}
	}

	function startWatchers(): void {
		if (watchersActive) return
		watchersActive = true

		if (isCdpDebuggerSupported()) {
			chrome.debugger.onDetach?.addListener(onDetach)
		}
		if (typeof chrome !== 'undefined' && chrome.tabs) {
			chrome.tabs.onUpdated?.addListener(onTabUpdated)
			chrome.tabs.onRemoved?.addListener(onTabRemoved)
		}
		if (typeof chrome !== 'undefined' && chrome.runtime?.onConnect) {
			chrome.runtime.onConnect.addListener(onConnect)
		}

		orphanTimer = setInterval(() => {
			void checkOrphanedAttachments()
		}, orphanCheckIntervalMs)
	}

	function stopWatchers(): void {
		if (!watchersActive) return
		watchersActive = false

		if (orphanTimer !== null) {
			clearInterval(orphanTimer)
			orphanTimer = null
		}
		clearPortDisconnectTimer()
		for (const [port, fn] of portDisconnectListeners) {
			try {
				port.onDisconnect?.removeListener(fn)
			} catch {
				// Ignore disconnected port or invalidated extension context.
			}
			try {
				port.postMessage?.({ type: 'idle' })
			} catch {
				// Ignore disconnected port or invalidated extension context.
			}
			try {
				port.disconnect?.()
			} catch {
				// Ignore disconnected port or invalidated extension context.
			}
		}
		portDisconnectListeners.clear()
		activePorts.clear()

		if (isCdpDebuggerSupported()) {
			try {
				chrome.debugger.onDetach?.removeListener(onDetach)
			} catch {
				// Ignore if extension context invalidated.
			}
		}
		if (typeof chrome !== 'undefined' && chrome.tabs) {
			try {
				chrome.tabs.onUpdated?.removeListener(onTabUpdated)
				chrome.tabs.onRemoved?.removeListener(onTabRemoved)
			} catch {
				// Ignore if extension context invalidated.
			}
		}
		if (typeof chrome !== 'undefined' && chrome.runtime?.onConnect) {
			try {
				chrome.runtime.onConnect.removeListener(onConnect)
			} catch {
				// Ignore if extension context invalidated.
			}
		}
	}

	function maybeStopWatchers(): void {
		if (attachedTabIds.size === 0 && pendingAttaches.size === 0) {
			stopWatchers()
		}
	}

	async function attachTab(tabId: number): Promise<CdpAttachResult> {
		if (!isCdpDebuggerSupported() || typeof tabId !== 'number') {
			return {
				success: false,
				attached: false,
				skipped: true,
				reason: 'debugger_unsupported',
			}
		}

		if (userCanceled) {
			return {
				success: true,
				attached: false,
				skipped: true,
				reason: 'canceled_by_user',
			}
		}

		if (attachedTabIds.has(tabId)) {
			lastActivityAt = Date.now()
			return { success: true, attached: true }
		}

		const existing = pendingAttaches.get(tabId)
		if (existing) {
			return existing
		}

		const startGlobalEpoch = globalEpoch
		const startTabEpoch = tabEpochs.get(tabId) ?? 0

		const task = (async (): Promise<CdpAttachResult> => {
			let tab: chrome.tabs.Tab
			try {
				tab = await chrome.tabs.get(tabId)
			} catch {
				return { success: true, attached: false, skipped: true, reason: 'tab_not_found' }
			}

			const targetUrl = tab.url || tab.pendingUrl
			if (!isDebuggableUrl(targetUrl)) {
				return { success: true, attached: false, skipped: true, reason: 'url_not_debuggable' }
			}

			if (typeof chrome.debugger.getTargets === 'function') {
				const targets = await chrome.debugger.getTargets().catch(() => [])
				if (targets.some((t) => t.tabId === tabId && t.type === 'page' && t.attached)) {
					return {
						success: true,
						attached: false,
						skipped: true,
						reason: 'already_attached_by_other',
					}
				}
			}

			if (
				globalEpoch !== startGlobalEpoch ||
				(tabEpochs.get(tabId) ?? 0) !== startTabEpoch ||
				userCanceled
			) {
				return {
					success: true,
					attached: false,
					skipped: true,
					reason: userCanceled ? 'canceled_by_user' : 'detached_during_attach',
				}
			}

			startWatchers()

			try {
				await chrome.debugger.attach({ tabId }, CDP_PROTOCOL_VERSION)
			} catch (error) {
				return {
					success: false,
					attached: false,
					error: error instanceof Error ? error.message : String(error),
				}
			}

			if (
				globalEpoch !== startGlobalEpoch ||
				(tabEpochs.get(tabId) ?? 0) !== startTabEpoch ||
				userCanceled
			) {
				await chrome.debugger.detach({ tabId }).catch(() => {})
				return {
					success: true,
					attached: false,
					skipped: true,
					reason: userCanceled ? 'canceled_by_user' : 'detached_during_attach',
				}
			}

			attachedTabIds.add(tabId)
			lastActivityAt = Date.now()
			await applyCdpEmulation(tabId)

			return { success: true, attached: attachedTabIds.has(tabId) }
		})().finally(() => {
			pendingAttaches.delete(tabId)
			maybeStopWatchers()
		})

		pendingAttaches.set(tabId, task)
		return task
	}

	async function detachTab(tabId: number): Promise<{ success: boolean }> {
		if (typeof tabId !== 'number') {
			return { success: true }
		}
		tabEpochs.set(tabId, (tabEpochs.get(tabId) ?? 0) + 1)
		const wasAttached = attachedTabIds.delete(tabId)
		if (wasAttached && isCdpDebuggerSupported()) {
			await chrome.debugger.detach({ tabId }).catch(() => {})
		}
		maybeStopWatchers()
		return { success: true }
	}

	async function detachAll(tabIds?: number[]): Promise<{ success: boolean }> {
		if (tabIds) {
			for (const id of tabIds) {
				tabEpochs.set(id, (tabEpochs.get(id) ?? 0) + 1)
			}
		} else {
			globalEpoch += 1
			userCanceled = false
		}
		const ids = tabIds ? tabIds.filter((id) => attachedTabIds.has(id)) : [...attachedTabIds]
		for (const id of ids) {
			attachedTabIds.delete(id)
		}
		if (isCdpDebuggerSupported() && ids.length > 0) {
			await Promise.allSettled(
				ids.map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {}))
			)
		}
		maybeStopWatchers()
		return { success: true }
	}

	function resetCancelState(): void {
		userCanceled = false
	}

	function getAttachedTabIds(): number[] {
		return [...attachedTabIds]
	}

	function isAttached(tabId: number): boolean {
		return attachedTabIds.has(tabId)
	}

	function touchActivity(): void {
		lastActivityAt = Date.now()
	}

	function dispose(): void {
		void detachAll()
		stopWatchers()
	}

	return {
		attachTab,
		detachTab,
		detachAll,
		resetCancelState,
		getAttachedTabIds,
		isAttached,
		touchActivity,
		dispose,
	}
}

export const defaultCdpGuard: CdpGuard = createCdpGuard()
