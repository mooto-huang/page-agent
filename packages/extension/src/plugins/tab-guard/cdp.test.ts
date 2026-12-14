import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type CdpGuard, createCdpGuard } from './cdp'
import { CDP_KEEPALIVE_PORT_NAME } from './storage'

interface MockPort {
	name: string
	postMessage: ReturnType<typeof vi.fn>
	disconnect: ReturnType<typeof vi.fn>
	onDisconnect: {
		addListener: ReturnType<typeof vi.fn>
		removeListener: ReturnType<typeof vi.fn>
	}
	triggerDisconnect: () => void
}

interface MockDebuggerEnv {
	tabs: Map<number, { id: number; url: string; pendingUrl?: string }>
	targets: {
		id: string
		type: 'page'
		tabId: number
		attached: boolean
		url: string
		title: string
	}[]
	storageData: Record<string, unknown>
	detachListeners: Set<(source: chrome.debugger.Debuggee, reason: string) => void>
	tabUpdatedListeners: Set<(tabId: number, changeInfo: any, tab: any) => void>
	tabRemovedListeners: Set<(tabId: number) => void>
	connectListeners: Set<(port: chrome.runtime.Port) => void>
	simulatePortConnect: (name?: string) => MockPort
	attachMock: ReturnType<typeof vi.fn>
	detachMock: ReturnType<typeof vi.fn>
	sendCommandMock: ReturnType<typeof vi.fn>
}

function setupMockDebuggerEnv(): MockDebuggerEnv {
	const tabs = new Map<number, { id: number; url: string; pendingUrl?: string }>([
		[10, { id: 10, url: 'https://spa.example.com/app' }],
		[11, { id: 11, url: 'https://erp.example.com/list' }],
		[12, { id: 12, url: '', pendingUrl: 'https://erp.example.com/new' }],
		[20, { id: 20, url: 'chrome://settings' }],
		[21, { id: 21, url: 'about:blank' }],
		[22, { id: 22, url: 'https://chromewebstore.google.com/detail/test' }],
		[23, { id: 23, url: '', pendingUrl: 'chrome://extensions' }],
	])
	const targets: MockDebuggerEnv['targets'] = []
	const storageData: Record<string, unknown> = {
		isAgentRunning: true,
		agentHeartbeat: Date.now(),
	}
	const detachListeners = new Set<(source: chrome.debugger.Debuggee, reason: string) => void>()
	const tabUpdatedListeners = new Set<(tabId: number, changeInfo: any, tab: any) => void>()
	const tabRemovedListeners = new Set<(tabId: number) => void>()
	const connectListeners = new Set<(port: chrome.runtime.Port) => void>()

	const attachMock = vi.fn(async () => {})
	const detachMock = vi.fn(async () => {})
	const sendCommandMock = vi.fn(async () => ({}))

	const simulatePortConnect = (name = CDP_KEEPALIVE_PORT_NAME): MockPort => {
		const portDisconnectListeners = new Set<() => void>()
		const port: MockPort = {
			name,
			postMessage: vi.fn(),
			disconnect: vi.fn(),
			onDisconnect: {
				addListener: vi.fn((fn: () => void) => portDisconnectListeners.add(fn)),
				removeListener: vi.fn((fn: () => void) => portDisconnectListeners.delete(fn)),
			},
			triggerDisconnect: () => {
				for (const fn of [...portDisconnectListeners]) {
					fn()
				}
			},
		}
		for (const fn of connectListeners) {
			fn(port as unknown as chrome.runtime.Port)
		}
		return port
	}

	vi.stubGlobal('chrome', {
		runtime: {
			id: 'ext-id',
			onConnect: {
				addListener: vi.fn((fn: any) => connectListeners.add(fn)),
				removeListener: vi.fn((fn: any) => connectListeners.delete(fn)),
			},
		},
		storage: {
			local: {
				get: vi.fn(async (keys: string[]) => {
					const out: Record<string, unknown> = {}
					for (const k of keys) out[k] = storageData[k]
					return out
				}),
			},
		},
		tabs: {
			get: vi.fn(async (tabId: number) => {
				const t = tabs.get(tabId)
				if (!t) throw new Error(`No tab with id: ${tabId}`)
				return { id: t.id, url: t.url, pendingUrl: t.pendingUrl }
			}),
			onUpdated: {
				addListener: vi.fn((fn: any) => tabUpdatedListeners.add(fn)),
				removeListener: vi.fn((fn: any) => tabUpdatedListeners.delete(fn)),
			},
			onRemoved: {
				addListener: vi.fn((fn: any) => tabRemovedListeners.add(fn)),
				removeListener: vi.fn((fn: any) => tabRemovedListeners.delete(fn)),
			},
		},
		debugger: {
			attach: attachMock,
			detach: detachMock,
			sendCommand: sendCommandMock,
			getTargets: vi.fn(async () => targets),
			onDetach: {
				addListener: vi.fn((fn: any) => detachListeners.add(fn)),
				removeListener: vi.fn((fn: any) => detachListeners.delete(fn)),
			},
		},
	})

	return {
		tabs,
		targets,
		storageData,
		detachListeners,
		tabUpdatedListeners,
		tabRemovedListeners,
		connectListeners,
		simulatePortConnect,
		attachMock,
		detachMock,
		sendCommandMock,
	}
}

describe('tab-guard cdpGuard', () => {
	const originalChrome = globalThis.chrome
	let activeGuard: CdpGuard | null = null

	beforeEach(() => {
		vi.restoreAllMocks()
	})

	afterEach(() => {
		activeGuard?.dispose()
		activeGuard = null
		vi.useRealTimers()
		if (originalChrome === undefined) {
			delete (globalThis as any).chrome
		} else {
			vi.stubGlobal('chrome', originalChrome)
		}
	})

	it('attaches 1.3, enables focus emulation and active lifecycle, deduplicates concurrent calls, and detaches cleanly', async () => {
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard())

		const [res1, res2] = await Promise.all([guard.attachTab(10), guard.attachTab(10)])
		expect(res1).toEqual({ success: true, attached: true })
		expect(res2).toEqual({ success: true, attached: true })

		expect(env.attachMock).toHaveBeenCalledTimes(1)
		expect(env.attachMock).toHaveBeenCalledWith({ tabId: 10 }, '1.3')
		expect(env.sendCommandMock).toHaveBeenNthCalledWith(
			1,
			{ tabId: 10 },
			'Emulation.setFocusEmulationEnabled',
			{ enabled: true }
		)
		expect(env.sendCommandMock).toHaveBeenNthCalledWith(
			2,
			{ tabId: 10 },
			'Page.setWebLifecycleState',
			{ state: 'active' }
		)
		expect(guard.getAttachedTabIds()).toEqual([10])

		// Second sequential attach is a no-op
		const res3 = await guard.attachTab(10)
		expect(res3).toEqual({ success: true, attached: true })
		expect(env.attachMock).toHaveBeenCalledTimes(1)

		await guard.detachTab(10)
		expect(env.detachMock).toHaveBeenCalledTimes(1)
		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 10 })
		expect(guard.getAttachedTabIds()).toEqual([])
		// Listeners removed once all tabs detached
		expect(env.detachListeners.size).toBe(0)
		expect(env.tabUpdatedListeners.size).toBe(0)
		expect(env.tabRemovedListeners.size).toBe(0)
	})

	it('skips non-debuggable URLs and Web Store targets without attaching', async () => {
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard())

		expect(await guard.attachTab(20)).toMatchObject({
			success: true,
			attached: false,
			skipped: true,
			reason: 'url_not_debuggable',
		})
		expect(await guard.attachTab(21)).toMatchObject({
			success: true,
			attached: false,
			skipped: true,
			reason: 'url_not_debuggable',
		})
		expect(await guard.attachTab(22)).toMatchObject({
			success: true,
			attached: false,
			skipped: true,
			reason: 'url_not_debuggable',
		})
		expect(env.attachMock).not.toHaveBeenCalled()
	})

	it('skips cleanly when DevTools or another debugger is already attached or attach rejects', async () => {
		const env = setupMockDebuggerEnv()
		env.targets.push({
			id: 't-10',
			type: 'page',
			tabId: 10,
			attached: true,
			url: 'https://spa.example.com/app',
			title: 'App',
		})

		const guard = (activeGuard = createCdpGuard())
		expect(await guard.attachTab(10)).toEqual({
			success: true,
			attached: false,
			skipped: true,
			reason: 'already_attached_by_other',
		})
		expect(env.attachMock).not.toHaveBeenCalled()

		env.attachMock.mockRejectedValueOnce(new Error('Another debugger is already attached'))
		const errRes = await guard.attachTab(11)
		expect(errRes).toEqual({
			success: false,
			attached: false,
			error: 'Another debugger is already attached',
		})
		expect(guard.getAttachedTabIds()).toEqual([])
	})

	it('bounds stalled CDP commands (e.g., JS alert/confirm modal) in parallel without detaching the tab', async () => {
		const env = setupMockDebuggerEnv()
		vi.spyOn(console, 'warn').mockImplementation(() => {})
		env.sendCommandMock.mockImplementation(() => new Promise(() => {}))

		const guard = (activeGuard = createCdpGuard({ commandTimeoutMs: 60 }))
		const start = Date.now()
		const res = await guard.attachTab(10)

		expect(res).toEqual({ success: true, attached: true })
		expect(env.sendCommandMock).toHaveBeenCalledTimes(2)
		expect(Date.now() - start).toBeLessThan(110)
		expect(env.detachMock).not.toHaveBeenCalled()
		expect(guard.getAttachedTabIds()).toEqual([10])
	})

	it('re-applies CDP emulation after navigation completes and detaches if navigated to chrome://', async () => {
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard())

		await guard.attachTab(10)
		env.sendCommandMock.mockClear()

		for (const fn of env.tabUpdatedListeners) {
			fn(10, { status: 'loading' }, { id: 10, url: 'https://spa.example.com/next' })
		}
		expect(env.sendCommandMock).not.toHaveBeenCalled()

		for (const fn of env.tabUpdatedListeners) {
			fn(10, { status: 'complete' }, { id: 10, url: 'https://spa.example.com/next' })
		}
		await new Promise((r) => setTimeout(r, 15))
		expect(env.sendCommandMock).toHaveBeenCalledWith(
			{ tabId: 10 },
			'Emulation.setFocusEmulationEnabled',
			{ enabled: true }
		)
		expect(env.sendCommandMock).toHaveBeenCalledWith({ tabId: 10 }, 'Page.setWebLifecycleState', {
			state: 'active',
		})

		// Navigating to non-debuggable URL triggers detach
		for (const fn of env.tabUpdatedListeners) {
			fn(10, { status: 'complete', url: 'chrome://settings' }, { id: 10, url: 'chrome://settings' })
		}
		await new Promise((r) => setTimeout(r, 15))
		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 10 })
		expect(guard.getAttachedTabIds()).toEqual([])
	})

	it('trips circuit breaker on canceled_by_user until detachAll resets task state', async () => {
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard())

		await guard.attachTab(10)
		expect(guard.getAttachedTabIds()).toEqual([10])

		// Simulate user clicking Cancel on Chrome debugging banner
		for (const fn of env.detachListeners) {
			fn({ tabId: 10 }, 'canceled_by_user')
		}
		expect(guard.getAttachedTabIds()).toEqual([])

		// Subsequent attach in the same task skips without re-showing banner
		env.attachMock.mockClear()
		expect(await guard.attachTab(11)).toEqual({
			success: true,
			attached: false,
			skipped: true,
			reason: 'canceled_by_user',
		})
		expect(env.attachMock).not.toHaveBeenCalled()

		// End of task resets cancel state
		await guard.detachAll()
		expect(await guard.attachTab(11)).toEqual({ success: true, attached: true })
		expect(env.attachMock).toHaveBeenCalledTimes(1)
	})

	it('immediately detaches if detachAll runs while chrome.debugger.attach is still in flight', async () => {
		const env = setupMockDebuggerEnv()
		let resolveAttach!: () => void
		env.attachMock.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveAttach = resolve
				})
		)

		const guard = (activeGuard = createCdpGuard())
		const attachPromise = guard.attachTab(10)
		await new Promise((r) => setTimeout(r, 10))

		await guard.detachAll()
		resolveAttach()

		const res = await attachPromise
		expect(res).toEqual({
			success: true,
			attached: false,
			skipped: true,
			reason: 'detached_during_attach',
		})
		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 10 })
		expect(guard.getAttachedTabIds()).toEqual([])
	})

	it('orphan watchdog detaches tabs when agent stops or heartbeat goes stale', async () => {
		vi.useFakeTimers()
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard({
			orphanCheckIntervalMs: 100,
			heartbeatStaleMs: 300,
		}))

		await guard.attachTab(10)
		expect(guard.getAttachedTabIds()).toEqual([10])

		// Simulate Side Panel closing without onTaskEnd -> heartbeat stops updating and becomes stale
		env.storageData.agentHeartbeat = Date.now() - 1_000
		await vi.advanceTimersByTimeAsync(400)

		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 10 })
		expect(guard.getAttachedTabIds()).toEqual([])
		expect(env.detachListeners.size).toBe(0)
	})

	it('attaches uncommitted newly created tab via pendingUrl and skips non-debuggable pendingUrl', async () => {
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard())

		expect(await guard.attachTab(12)).toEqual({ success: true, attached: true })
		expect(env.attachMock).toHaveBeenCalledWith({ tabId: 12 }, '1.3')

		expect(await guard.attachTab(23)).toEqual({
			success: true,
			attached: false,
			skipped: true,
			reason: 'url_not_debuggable',
		})
		expect(env.attachMock).toHaveBeenCalledTimes(1)
	})

	it('scoped detachAll([tabId]) does not cancel unrelated in-flight attach or reset userCanceled', async () => {
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard())

		await guard.attachTab(10)

		let resolveTab11Attach!: () => void
		env.attachMock.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveTab11Attach = resolve
				})
		)

		const tab11Promise = guard.attachTab(11)
		await new Promise((r) => setTimeout(r, 10))

		await guard.detachAll([10])
		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 10 })
		expect(guard.isAttached(10)).toBe(false)

		resolveTab11Attach()
		expect(await tab11Promise).toEqual({ success: true, attached: true })
		expect(guard.isAttached(11)).toBe(true)

		// Verify userCanceled is preserved by scoped detachAll([11]) and only reset by full detachAll()
		for (const fn of env.detachListeners) {
			fn({ tabId: 11 }, 'canceled_by_user')
		}
		await guard.detachAll([11])
		expect(await guard.attachTab(12)).toMatchObject({
			success: true,
			attached: false,
			skipped: true,
			reason: 'canceled_by_user',
		})

		await guard.detachAll()
		expect(await guard.attachTab(12)).toEqual({ success: true, attached: true })
	})

	it('keeps CDP attached while keep-alive port is connected even with stale heartbeat, unless isAgentRunning is false', async () => {
		vi.useFakeTimers()
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard({
			orphanCheckIntervalMs: 100,
			heartbeatStaleMs: 300,
		}))

		await guard.attachTab(10)
		env.simulatePortConnect()
		env.storageData.agentHeartbeat = Date.now() - 120_000

		await vi.advanceTimersByTimeAsync(1_000)
		expect(env.detachMock).not.toHaveBeenCalled()
		expect(guard.getAttachedTabIds()).toEqual([10])

		// Explicit stop still triggers immediate cleanup on next watchdog tick
		env.storageData.isAgentRunning = false
		await vi.advanceTimersByTimeAsync(150)
		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 10 })
		expect(guard.getAttachedTabIds()).toEqual([])
	})

	it('detaches after portDisconnectGraceMs if port drops without reconnect, and survives rapid reconnect', async () => {
		vi.useFakeTimers()
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard({
			orphanCheckIntervalMs: 10_000,
			heartbeatStaleMs: 90_000,
			portDisconnectGraceMs: 200,
		}))

		await guard.attachTab(10)
		const port1 = env.simulatePortConnect()

		// Simulate MV3 5-minute port recycle: disconnect + immediate reconnect inside grace window
		port1.triggerDisconnect()
		await vi.advanceTimersByTimeAsync(50)
		const port2 = env.simulatePortConnect()
		await vi.advanceTimersByTimeAsync(300)
		expect(env.detachMock).not.toHaveBeenCalled()
		expect(guard.getAttachedTabIds()).toEqual([10])

		// Simulate Side Panel closing abruptly: disconnect without reconnect
		port2.triggerDisconnect()
		await vi.advanceTimersByTimeAsync(199)
		expect(env.detachMock).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(2)
		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 10 })
		expect(guard.getAttachedTabIds()).toEqual([])
	})

	it('touchActivity keeps fallback watchdog alive when no port is connected', async () => {
		vi.useFakeTimers()
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard({
			orphanCheckIntervalMs: 100,
			heartbeatStaleMs: 300,
		}))

		await guard.attachTab(10)
		env.storageData.agentHeartbeat = Date.now() - 10_000

		await vi.advanceTimersByTimeAsync(200)
		guard.touchActivity()
		await vi.advanceTimersByTimeAsync(200)
		expect(env.detachMock).not.toHaveBeenCalled()
		expect(guard.getAttachedTabIds()).toEqual([10])

		// Once touchActivity stops for > heartbeatStaleMs, watchdog detaches
		await vi.advanceTimersByTimeAsync(200)
		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 10 })
		expect(guard.getAttachedTabIds()).toEqual([])
	})

	it('posts idle and disconnects active ports on external tab close so re-attaching establishes a fresh port', async () => {
		vi.useFakeTimers()
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard({
			orphanCheckIntervalMs: 10_000,
			heartbeatStaleMs: 90_000,
			portDisconnectGraceMs: 200,
		}))

		await guard.attachTab(10)
		const port1 = env.simulatePortConnect()

		// External tab close drops attachedTabIds to 0 -> stopWatchers notifies idle and disconnects
		for (const fn of [...env.tabRemovedListeners]) {
			fn(10)
		}
		expect(port1.postMessage).toHaveBeenCalledWith({ type: 'idle' })
		expect(port1.disconnect).toHaveBeenCalledTimes(1)
		expect(guard.getAttachedTabIds()).toEqual([])

		// Re-attaching a new tab + connecting fresh port preserves portDisconnectGraceMs cleanup
		await guard.attachTab(11)
		const port2 = env.simulatePortConnect()
		port2.triggerDisconnect()
		await vi.advanceTimersByTimeAsync(210)

		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 11 })
		expect(guard.getAttachedTabIds()).toEqual([])
	})

	it('detaches proactively in onTabUpdated when pendingUrl navigates to a non-debuggable URL', async () => {
		const env = setupMockDebuggerEnv()
		const guard = (activeGuard = createCdpGuard())

		await guard.attachTab(10)
		expect(guard.isAttached(10)).toBe(true)

		for (const fn of [...env.tabUpdatedListeners]) {
			fn(10, { status: 'loading' }, { id: 10, url: '', pendingUrl: 'chrome://settings' })
		}
		await new Promise((r) => setTimeout(r, 15))

		expect(env.detachMock).toHaveBeenCalledWith({ tabId: 10 })
		expect(guard.isAttached(10)).toBe(false)
	})
})
