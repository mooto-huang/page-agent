import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	DEFAULT_TAB_GUARD_CONFIG,
	TAB_GUARD_STORAGE_KEY,
	isCdpDebuggerSupported,
	loadTabGuardConfig,
	normalizeTabGuardConfig,
	saveTabGuardConfig,
	subscribeTabGuardConfig,
} from './storage'

describe('tab-guard storage', () => {
	const originalChrome = globalThis.chrome

	beforeEach(() => {
		vi.restoreAllMocks()
	})

	afterEach(() => {
		if (originalChrome === undefined) {
			delete (globalThis as any).chrome
		} else {
			vi.stubGlobal('chrome', originalChrome)
		}
	})

	it('normalizes invalid and partial config inputs to safe defaults', () => {
		expect(normalizeTabGuardConfig(undefined)).toEqual(DEFAULT_TAB_GUARD_CONFIG)
		expect(normalizeTabGuardConfig(null)).toEqual(DEFAULT_TAB_GUARD_CONFIG)
		expect(normalizeTabGuardConfig('invalid')).toEqual(DEFAULT_TAB_GUARD_CONFIG)

		expect(
			normalizeTabGuardConfig({
				enabled: false,
				tabExecutionMode: 'invalid-mode',
				autoWakeStalledTab: 'yes',
				cdpKeepAlive: 'true',
			})
		).toEqual({
			enabled: false,
			tabExecutionMode: 'background',
			autoWakeStalledTab: true,
			cdpKeepAlive: false,
		})

		expect(
			normalizeTabGuardConfig({
				enabled: true,
				tabExecutionMode: 'window',
				autoWakeStalledTab: false,
				cdpKeepAlive: true,
			})
		).toEqual({
			enabled: true,
			tabExecutionMode: 'window',
			autoWakeStalledTab: false,
			cdpKeepAlive: true,
		})
	})

	it('serializes concurrent saveTabGuardConfig calls without dropping earlier patches', async () => {
		let stored: Record<string, unknown> = {}

		vi.stubGlobal('chrome', {
			runtime: { id: 'ext-id' },
			storage: {
				local: {
					get: vi.fn(async (key: string) => {
						await new Promise((r) => setTimeout(r, 15))
						return { [key]: stored[key] }
					}),
					set: vi.fn(async (patch: Record<string, unknown>) => {
						await new Promise((r) => setTimeout(r, 15))
						stored = { ...stored, ...patch }
					}),
				},
			},
		})

		const p1 = saveTabGuardConfig({ tabExecutionMode: 'window' })
		const p2 = saveTabGuardConfig({ autoWakeStalledTab: false, cdpKeepAlive: true })

		const [res1, res2] = await Promise.all([p1, p2])

		expect(res1).toEqual({
			enabled: true,
			tabExecutionMode: 'window',
			autoWakeStalledTab: true,
			cdpKeepAlive: false,
		})
		expect(res2).toEqual({
			enabled: true,
			tabExecutionMode: 'window',
			autoWakeStalledTab: false,
			cdpKeepAlive: true,
		})
		expect(stored[TAB_GUARD_STORAGE_KEY]).toEqual({
			enabled: true,
			tabExecutionMode: 'window',
			autoWakeStalledTab: false,
			cdpKeepAlive: true,
		})
	})

	it('recovers the save queue after a storage failure', async () => {
		let shouldFail = true
		let stored: Record<string, unknown> = {}

		vi.stubGlobal('chrome', {
			runtime: { id: 'ext-id' },
			storage: {
				local: {
					get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
					set: vi.fn(async (patch: Record<string, unknown>) => {
						if (shouldFail) {
							shouldFail = false
							throw new Error('QuotaExceeded')
						}
						stored = { ...stored, ...patch }
					}),
				},
			},
		})

		await expect(saveTabGuardConfig({ enabled: false })).rejects.toThrow('QuotaExceeded')
		const recovered = await saveTabGuardConfig({ tabExecutionMode: 'foreground' })

		expect(recovered).toEqual({
			enabled: true,
			tabExecutionMode: 'foreground',
			autoWakeStalledTab: true,
			cdpKeepAlive: false,
		})
	})

	it('falls back safely when extension context is invalidated and filters storage changes', async () => {
		const listeners = new Set<(changes: Record<string, any>, area: string) => void>()

		vi.stubGlobal('chrome', {
			runtime: { id: undefined },
			storage: {
				local: {
					get: vi.fn(async () => {
						throw new Error('Extension context invalidated.')
					}),
					set: vi.fn(async () => {
						throw new Error('Extension context invalidated.')
					}),
				},
				onChanged: {
					addListener: vi.fn((fn: any) => listeners.add(fn)),
					removeListener: vi.fn((fn: any) => listeners.delete(fn)),
				},
			},
		})

		expect(await loadTabGuardConfig()).toEqual(DEFAULT_TAB_GUARD_CONFIG)
		const unsubDead = subscribeTabGuardConfig(() => {})
		unsubDead()
		expect(listeners.size).toBe(0)

		// Valid context: only reacts to TAB_GUARD_STORAGE_KEY in 'local' area.
		vi.stubGlobal('chrome', {
			runtime: { id: 'ext-id' },
			storage: {
				onChanged: {
					addListener: vi.fn((fn: any) => listeners.add(fn)),
					removeListener: vi.fn((fn: any) => listeners.delete(fn)),
				},
			},
		})

		const onUpdate = vi.fn()
		const unsub = subscribeTabGuardConfig(onUpdate)

		for (const fn of listeners) {
			fn({ [TAB_GUARD_STORAGE_KEY]: { newValue: { enabled: false } } }, 'sync')
			fn({ unrelatedKey: { newValue: 123 } }, 'local')
		}
		expect(onUpdate).not.toHaveBeenCalled()

		for (const fn of listeners) {
			fn(
				{ [TAB_GUARD_STORAGE_KEY]: { newValue: { enabled: false, tabExecutionMode: 'window' } } },
				'local'
			)
		}
		expect(onUpdate).toHaveBeenCalledWith({
			enabled: false,
			tabExecutionMode: 'window',
			autoWakeStalledTab: true,
			cdpKeepAlive: false,
		})

		unsub()
		expect(listeners.size).toBe(0)
	})

	it('detects chrome.debugger availability safely via isCdpDebuggerSupported', () => {
		delete (globalThis as any).chrome
		expect(isCdpDebuggerSupported()).toBe(false)

		vi.stubGlobal('chrome', { runtime: { id: 'ext-id' } })
		expect(isCdpDebuggerSupported()).toBe(false)

		vi.stubGlobal('chrome', { runtime: { id: undefined }, debugger: {} })
		expect(isCdpDebuggerSupported()).toBe(false)

		vi.stubGlobal('chrome', { runtime: { id: 'ext-id' }, debugger: {} })
		expect(isCdpDebuggerSupported()).toBe(true)
	})
})
