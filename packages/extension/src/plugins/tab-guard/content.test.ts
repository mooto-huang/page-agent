// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	initTabGuardMaskSync,
	runGuardedPageAction,
	setTabGuardContentConfigForTest,
} from './content'
import { TAB_GUARD_STORAGE_KEY } from './storage'

function setDocumentHidden(hidden: boolean) {
	Object.defineProperty(document, 'hidden', {
		configurable: true,
		get: () => hidden,
	})
}

describe('tab-guard content', () => {
	const originalChrome = globalThis.chrome
	const originalHiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
	const originalScrollBy = Reflect.get(Element.prototype, 'scrollBy')
	const originalSetTimeout = globalThis.setTimeout
	const originalClearTimeout = globalThis.clearTimeout

	let cleanupMaskSync: (() => void) | null = null

	beforeEach(() => {
		vi.restoreAllMocks()
		setTabGuardContentConfigForTest({
			enabled: true,
			tabExecutionMode: 'background',
			autoWakeStalledTab: true,
		})
		setDocumentHidden(false)
	})

	afterEach(() => {
		cleanupMaskSync?.()
		cleanupMaskSync = null
		globalThis.setTimeout = originalSetTimeout
		globalThis.clearTimeout = originalClearTimeout
		Element.prototype.scrollBy = originalScrollBy
		if (originalHiddenDescriptor) {
			Object.defineProperty(document, 'hidden', originalHiddenDescriptor)
		} else {
			delete (document as any).hidden
		}
		if (originalChrome === undefined) {
			delete (globalThis as any).chrome
		} else {
			vi.stubGlobal('chrome', originalChrome)
		}
	})

	it('accelerates short timers via MessageChannel and rewrites smooth scroll when hidden', async () => {
		setDocumentHidden(true)

		const scrollSpy = vi.fn()
		Element.prototype.scrollBy = scrollSpy

		const realTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
		const preActionSetTimeout = globalThis.setTimeout
		const preActionClearTimeout = globalThis.clearTimeout

		let shortRan = false
		let cancelledRan = false
		let longRan = false

		await runGuardedPageAction(async () => {
			await new Promise<void>((resolve) => {
				setTimeout(() => {
					shortRan = true
					resolve()
				}, 300)
			})

			const cancelledId = setTimeout(() => {
				cancelledRan = true
			}, 200)
			clearTimeout(cancelledId)

			const longId = setTimeout(() => {
				longRan = true
			}, 2000)
			clearTimeout(longId)

			// Yield a macrotask so any uncancelled synthetic timer would have fired.
			await new Promise<void>((resolve) => {
				const ch = new MessageChannel()
				ch.port1.onmessage = () => {
					ch.port1.close()
					ch.port2.close()
					resolve()
				}
				ch.port2.postMessage(null)
			})

			const div = document.createElement('div')
			div.scrollBy({ top: 120, behavior: 'smooth' })
		})

		expect(shortRan).toBe(true)
		expect(cancelledRan).toBe(false)
		expect(longRan).toBe(false)

		// Short delays (300, 200) bypassed real setTimeout; only 2000ms delegated to it.
		expect(realTimeoutSpy).toHaveBeenCalledTimes(1)
		expect(realTimeoutSpy.mock.calls[0]?.[1]).toBe(2000)

		expect(scrollSpy).toHaveBeenCalledWith({ top: 120, behavior: 'instant' })

		// Globals must be restored on exit.
		expect(globalThis.setTimeout).toBe(preActionSetTimeout)
		expect(globalThis.clearTimeout).toBe(preActionClearTimeout)
		expect(Reflect.get(Element.prototype, 'scrollBy')).toBe(scrollSpy)
	})

	it('leaves timers and smooth scroll untouched when visible or disabled', async () => {
		const scrollSpy = vi.fn()
		Element.prototype.scrollBy = scrollSpy

		// Visible tab
		setDocumentHidden(false)
		const preSetTimeout = globalThis.setTimeout
		await runGuardedPageAction(async () => {
			expect(globalThis.setTimeout).toBe(preSetTimeout)
			const div = document.createElement('div')
			div.scrollBy({ top: 50, behavior: 'smooth' })
		})
		expect(scrollSpy).toHaveBeenCalledWith({ top: 50, behavior: 'smooth' })

		// Hidden tab but plugin disabled
		setDocumentHidden(true)
		setTabGuardContentConfigForTest({ enabled: false })
		await runGuardedPageAction(async () => {
			expect(globalThis.setTimeout).toBe(preSetTimeout)
			const div = document.createElement('div')
			div.scrollBy({ top: 60, behavior: 'smooth' })
		})
		expect(scrollSpy).toHaveBeenLastCalledWith({ top: 60, behavior: 'smooth' })
	})

	it('restores globals on rejection and nested scopes', async () => {
		setDocumentHidden(true)
		const preSetTimeout = globalThis.setTimeout

		await expect(
			runGuardedPageAction(async () => {
				expect(globalThis.setTimeout).not.toBe(preSetTimeout)
				await runGuardedPageAction(async () => {
					throw new Error('inner failure')
				})
			})
		).rejects.toThrow('inner failure')

		expect(globalThis.setTimeout).toBe(preSetTimeout)
	})

	it('suppresses mask while hidden and toggles mask cleanly on visibility and storage events', async () => {
		let storageData: Record<string, any> = {
			agentHeartbeat: Date.now(),
			isAgentRunning: true,
			currentTabId: 10,
			[TAB_GUARD_STORAGE_KEY]: {
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
			},
		}
		const storageListeners = new Set<(changes: any, area: string) => void>()
		const addListener = vi.fn((fn: any) => storageListeners.add(fn))
		const removeListener = vi.fn((fn: any) => storageListeners.delete(fn))
		const storageGet = vi.fn(async (keys: string | string[]) => {
			if (typeof keys === 'string') {
				return { [keys]: storageData[keys] }
			}
			const out: Record<string, any> = {}
			for (const k of keys) out[k] = storageData[k]
			return out
		})

		const runtimeObj: { id?: string } = { id: 'ext-id' }
		vi.stubGlobal('chrome', {
			runtime: runtimeObj,
			storage: {
				local: {
					get: storageGet,
				},
				onChanged: {
					addListener,
					removeListener,
				},
			},
		})

		const pcMock = {
			initMask: vi.fn(),
			showMask: vi.fn(async () => {}),
			hideMask: vi.fn(async () => {}),
			cleanUpHighlights: vi.fn(async () => {}),
			dispose: vi.fn(),
		}
		let pcCreated = false
		const getPC = vi.fn(() => {
			pcCreated = true
			return pcMock
		})
		const getExistingPC = vi.fn(() => (pcCreated ? pcMock : null))
		const disposePC = vi.fn(() => {
			pcMock.dispose()
			pcCreated = false
		})

		setDocumentHidden(true)
		cleanupMaskSync = initTabGuardMaskSync({
			getPC,
			getExistingPC,
			disposePC,
			myTabIdPromise: Promise.resolve(10),
		})

		// Only a single storage listener must be registered (no duplicate subscription).
		expect(addListener).toHaveBeenCalledTimes(1)

		// Let initial async load + syncMask settle.
		await new Promise((r) => originalSetTimeout(r, 20))
		expect(getPC).not.toHaveBeenCalled()
		expect(pcMock.showMask).not.toHaveBeenCalled()

		// Tab becomes visible -> mask initializes and shows.
		setDocumentHidden(false)
		document.dispatchEvent(new Event('visibilitychange'))
		await new Promise((r) => originalSetTimeout(r, 20))

		expect(pcMock.initMask).toHaveBeenCalledTimes(1)
		expect(pcMock.showMask).toHaveBeenCalledTimes(1)

		// Tab goes back to background while still running on this tab -> hide mask, keep highlights!
		setDocumentHidden(true)
		document.dispatchEvent(new Event('visibilitychange'))
		await new Promise((r) => originalSetTimeout(r, 20))

		expect(pcMock.hideMask).toHaveBeenCalled()
		expect(pcMock.cleanUpHighlights).not.toHaveBeenCalled()

		// Updating TAB_GUARD_STORAGE_KEY must trigger syncMask only once.
		const getsBeforeConfigChange = storageGet.mock.calls.length
		for (const listener of storageListeners) {
			listener(
				{
					[TAB_GUARD_STORAGE_KEY]: {
						newValue: {
							enabled: false,
							tabExecutionMode: 'background',
							autoWakeStalledTab: true,
						},
					},
				},
				'local'
			)
		}
		await new Promise((r) => originalSetTimeout(r, 20))
		// loadTabGuardConfig was not called again, only syncMask -> +1 chrome.storage.local.get
		expect(storageGet.mock.calls.length - getsBeforeConfigChange).toBe(1)

		// Agent finishes -> cleanUpHighlights and disposePC are called.
		storageData = { ...storageData, isAgentRunning: false }
		for (const listener of storageListeners) {
			listener({ isAgentRunning: { oldValue: true, newValue: false } }, 'local')
		}
		await new Promise((r) => originalSetTimeout(r, 20))

		expect(pcMock.cleanUpHighlights).toHaveBeenCalledTimes(1)
		expect(disposePC).toHaveBeenCalledTimes(1)

		// Extension context invalidated -> detaches listeners, disposes PC, and stops touching storage.
		runtimeObj.id = undefined
		const getsBeforeInvalidation = storageGet.mock.calls.length
		document.dispatchEvent(new Event('visibilitychange'))
		await new Promise((r) => originalSetTimeout(r, 20))

		expect(removeListener).toHaveBeenCalledTimes(1)
		expect(disposePC).toHaveBeenCalledTimes(2)
		expect(storageListeners.size).toBe(0)

		document.dispatchEvent(new Event('visibilitychange'))
		await new Promise((r) => originalSetTimeout(r, 20))
		expect(storageGet.mock.calls.length).toBe(getsBeforeInvalidation)
	})

	it('does not schedule expiryTimer if tab hides while async showMask is in flight', async () => {
		const storageData: Record<string, any> = {
			agentHeartbeat: Date.now(),
			isAgentRunning: true,
			currentTabId: 10,
			[TAB_GUARD_STORAGE_KEY]: {
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
			},
		}
		vi.stubGlobal('chrome', {
			runtime: { id: 'ext-id' },
			storage: {
				local: {
					get: vi.fn(async (keys: string | string[]) => {
						if (typeof keys === 'string') return { [keys]: storageData[keys] }
						const out: Record<string, any> = {}
						for (const k of keys) out[k] = storageData[k]
						return out
					}),
				},
				onChanged: {
					addListener: vi.fn(),
					removeListener: vi.fn(),
				},
			},
		})

		let resolveShowMask!: () => void
		const pcMock = {
			initMask: vi.fn(),
			showMask: vi.fn(
				() =>
					new Promise<void>((resolve) => {
						resolveShowMask = resolve
					})
			),
			hideMask: vi.fn(async () => {}),
			cleanUpHighlights: vi.fn(async () => {}),
			dispose: vi.fn(),
		}

		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
		setDocumentHidden(false)
		cleanupMaskSync = initTabGuardMaskSync({
			getPC: () => pcMock,
			getExistingPC: () => pcMock,
			disposePC: vi.fn(),
			myTabIdPromise: Promise.resolve(10),
		})

		await new Promise((r) => originalSetTimeout(r, 20))
		expect(pcMock.showMask).toHaveBeenCalledTimes(1)

		// Tab becomes hidden while showMask() promise is still pending
		setDocumentHidden(true)
		document.dispatchEvent(new Event('visibilitychange'))
		await new Promise((r) => originalSetTimeout(r, 20))
		expect(pcMock.hideMask).toHaveBeenCalled()

		// Now resolve the stale showMask(); it must not re-arm the 2_500ms expiry timer.
		setTimeoutSpy.mockClear()
		resolveShowMask()
		await new Promise((r) => originalSetTimeout(r, 20))

		const armedExpiryTimers = setTimeoutSpy.mock.calls.filter((call) => call[1] === 2_500)
		expect(armedExpiryTimers).toHaveLength(0)
	})
})
