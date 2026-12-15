import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	DEFAULT_PLAN_MODE_CONFIG,
	PLAN_MODE_LIMITS,
	PLAN_MODE_STORAGE_KEY,
	loadPlanModeConfig,
	normalizePlanModeConfig,
	savePlanModeConfig,
	subscribePlanModeConfig,
} from './storage'

describe('plan-mode storage', () => {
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

	it('normalizes missing, invalid, and out-of-range inputs to safe bounded values', () => {
		expect(normalizePlanModeConfig(undefined)).toEqual(DEFAULT_PLAN_MODE_CONFIG)
		expect(normalizePlanModeConfig(null)).toEqual(DEFAULT_PLAN_MODE_CONFIG)
		expect(normalizePlanModeConfig('invalid')).toEqual(DEFAULT_PLAN_MODE_CONFIG)

		expect(
			normalizePlanModeConfig({
				enabled: 'yes',
				plannerMaxSteps: Number.NaN,
				subtaskMaxSteps: Number.POSITIVE_INFINITY,
				allowDirectDomActionsInPlanner: 1,
			})
		).toEqual(DEFAULT_PLAN_MODE_CONFIG)

		expect(
			normalizePlanModeConfig({
				enabled: true,
				plannerMaxSteps: 1,
				subtaskMaxSteps: 999,
				allowDirectDomActionsInPlanner: true,
			})
		).toEqual({
			enabled: true,
			plannerMaxSteps: PLAN_MODE_LIMITS.plannerMaxSteps.min,
			subtaskMaxSteps: PLAN_MODE_LIMITS.subtaskMaxSteps.max,
			allowDirectDomActionsInPlanner: true,
		})

		expect(
			normalizePlanModeConfig({
				enabled: true,
				plannerMaxSteps: 80.6,
				subtaskMaxSteps: 12.2,
				allowDirectDomActionsInPlanner: false,
			})
		).toEqual({
			enabled: true,
			plannerMaxSteps: 81,
			subtaskMaxSteps: 12,
			allowDirectDomActionsInPlanner: false,
		})
	})

	it('serializes concurrent savePlanModeConfig calls without dropping earlier patches', async () => {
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

		const p1 = savePlanModeConfig({ enabled: true, plannerMaxSteps: 150 })
		const p2 = savePlanModeConfig({
			subtaskMaxSteps: 18,
			allowDirectDomActionsInPlanner: true,
		})

		const [res1, res2] = await Promise.all([p1, p2])

		expect(res1).toEqual({
			enabled: true,
			plannerMaxSteps: 150,
			subtaskMaxSteps: 25,
			allowDirectDomActionsInPlanner: false,
		})
		expect(res2).toEqual({
			enabled: true,
			plannerMaxSteps: 150,
			subtaskMaxSteps: 18,
			allowDirectDomActionsInPlanner: true,
		})
		expect(stored[PLAN_MODE_STORAGE_KEY]).toEqual(res2)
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

		await expect(savePlanModeConfig({ enabled: true })).rejects.toThrow('QuotaExceeded')
		const recovered = await savePlanModeConfig({ plannerMaxSteps: 200 })

		expect(recovered).toEqual({
			enabled: false,
			plannerMaxSteps: 200,
			subtaskMaxSteps: 25,
			allowDirectDomActionsInPlanner: false,
		})
	})

	it('falls back safely when chrome is unavailable or storage throws, and filters storage changes', async () => {
		delete (globalThis as any).chrome
		expect(await loadPlanModeConfig()).toEqual(DEFAULT_PLAN_MODE_CONFIG)
		const unsubNoChrome = subscribePlanModeConfig(() => {})
		unsubNoChrome()

		const listeners = new Set<(changes: Record<string, any>, area: string) => void>()

		vi.stubGlobal('chrome', {
			runtime: { id: undefined },
			storage: {
				local: {
					get: vi.fn(async () => {
						throw new Error('Extension context invalidated.')
					}),
				},
				onChanged: {
					addListener: vi.fn((fn: any) => listeners.add(fn)),
					removeListener: vi.fn((fn: any) => listeners.delete(fn)),
				},
			},
		})

		expect(await loadPlanModeConfig()).toEqual(DEFAULT_PLAN_MODE_CONFIG)
		const unsubDead = subscribePlanModeConfig(() => {})
		unsubDead()
		expect(listeners.size).toBe(0)

		vi.stubGlobal('chrome', {
			runtime: { id: 'ext-id' },
			storage: {
				local: {
					get: vi.fn(async () => {
						throw new Error('Transient read error')
					}),
				},
				onChanged: {
					addListener: vi.fn((fn: any) => listeners.add(fn)),
					removeListener: vi.fn((fn: any) => listeners.delete(fn)),
				},
			},
		})

		expect(await loadPlanModeConfig()).toEqual(DEFAULT_PLAN_MODE_CONFIG)

		const onUpdate = vi.fn()
		const unsub = subscribePlanModeConfig(onUpdate)

		for (const fn of listeners) {
			fn({ [PLAN_MODE_STORAGE_KEY]: { newValue: { enabled: true } } }, 'sync')
			fn({ unrelatedKey: { newValue: 123 } }, 'local')
		}
		expect(onUpdate).not.toHaveBeenCalled()

		for (const fn of listeners) {
			fn(
				{ [PLAN_MODE_STORAGE_KEY]: { newValue: { enabled: true, plannerMaxSteps: 600 } } },
				'local'
			)
		}
		expect(onUpdate).toHaveBeenCalledWith({
			enabled: true,
			plannerMaxSteps: 500,
			subtaskMaxSteps: 25,
			allowDirectDomActionsInPlanner: false,
		})

		unsub()
		expect(listeners.size).toBe(0)
	})
})
