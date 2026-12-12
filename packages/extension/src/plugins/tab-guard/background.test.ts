import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { handleTabGuardMessage } from './background'
import { defaultCdpGuard } from './cdp'
import type { TabGuardAction } from './storage'

async function dispatch(
	action: TabGuardAction,
	payload?: any
): Promise<{ response: any; asyncResult: boolean }> {
	let asyncResult = false
	const response = await new Promise<any>((resolve) => {
		const ret = handleTabGuardMessage(
			{ type: 'TAB_GUARD', action, payload },
			{} as chrome.runtime.MessageSender,
			(res) => resolve(res)
		)
		asyncResult = ret === true
	})
	return { response, asyncResult }
}

describe('tab-guard background', () => {
	const originalChrome = globalThis.chrome

	beforeEach(() => {
		vi.restoreAllMocks()
	})

	afterEach(() => {
		defaultCdpGuard.dispose()
		if (originalChrome === undefined) {
			delete (globalThis as any).chrome
		} else {
			vi.stubGlobal('chrome', originalChrome)
		}
	})

	it('open_new_window defaults focused to false and honors explicit focused: true', async () => {
		const createWin = vi
			.fn()
			.mockResolvedValueOnce({ id: 500, tabs: [{ id: 10 }] })
			.mockResolvedValueOnce({ id: 501, tabs: [{ id: 11 }] })
			.mockRejectedValueOnce(new Error('Window blocked'))

		vi.stubGlobal('chrome', {
			windows: { create: createWin },
		})

		const first = await dispatch('open_new_window', { url: 'about:blank' })
		expect(first.asyncResult).toBe(true)
		expect(first.response).toEqual({ success: true, windowId: 500, tabId: 10 })
		expect(createWin).toHaveBeenNthCalledWith(1, {
			url: 'about:blank',
			focused: false,
			type: 'normal',
		})

		const second = await dispatch('open_new_window', { url: 'https://a.test', focused: true })
		expect(second.response).toEqual({ success: true, windowId: 501, tabId: 11 })
		expect(createWin).toHaveBeenNthCalledWith(2, {
			url: 'https://a.test',
			focused: true,
			type: 'normal',
		})

		const failed = await dispatch('open_new_window', {})
		expect(failed.response).toEqual({ success: false, error: 'Window blocked' })
	})

	it('check_window reports whether a window exists', async () => {
		const getWin = vi
			.fn()
			.mockResolvedValueOnce({ id: 500 })
			.mockRejectedValueOnce(new Error('No window with id: 999.'))

		vi.stubGlobal('chrome', {
			windows: { get: getWin },
		})

		expect((await dispatch('check_window', { windowId: 500 })).response).toEqual({
			success: true,
			exists: true,
		})
		expect((await dispatch('check_window', { windowId: 999 })).response).toEqual({
			success: true,
			exists: false,
		})
	})

	it('activate_tab supports false, if-minimized, and true focusWindow modes', async () => {
		let winState: 'normal' | 'minimized' = 'normal'
		const updateTab = vi.fn(async () => ({}))
		const updateWin = vi.fn(async () => ({}))
		const queryTabs = vi.fn(async () => [{ id: 1, active: true, windowId: 10 }])

		vi.stubGlobal('chrome', {
			tabs: {
				get: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 10 })),
				query: queryTabs,
				update: updateTab,
			},
			windows: {
				get: vi.fn(async () => ({ id: 10, state: winState })),
				update: updateWin,
			},
		})

		// focusWindow: false -> activates tab only, does not touch window
		const resFalse = await dispatch('activate_tab', { tabId: 2, focusWindow: false })
		expect(resFalse.response).toEqual({
			success: true,
			previousActiveTabId: 1,
			windowId: 10,
		})
		expect(updateTab).toHaveBeenCalledWith(2, { active: true })
		expect(updateWin).not.toHaveBeenCalled()

		// focusWindow: 'if-minimized' on normal window -> does NOT steal OS focus
		winState = 'normal'
		await dispatch('activate_tab', { tabId: 2, focusWindow: 'if-minimized' })
		expect(updateWin).not.toHaveBeenCalled()

		// focusWindow: 'if-minimized' on minimized window -> unminimizes window
		winState = 'minimized'
		await dispatch('activate_tab', { tabId: 2, focusWindow: 'if-minimized' })
		expect(updateWin).toHaveBeenLastCalledWith(10, { state: 'normal', focused: true })

		// focusWindow: true on normal window -> focuses window
		updateWin.mockClear()
		winState = 'normal'
		const resSame = await dispatch('activate_tab', { tabId: 1, focusWindow: true })
		expect(resSame.response.previousActiveTabId).toBeNull()
		expect(updateWin).toHaveBeenLastCalledWith(10, { focused: true })
	})

	it('handles get_tab_state, set_auto_discardable, close_tab, and unknown actions', async () => {
		const updateTab = vi.fn(async () => ({}))
		const removeTab = vi.fn(async () => {})
		const getTab = vi
			.fn()
			.mockResolvedValueOnce({
				id: 5,
				active: false,
				frozen: true,
				discarded: false,
				status: 'complete',
				windowId: 10,
			})
			.mockRejectedValueOnce(new Error('No tab with id: 99'))

		vi.stubGlobal('chrome', {
			tabs: {
				get: getTab,
				update: updateTab,
				remove: removeTab,
			},
		})

		const existing = await dispatch('get_tab_state', { tabId: 5 })
		expect(existing.response).toEqual({
			success: true,
			state: {
				exists: true,
				active: false,
				frozen: true,
				discarded: false,
				status: 'complete',
				windowId: 10,
				cdpAttached: false,
			},
		})

		const missing = await dispatch('get_tab_state', { tabId: 99 })
		expect(missing.response).toEqual({
			success: true,
			state: {
				exists: false,
				active: false,
				frozen: false,
				discarded: false,
				cdpAttached: false,
			},
		})

		const protect = await dispatch('set_auto_discardable', { tabId: 5, autoDiscardable: false })
		expect(protect.response).toEqual({ success: true })
		expect(updateTab).toHaveBeenCalledWith(5, { autoDiscardable: false })

		const closed = await dispatch('close_tab', { tabId: 5 })
		expect(closed.response).toEqual({ success: true })
		expect(removeTab).toHaveBeenCalledWith(5)

		const unknown = await dispatch('non_existent' as TabGuardAction)
		expect(unknown.asyncResult).toBe(false)
		expect(unknown.response.success).toBe(false)
		expect(unknown.response.error).toContain('Unknown TAB_GUARD action')
	})

	it('routes cdp_attach, cdp_detach, and cdp_detach_all through defaultCdpGuard', async () => {
		const attach = vi.fn(async () => {})
		const detach = vi.fn(async () => {})
		const sendCommand = vi.fn(async () => ({}))

		vi.stubGlobal('chrome', {
			runtime: { id: 'ext-id' },
			storage: {
				local: {
					get: vi.fn(async () => ({ isAgentRunning: true, agentHeartbeat: Date.now() })),
				},
			},
			tabs: {
				get: vi.fn(async (tabId: number) => ({ id: tabId, url: 'https://app.example.com' })),
				onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
				onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
			},
			debugger: {
				attach,
				detach,
				sendCommand,
				getTargets: vi.fn(async () => []),
				onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
			},
		})

		const attachRes = await dispatch('cdp_attach', { tabId: 42 })
		expect(attachRes.asyncResult).toBe(true)
		expect(attachRes.response).toEqual({ success: true, attached: true })
		expect(attach).toHaveBeenCalledWith({ tabId: 42 }, '1.3')

		const detachRes = await dispatch('cdp_detach', { tabId: 42 })
		expect(detachRes.response).toEqual({ success: true })
		expect(detach).toHaveBeenCalledWith({ tabId: 42 })

		// Re-attach then test cdp_detach_all
		await dispatch('cdp_attach', { tabId: 43 })
		const detachAllRes = await dispatch('cdp_detach_all')
		expect(detachAllRes.response).toEqual({ success: true })
		expect(detach).toHaveBeenCalledWith({ tabId: 43 })
	})

	it('reports windowFocused and live cdpAttached status in get_tab_state', async () => {
		let currentWindow = { id: 77, focused: true, state: 'normal' }

		vi.stubGlobal('chrome', {
			runtime: { id: 'ext-id' },
			storage: {
				local: {
					get: vi.fn(async () => ({ isAgentRunning: true, agentHeartbeat: Date.now() })),
				},
			},
			tabs: {
				get: vi.fn(async (tabId: number) => ({
					id: tabId,
					url: 'https://erp.example.com',
					active: true,
					discarded: false,
					status: 'complete',
					windowId: 77,
				})),
				onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
				onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
			},
			windows: {
				get: vi.fn(async () => currentWindow),
			},
			debugger: {
				attach: vi.fn(async () => {}),
				detach: vi.fn(async () => {}),
				sendCommand: vi.fn(async () => ({})),
				getTargets: vi.fn(async () => []),
				onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
			},
		})

		await dispatch('cdp_attach', { tabId: 55 })

		const focusedRes = await dispatch('get_tab_state', { tabId: 55 })
		expect(focusedRes.response).toEqual({
			success: true,
			state: {
				exists: true,
				active: true,
				frozen: false,
				discarded: false,
				status: 'complete',
				windowId: 77,
				windowFocused: true,
				cdpAttached: true,
			},
		})

		currentWindow = { id: 77, focused: false, state: 'normal' }
		const blurredRes = await dispatch('get_tab_state', { tabId: 55 })
		expect(blurredRes.response.state.windowFocused).toBe(false)

		currentWindow = { id: 77, focused: true, state: 'minimized' }
		const minimizedRes = await dispatch('get_tab_state', { tabId: 55 })
		expect(minimizedRes.response.state.windowFocused).toBe(false)
	})
})
