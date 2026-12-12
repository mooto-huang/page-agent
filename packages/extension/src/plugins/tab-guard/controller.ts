import { type RemotePageController, isContentScriptAllowed } from '../../agent/RemotePageController'
import type { TabsController, TabsInitOptions } from '../../agent/TabsController'
import {
	CDP_KEEPALIVE_PORT_NAME,
	DEFAULT_TAB_GUARD_CONFIG,
	type TabGuardAction,
	type TabGuardConfig,
	type TabGuardFocusWindow,
	type TabStateInfo,
	loadTabGuardConfig,
	subscribeTabGuardConfig,
} from './storage'

const PREFIX = '[TabGuard]'

const DEFAULT_SOFT_TIMEOUT_MS = 10_000
const DEFAULT_HARD_TIMEOUT_MS = 10_000
const DEFAULT_UNFREEZE_POLL_TIMEOUT_MS = 2_000
const DEFAULT_DISCARD_RESTORE_TIMEOUT_MS = 10_000
const DEFAULT_CLEANUP_TIMEOUT_MS = 1_500

const UNGUARDED_PAGE_METHODS = new Set(['showMask', 'hideMask', 'dispose'])
const THROW_ON_ERROR_METHODS = new Set([
	'getLastUpdateTime',
	'getBrowserState',
	'updateTree',
	'cleanUpHighlights',
])
const VOID_PAGE_METHODS = new Set(['updateTree', 'cleanUpHighlights'])

export interface TabGuardRuntimeOptions {
	softTimeoutMs?: number
	hardTimeoutMs?: number
	unfreezePollTimeoutMs?: number
	discardRestoreTimeoutMs?: number
	cleanupTimeoutMs?: number
	loadConfig?: () => Promise<TabGuardConfig>
	subscribeConfig?: (listener: (config: TabGuardConfig) => void) => () => void
	sendGuardMessage?: (action: TabGuardAction, payload?: any) => Promise<any>
}

export interface TabGuardInstance {
	wrapTabsController: (raw: TabsController) => TabsController
	wrapPageController: (
		raw: RemotePageController,
		tabsController: TabsController
	) => RemotePageController
	onTaskEnd: () => Promise<void>
	onAbort: () => void
	onDispose: () => void
}

function createAbortError(): Error {
	const error = new Error('The operation was aborted.')
	error.name = 'AbortError'
	return error
}

function isAbortError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { name?: unknown }).name === 'AbortError'
	)
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
	if (a && b && typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
		return AbortSignal.any([a, b])
	}
	return a ?? b
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(createAbortError())
	}
	return new Promise<void>((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | null = null
		const onAbort = () => {
			if (timer !== null) {
				clearTimeout(timer)
				timer = null
			}
			reject(createAbortError())
		}
		if (signal) {
			signal.addEventListener('abort', onAbort, { once: true })
		}
		timer = setTimeout(() => {
			timer = null
			if (signal) {
				signal.removeEventListener('abort', onAbort)
			}
			resolve()
		}, ms)
	})
}

async function defaultSendGuardMessage(action: TabGuardAction, payload?: any): Promise<any> {
	try {
		return await chrome.runtime.sendMessage({
			type: 'TAB_GUARD',
			action,
			payload,
		})
	} catch (error) {
		console.error(PREFIX, action, error)
		return {
			success: false,
			error: error instanceof Error ? error.message : String(error),
		}
	}
}

async function raceWithTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	signal?: AbortSignal
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
	if (signal?.aborted) {
		throw createAbortError()
	}

	let timer: ReturnType<typeof setTimeout> | null = null
	let onAbort: (() => void) | null = null
	try {
		const racers: Promise<{ timedOut: false; value: T } | { timedOut: true }>[] = [
			promise.then((value) => ({ timedOut: false as const, value })),
			new Promise<{ timedOut: true }>((resolve) => {
				timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
			}),
		]
		if (signal) {
			racers.push(
				new Promise<never>((_, reject) => {
					onAbort = () => reject(createAbortError())
					signal.addEventListener('abort', onAbort, { once: true })
				})
			)
		}
		return await Promise.race(racers)
	} finally {
		if (timer !== null) {
			clearTimeout(timer)
		}
		if (signal && onAbort) {
			signal.removeEventListener('abort', onAbort)
		}
	}
}

export function createTabGuard(options: TabGuardRuntimeOptions = {}): TabGuardInstance {
	const softTimeoutMs = options.softTimeoutMs ?? DEFAULT_SOFT_TIMEOUT_MS
	const hardTimeoutMs = options.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS
	const unfreezePollTimeoutMs = options.unfreezePollTimeoutMs ?? DEFAULT_UNFREEZE_POLL_TIMEOUT_MS
	const discardRestoreTimeoutMs =
		options.discardRestoreTimeoutMs ?? DEFAULT_DISCARD_RESTORE_TIMEOUT_MS
	const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS
	const loadConfig = options.loadConfig ?? loadTabGuardConfig
	const subscribeConfig = options.subscribeConfig ?? subscribeTabGuardConfig
	const sendGuardMessage = options.sendGuardMessage ?? defaultSendGuardMessage

	let config: TabGuardConfig = { ...DEFAULT_TAB_GUARD_CONFIG }
	let configRev = 0
	const protectedTabIds = new Set<number>()
	const cdpAttachedTabIds = new Set<number>()
	let cdpGlobalEpoch = 0
	const cdpTabEpochs = new Map<number, number>()
	const cdpPendingTokens = new Map<number, symbol>()
	let cdpUsedThisTask = false
	let cdpCanceledThisTask = false
	let cdpUnsupported = false
	let cdpKeepAlivePort: chrome.runtime.Port | null = null
	let portConnectedAt = 0
	let portReconnectAttempts = 0
	let useDedicatedWindow = false
	let dedicatedWindowId: number | null = null
	let placeholderTabId: number | null = null
	let currentTask = ''
	let currentInitOptions: TabsInitOptions = {}
	let taskAbortController = new AbortController()
	let cleanupPromise: Promise<void> | null = null

	function isCdpActiveForConfig(cfg: TabGuardConfig): boolean {
		return cfg.enabled && cfg.cdpKeepAlive && cfg.tabExecutionMode !== 'foreground'
	}

	function shouldUseCdp(): boolean {
		return isCdpActiveForConfig(config) && !cdpCanceledThisTask && !cdpUnsupported
	}

	function disconnectCdpPort(): void {
		const port = cdpKeepAlivePort
		cdpKeepAlivePort = null
		portConnectedAt = 0
		portReconnectAttempts = 0
		if (port) {
			try {
				port.disconnect()
			} catch {
				// Ignore if already disconnected or extension context invalidated.
			}
		}
	}

	function ensureCdpPort(isReconnect = false): void {
		if (!isReconnect) {
			portReconnectAttempts = 0
		}
		if (cdpKeepAlivePort) return
		if (
			typeof chrome === 'undefined' ||
			(chrome.runtime !== undefined && !chrome.runtime.id) ||
			typeof chrome.runtime?.connect !== 'function'
		) {
			return
		}

		try {
			const port = chrome.runtime.connect({ name: CDP_KEEPALIVE_PORT_NAME })
			cdpKeepAlivePort = port
			portConnectedAt = Date.now()

			port.onMessage?.addListener((msg: { type?: string }) => {
				if (msg?.type === 'idle' && cdpKeepAlivePort === port) {
					cdpAttachedTabIds.clear()
					disconnectCdpPort()
				}
			})

			port.onDisconnect?.addListener(() => {
				if (chrome.runtime?.lastError) {
					console.debug(PREFIX, 'CDP port disconnected:', chrome.runtime.lastError.message)
				}
				if (cdpKeepAlivePort === port) {
					cdpKeepAlivePort = null
				} else {
					return
				}

				if (portConnectedAt > 0 && Date.now() - portConnectedAt > 5_000) {
					portReconnectAttempts = 0
				}

				if (
					shouldUseCdp() &&
					(cdpAttachedTabIds.size > 0 || cdpPendingTokens.size > 0) &&
					portReconnectAttempts < 3
				) {
					portReconnectAttempts += 1
					ensureCdpPort(true)
				}
			})
		} catch {
			cdpKeepAlivePort = null
		}
	}

	let unsubscribeConfig: (() => void) | null = subscribeConfig((nextConfig) => {
		configRev += 1
		const wasEnabled = config.enabled
		const wasCdp = isCdpActiveForConfig(config)
		const nowCdp = isCdpActiveForConfig(nextConfig)
		config = nextConfig
		if (wasEnabled && !nextConfig.enabled) {
			void releaseAllTabs()
		}
		if (wasCdp && !nowCdp) {
			void detachAllCdpTabs()
		} else if (!wasCdp && nowCdp) {
			cdpCanceledThisTask = false
		}
	})

	async function ensureCdpAttached(tabId: number): Promise<void> {
		if (!shouldUseCdp() || cdpAttachedTabIds.has(tabId)) return
		const startGlobalEpoch = cdpGlobalEpoch
		const startTabEpoch = cdpTabEpochs.get(tabId) ?? 0
		const token = Symbol()
		cdpUsedThisTask = true
		cdpPendingTokens.set(tabId, token)
		try {
			const res = await sendGuardMessage('cdp_attach', { tabId })
			if (cdpGlobalEpoch !== startGlobalEpoch || (cdpTabEpochs.get(tabId) ?? 0) !== startTabEpoch) {
				return
			}
			if (res?.attached) {
				cdpAttachedTabIds.add(tabId)
				ensureCdpPort()
			} else if (res?.reason === 'canceled_by_user') {
				cdpCanceledThisTask = true
				cdpAttachedTabIds.clear()
				disconnectCdpPort()
			} else if (res?.reason === 'debugger_unsupported') {
				cdpUnsupported = true
				cdpAttachedTabIds.clear()
				disconnectCdpPort()
			}
		} catch {
			// Best-effort CDP attach; existing timeout & wake fallback remain active.
		} finally {
			if (cdpPendingTokens.get(tabId) === token) {
				cdpPendingTokens.delete(tabId)
			}
		}
	}

	async function detachCdpTab(tabId: number): Promise<void> {
		cdpTabEpochs.set(tabId, (cdpTabEpochs.get(tabId) ?? 0) + 1)
		const wasTracked = cdpAttachedTabIds.delete(tabId) || cdpPendingTokens.delete(tabId)
		if (!wasTracked) return
		if (cdpAttachedTabIds.size === 0 && cdpPendingTokens.size === 0) {
			disconnectCdpPort()
		}
		try {
			await sendGuardMessage('cdp_detach', { tabId })
		} catch {
			// Best-effort CDP detach.
		}
	}

	async function detachAllCdpTabs(force = false): Promise<void> {
		cdpGlobalEpoch += 1
		cdpTabEpochs.clear()
		cdpPendingTokens.clear()
		cdpCanceledThisTask = false
		disconnectCdpPort()
		if (!force && cdpAttachedTabIds.size === 0 && !cdpUsedThisTask) return
		cdpAttachedTabIds.clear()
		cdpUsedThisTask = false
		try {
			await sendGuardMessage('cdp_detach_all')
		} catch {
			// Best-effort CDP detach all.
		}
	}

	async function protectTab(tabId: number): Promise<void> {
		if (protectedTabIds.has(tabId)) return
		protectedTabIds.add(tabId)
		try {
			await sendGuardMessage('set_auto_discardable', { tabId, autoDiscardable: false })
		} catch {
			// Best-effort protection.
		}
	}

	async function closePlaceholderTab(): Promise<void> {
		if (placeholderTabId == null) return
		const toClose = placeholderTabId
		placeholderTabId = null
		try {
			await sendGuardMessage('close_tab', { tabId: toClose })
		} catch {
			// Best-effort cleanup of the initial about:blank tab.
		}
	}

	function releaseAllTabs(): Promise<void> {
		if (protectedTabIds.size === 0) {
			return cleanupPromise ?? Promise.resolve()
		}
		const ids = [...protectedTabIds]
		protectedTabIds.clear()
		const run = async () => {
			await Promise.allSettled(
				ids.map((tabId) =>
					sendGuardMessage('set_auto_discardable', { tabId, autoDiscardable: true })
				)
			)
		}
		const prev = cleanupPromise ?? Promise.resolve()
		const next = prev.then(run, run)
		const tracked = next.finally(() => {
			if (cleanupPromise === tracked) {
				cleanupPromise = null
			}
		})
		cleanupPromise = tracked
		return tracked
	}

	async function onTaskEnd(): Promise<void> {
		useDedicatedWindow = false
		dedicatedWindowId = null
		await Promise.all([closePlaceholderTab(), releaseAllTabs(), detachAllCdpTabs()])
	}

	function onAbort(): void {
		taskAbortController.abort()
	}

	function onDispose(): void {
		onAbort()
		unsubscribeConfig?.()
		unsubscribeConfig = null
		void onTaskEnd()
	}

	async function waitForUnfrozen(tabId: number, signal?: AbortSignal): Promise<void> {
		const start = Date.now()
		while (true) {
			signal?.throwIfAborted()
			const res = await sendGuardMessage('get_tab_state', { tabId })
			signal?.throwIfAborted()
			const state = res?.state as TabStateInfo | undefined
			if (state && !state.exists) {
				throw new Error(`Tab ${tabId} no longer exists.`)
			}
			if (!res?.success || !state || !state.frozen) {
				return
			}
			if (Date.now() - start >= unfreezePollTimeoutMs) {
				return
			}
			await sleep(100, signal)
		}
	}

	async function waitForRestored(tabId: number, signal?: AbortSignal): Promise<void> {
		const start = Date.now()
		let lastState: TabStateInfo | undefined
		while (true) {
			signal?.throwIfAborted()
			const res = await sendGuardMessage('get_tab_state', { tabId })
			signal?.throwIfAborted()
			const state = res?.state as TabStateInfo | undefined
			lastState = state
			if (state && !state.exists) {
				throw new Error(`Tab ${tabId} no longer exists.`)
			}
			if (
				!res?.success ||
				!state ||
				(!state.discarded && !state.frozen && state.status === 'complete')
			) {
				return
			}
			if (Date.now() - start >= discardRestoreTimeoutMs) {
				break
			}
			await sleep(100, signal)
		}
		if (lastState?.discarded) {
			throw new Error(`Tab ${tabId} remained discarded after activation.`)
		}
	}

	function wrapTabsController(raw: TabsController): TabsController {
		const proxy: TabsController = new Proxy(raw, {
			get(target, prop, receiver) {
				if (prop === 'init') {
					return async (task: string, initOptions: TabsInitOptions = {}) => {
						taskAbortController = new AbortController()
						if (cleanupPromise) {
							await cleanupPromise
						}
						await onTaskEnd()

						currentTask = task
						currentInitOptions = initOptions

						const revBeforeLoad = configRev
						const loaded = await loadConfig()
						if (configRev === revBeforeLoad) {
							config = loaded
						}

						if (isCdpActiveForConfig(config)) {
							await detachAllCdpTabs(true)
						}

						if (!config.enabled) {
							useDedicatedWindow = false
							return target.init.call(receiver, task, initOptions)
						}

						if (config.tabExecutionMode === 'window') {
							useDedicatedWindow = true
							dedicatedWindowId = null
							placeholderTabId = null

							await target.init.call(receiver, task, {
								...initOptions,
								includeInitialTab: false,
								experimentalIncludeAllTabs: false,
								windowId: null,
							})
							return
						}

						useDedicatedWindow = false
						await target.init.call(receiver, task, initOptions)
						if (target.currentTabId != null) {
							await protectTab(target.currentTabId)
						}
					}
				}

				if (prop === 'openNewTab') {
					return async (url: string, opts?: { signal?: AbortSignal }) => {
						if (!useDedicatedWindow) {
							return target.openNewTab.call(receiver, url, opts)
						}

						if (!config.enabled) {
							if (dedicatedWindowId == null) {
								useDedicatedWindow = false
								await target.init.call(receiver, currentTask, currentInitOptions)
							}
							return target.openNewTab.call(receiver, url, opts)
						}

						opts?.signal?.throwIfAborted()

						if (dedicatedWindowId != null) {
							const checkRes = await sendGuardMessage('check_window', {
								windowId: dedicatedWindowId,
							})
							if (checkRes?.success && checkRes.exists === false) {
								dedicatedWindowId = null
								placeholderTabId = null
							}
						}

						let createdWindowThisCall = false
						if (dedicatedWindowId == null) {
							const winRes = await sendGuardMessage('open_new_window', {
								url: 'about:blank',
								focused: false,
							})
							if (!winRes?.success || winRes.windowId == null) {
								throw new Error(
									`Failed to open dedicated window: ${winRes?.error || 'unknown error'}`
								)
							}
							dedicatedWindowId = winRes.windowId as number
							placeholderTabId = typeof winRes.tabId === 'number' ? winRes.tabId : null
							createdWindowThisCall = true
						}

						try {
							opts?.signal?.throwIfAborted()
							if (createdWindowThisCall) {
								await target.init.call(receiver, currentTask, {
									...currentInitOptions,
									includeInitialTab: false,
									experimentalIncludeAllTabs: false,
									windowId: dedicatedWindowId,
								})
							}
							const result = await target.openNewTab.call(receiver, url, opts)
							await closePlaceholderTab()
							return result
						} catch (error) {
							if (createdWindowThisCall) {
								await closePlaceholderTab()
								if (target.currentTabId == null) {
									dedicatedWindowId = null
								}
							}
							throw error
						}
					}
				}

				if (prop === 'waitUntilTabLoaded') {
					return async (tabId: number, waitOptions: { signal?: AbortSignal } = {}) => {
						if (!config.enabled) {
							return target.waitUntilTabLoaded.call(receiver, tabId, waitOptions)
						}

						const effectiveSignal = combineSignals(waitOptions?.signal, taskAbortController.signal)
						try {
							return await target.waitUntilTabLoaded.call(receiver, tabId, {
								...waitOptions,
								signal: effectiveSignal,
							})
						} catch (error) {
							if (isAbortError(error) || !config.autoWakeStalledTab) {
								throw error
							}

							const stateRes = await sendGuardMessage('get_tab_state', { tabId })
							effectiveSignal?.throwIfAborted()
							const state = stateRes?.success
								? (stateRes.state as TabStateInfo | undefined)
								: undefined
							if (!state || !state.exists || (!state.discarded && state.status !== 'unloaded')) {
								throw error
							}

							let restoreTabId: number | null = null
							try {
								const wakeFocus: TabGuardFocusWindow =
									config.tabExecutionMode === 'window' ? true : 'if-minimized'
								const actRes = await sendGuardMessage('activate_tab', {
									tabId,
									focusWindow: wakeFocus,
								})
								if (
									config.tabExecutionMode === 'background' &&
									typeof actRes?.previousActiveTabId === 'number'
								) {
									restoreTabId = actRes.previousActiveTabId
								}

								await waitForRestored(tabId, effectiveSignal)
								await receiver.syncTabs()
							} finally {
								if (restoreTabId != null) {
									await sendGuardMessage('activate_tab', {
										tabId: restoreTabId,
										focusWindow: false,
									})
								}
							}
						}
					}
				}

				if (prop === 'switchToTab') {
					return async (tabId: number) => {
						const result = await target.switchToTab.call(receiver, tabId)
						if (config.enabled) {
							await protectTab(tabId)
							if (
								config.tabExecutionMode === 'foreground' ||
								config.tabExecutionMode === 'window' ||
								useDedicatedWindow
							) {
								await sendGuardMessage('activate_tab', { tabId, focusWindow: false })
							}
							if (shouldUseCdp()) {
								await ensureCdpAttached(tabId)
							}
						}
						return result
					}
				}

				if (prop === 'closeTab') {
					return async (tabId: number) => {
						const result = await target.closeTab.call(receiver, tabId)
						protectedTabIds.delete(tabId)
						await detachCdpTab(tabId)
						return result
					}
				}

				if (prop === 'dispose') {
					return () => {
						onDispose()
						return target.dispose()
					}
				}

				const value = Reflect.get(target, prop, receiver)
				if (typeof value === 'function') {
					// Bind to receiver so internal `this.switchToTab(...)` calls go through the Proxy.
					return value.bind(receiver)
				}
				return value
			},
		})

		return proxy
	}

	function wrapPageController(
		raw: RemotePageController,
		tabsController: TabsController
	): RemotePageController {
		return new Proxy(raw, {
			get(target, prop, receiver) {
				const value = Reflect.get(target, prop, receiver)
				if (
					typeof prop !== 'string' ||
					prop in Object.prototype ||
					typeof value !== 'function' ||
					UNGUARDED_PAGE_METHODS.has(prop)
				) {
					return typeof value === 'function' ? value.bind(target) : value
				}

				const methodName = prop
				const shouldThrow = THROW_ON_ERROR_METHODS.has(methodName)
				const isVoidMethod = VOID_PAGE_METHODS.has(methodName)

				function fail(message: string): never | { success: false; message: string } {
					if (shouldThrow) {
						throw new Error(message)
					}
					return { success: false, message: `❌ ${message}` }
				}

				return async (...args: any[]) => {
					if (!config.enabled) {
						return value.apply(target, args)
					}

					const tabId = tabsController.currentTabId
					if (tabId == null) {
						return value.apply(target, args)
					}

					if (typeof tabsController.getTabInfo === 'function') {
						const tabInfo = await tabsController.getTabInfo(tabId).catch(() => null)
						if (tabInfo?.url && !isContentScriptAllowed(tabInfo.url)) {
							return value.apply(target, args)
						}
					}

					if (methodName === 'cleanUpHighlights') {
						const stateRes = await sendGuardMessage('get_tab_state', { tabId })
						const state = stateRes?.success
							? (stateRes.state as TabStateInfo | undefined)
							: undefined
						if (state && (!state.exists || state.frozen || state.discarded)) {
							return
						}

						const inFlight = Promise.resolve().then(() => value.apply(target, args))
						inFlight.catch(() => {})
						try {
							const res = await raceWithTimeout(inFlight, cleanupTimeoutMs)
							if (res.timedOut) {
								return fail(
									`Operation "cleanUpHighlights" on tab ${tabId} timed out after ${cleanupTimeoutMs}ms.`
								)
							}
							return res.value
						} catch (error) {
							return fail(
								`Operation "cleanUpHighlights" on tab ${tabId} failed: ${
									error instanceof Error ? error.message : String(error)
								}`
							)
						}
					}

					const signal = taskAbortController.signal
					signal.throwIfAborted()

					let restoreTabId: number | null = null

					try {
						const stateRes = await sendGuardMessage('get_tab_state', { tabId })
						signal.throwIfAborted()
						const state = stateRes?.success
							? (stateRes.state as TabStateInfo | undefined)
							: undefined
						if (state) {
							if (state.cdpAttached === false) {
								cdpAttachedTabIds.delete(tabId)
							}
							if (!state.exists) {
								return fail(`Tab ${tabId} no longer exists.`)
							}

							if (state.frozen || state.discarded) {
								if (!config.autoWakeStalledTab) {
									return fail(
										`Tab ${tabId} is ${state.discarded ? 'discarded' : 'frozen'} by the browser.`
									)
								}

								const preFocus: TabGuardFocusWindow =
									config.tabExecutionMode === 'window' ? true : 'if-minimized'
								const actRes = await sendGuardMessage('activate_tab', {
									tabId,
									focusWindow: preFocus,
								})
								if (
									config.tabExecutionMode === 'background' &&
									typeof actRes?.previousActiveTabId === 'number'
								) {
									restoreTabId = actRes.previousActiveTabId
								}

								try {
									if (state.discarded) {
										await waitForRestored(tabId, signal)
									} else {
										await waitForUnfrozen(tabId, signal)
									}
								} catch (error) {
									if (isAbortError(error)) throw error
									return fail(error instanceof Error ? error.message : String(error))
								}
							}
						}

						const needsCdp =
							state != null &&
							(!state.active || state.windowFocused === false || useDedicatedWindow)
						if (needsCdp && shouldUseCdp()) {
							await ensureCdpAttached(tabId)
							signal.throwIfAborted()
						}

						const inFlight = Promise.resolve().then(() => value.apply(target, args))
						// Prevent unhandled rejection if timeout or abort triggers before inFlight settles.
						inFlight.catch(() => {})

						let result: any
						try {
							const first = await raceWithTimeout(inFlight, softTimeoutMs, signal)
							if (!first.timedOut) {
								result = first.value
							} else if (!config.autoWakeStalledTab) {
								return fail(
									`Operation "${methodName}" on tab ${tabId} timed out after ${softTimeoutMs}ms.`
								)
							} else {
								const wakeFocus: TabGuardFocusWindow =
									config.tabExecutionMode === 'background' ? 'if-minimized' : true
								const actRes = await sendGuardMessage('activate_tab', {
									tabId,
									focusWindow: wakeFocus,
								})
								if (!actRes?.success) {
									const checkAfter = await sendGuardMessage('get_tab_state', { tabId })
									const stateAfter = checkAfter?.success
										? (checkAfter.state as TabStateInfo | undefined)
										: undefined
									if (stateAfter && !stateAfter.exists) {
										return fail(`Tab ${tabId} no longer exists.`)
									}
								}
								if (
									config.tabExecutionMode === 'background' &&
									restoreTabId == null &&
									typeof actRes?.previousActiveTabId === 'number'
								) {
									restoreTabId = actRes.previousActiveTabId
								}

								const second = await raceWithTimeout(inFlight, hardTimeoutMs, signal)
								if (second.timedOut) {
									return fail(
										`Operation "${methodName}" on tab ${tabId} timed out after waking the tab.`
									)
								}
								result = second.value
							}
						} catch (error) {
							if (isAbortError(error)) throw error
							return fail(
								`Operation "${methodName}" on tab ${tabId} failed: ${
									error instanceof Error ? error.message : String(error)
								}`
							)
						}

						if (result == null && !isVoidMethod) {
							return fail(`No response from tab ${tabId} for "${methodName}".`)
						}

						if (
							result &&
							typeof result === 'object' &&
							result.success === false &&
							!result.message &&
							result.error
						) {
							return {
								...result,
								message: `❌ ${String(result.error)}`,
							}
						}

						return result
					} finally {
						if (restoreTabId != null) {
							await sendGuardMessage('activate_tab', {
								tabId: restoreTabId,
								focusWindow: false,
							})
						}
					}
				}
			},
		})
	}

	return {
		wrapTabsController,
		wrapPageController,
		onTaskEnd,
		onAbort,
		onDispose,
	}
}
