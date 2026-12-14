import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RemotePageController } from '../../agent/RemotePageController'
import { TabsController } from '../../agent/TabsController'
import { createTabGuard } from './controller'
import {
	CDP_KEEPALIVE_PORT_NAME,
	type TabGuardAction,
	type TabGuardConfig,
	type TabStateInfo,
} from './storage'

interface FakeTab {
	id: number
	windowId: number
	url: string
	title: string
	status: 'loading' | 'complete' | 'unloaded'
	active: boolean
	pinned: boolean
	groupId: number
}

function setupMockChrome(initialTabs: FakeTab[], opts?: { failOpenNewTab?: boolean }) {
	let nextTabId = 100
	let nextWindowId = 500
	let failOpenNewTab = opts?.failOpenNewTab ?? false
	const tabs = new Map<number, FakeTab>(initialTabs.map((t) => [t.id, { ...t }]))
	const storageSet = vi.fn(async () => {})

	const mockChrome = {
		windows: {
			getCurrent: vi.fn(async () => ({ id: initialTabs[0]?.windowId ?? 1 })),
		},
		storage: {
			local: {
				set: storageSet,
				get: vi.fn(async () => ({})),
			},
		},
		runtime: {
			sendMessage: vi.fn(async (msg: any) => {
				if (msg.type !== 'TAB_CONTROL') return null
				const { action, payload } = msg
				switch (action) {
					case 'get_active_tab': {
						const active = [...tabs.values()].find(
							(t) => t.windowId === payload.windowId && t.active
						)
						return { success: true, tab: active }
					}
					case 'get_tab_info': {
						return tabs.get(payload.tabId) ?? {}
					}
					case 'get_window_tabs': {
						return {
							success: true,
							tabs: [...tabs.values()].filter((t) => t.windowId === payload.windowId),
						}
					}
					case 'open_new_tab': {
						if (failOpenNewTab) {
							return { success: false, error: 'Blocked by policy' }
						}
						const id = nextTabId++
						tabs.set(id, {
							id,
							windowId: payload.windowId,
							url: payload.url,
							title: 'New Page',
							status: 'complete',
							active: false,
							pinned: false,
							groupId: -1,
						})
						return { success: true, tabId: id }
					}
					case 'create_tab_group': {
						for (const id of payload.tabIds as number[]) {
							const t = tabs.get(id)
							if (t) t.groupId = 77
						}
						return { success: true, groupId: 77 }
					}
					case 'update_tab_group':
						return { success: true }
					case 'add_tab_to_group': {
						const t = tabs.get(payload.tabId)
						if (t) t.groupId = payload.groupId
						return { success: true }
					}
					case 'close_tab': {
						tabs.delete(payload.tabId)
						return { success: true }
					}
					default:
						return null
				}
			}),
		},
	}

	vi.stubGlobal('chrome', mockChrome)

	return {
		tabs,
		storageSet,
		setFailOpenNewTab: (fail: boolean) => {
			failOpenNewTab = fail
		},
		allocateWindowId: () => nextWindowId++,
		allocateTabId: () => nextTabId++,
	}
}

describe('tab-guard controller', () => {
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

	it('background mode protects tabs without activating them and restores autoDiscardable on cleanup', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const guardCalls: { action: TabGuardAction; payload: any }[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('test task')
		await tabs.openNewTab('https://b.test')

		expect(guardCalls.filter((c) => c.action === 'activate_tab')).toHaveLength(0)
		expect(guardCalls).toContainEqual({
			action: 'set_auto_discardable',
			payload: { tabId: 1, autoDiscardable: false },
		})
		expect(guardCalls).toContainEqual({
			action: 'set_auto_discardable',
			payload: { tabId: 100, autoDiscardable: false },
		})

		await guard.onTaskEnd()

		expect(guardCalls).toContainEqual({
			action: 'set_auto_discardable',
			payload: { tabId: 1, autoDiscardable: true },
		})
		expect(guardCalls).toContainEqual({
			action: 'set_auto_discardable',
			payload: { tabId: 100, autoDiscardable: true },
		})
	})

	it('foreground mode activates tabs when opening, switching, and syncing new tabs', async () => {
		const env = setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const guardCalls: { action: TabGuardAction; payload: any }[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'foreground',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('test task')
		await tabs.openNewTab('https://b.test')

		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 100, focusWindow: false },
		})

		// Simulate website opening a popup tab into the same tab group
		env.tabs.set(200, {
			id: 200,
			windowId: 10,
			url: 'https://popup.test',
			title: 'Popup',
			status: 'complete',
			active: false,
			pinned: false,
			groupId: 77,
		})
		await tabs.syncTabs()

		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 200, focusWindow: false },
		})
	})

	it('window mode lazily creates an unfocused window on first openNewTab and closes placeholder', async () => {
		const env = setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://origin.test',
				title: 'Origin',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const guardCalls: { action: TabGuardAction; payload: any }[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'window',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'open_new_window') {
					const windowId = env.allocateWindowId()
					const tabId = env.allocateTabId()
					env.tabs.set(tabId, {
						id: tabId,
						windowId,
						url: 'about:blank',
						title: 'about:blank',
						status: 'complete',
						active: true,
						pinned: false,
						groupId: -1,
					})
					return { success: true, windowId, tabId }
				}
				if (action === 'check_window') {
					const exists = [...env.tabs.values()].some((t) => t.windowId === payload.windowId)
					return { success: true, exists }
				}
				if (action === 'close_tab') {
					env.tabs.delete(payload.tabId)
					return { success: true }
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('dedicated task', { includeInitialTab: true })

		// Original window's active tab must not be tracked and window is not created eagerly.
		expect(tabs.currentTabId).toBeNull()
		expect(guardCalls.filter((c) => c.action === 'open_new_window')).toHaveLength(0)

		await tabs.openNewTab('https://target.test')

		expect(tabs.currentTabId).toBe(101)
		expect(guardCalls).toContainEqual({
			action: 'open_new_window',
			payload: { url: 'about:blank', focused: false },
		})
		// Initial about:blank tab (100) was closed once real tab opened
		expect(guardCalls).toContainEqual({
			action: 'close_tab',
			payload: { tabId: 100 },
		})
		expect(env.tabs.has(100)).toBe(false)
		expect(env.tabs.get(101)?.windowId).toBe(500)
	})

	it('window mode creates zero windows if task completes without openNewTab', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://origin.test',
				title: 'Origin',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const sendGuardMessage = vi.fn(async () => ({ success: true }))
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'window',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage,
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('no new tab')
		expect(tabs.currentTabId).toBeNull()
		await guard.onTaskEnd()

		expect(sendGuardMessage).not.toHaveBeenCalledWith('open_new_window', expect.anything())
	})

	it('window mode recovers when dedicated window is closed mid-task and cleans up failed open', async () => {
		const env = setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://origin.test',
				title: 'Origin',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const openWindows = new Set<number>()
		const guardCalls: { action: TabGuardAction; payload: any }[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'window',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'open_new_window') {
					const windowId = env.allocateWindowId()
					const tabId = env.allocateTabId()
					openWindows.add(windowId)
					env.tabs.set(tabId, {
						id: tabId,
						windowId,
						url: 'about:blank',
						title: 'about:blank',
						status: 'complete',
						active: true,
						pinned: false,
						groupId: -1,
					})
					return { success: true, windowId, tabId }
				}
				if (action === 'check_window') {
					return { success: true, exists: openWindows.has(payload.windowId) }
				}
				if (action === 'close_tab') {
					env.tabs.delete(payload.tabId)
					return { success: true }
				}
				return { success: true }
			},
		})

		// Part 1: Failed first openNewTab cleans up placeholder and retries into a fresh window
		env.setFailOpenNewTab(true)
		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('recover window')
		await expect(tabs.openNewTab('https://blocked.test')).rejects.toThrow('Blocked by policy')
		expect(env.tabs.has(100)).toBe(false)

		env.setFailOpenNewTab(false)
		await tabs.openNewTab('https://first.test')
		expect(tabs.currentTabId).toBe(102)
		expect(env.tabs.get(102)?.windowId).toBe(501)

		// Part 2: User closes dedicated window 501 mid-task -> next openNewTab recreates window 502
		openWindows.delete(501)
		env.tabs.delete(102)
		await tabs.syncTabs()

		await tabs.openNewTab('https://second.test')
		expect(guardCalls).toContainEqual({
			action: 'check_window',
			payload: { windowId: 501 },
		})
		expect(tabs.currentTabId).toBe(104)
		expect(env.tabs.get(104)?.windowId).toBe(502)
		expect(env.tabs.has(103)).toBe(false)
	})

	it('disabled mode acts as a full passthrough with zero TAB_GUARD calls', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const sendGuardMessage = vi.fn(async () => ({ success: true }))
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: false,
				tabExecutionMode: 'window',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage,
		})

		const tabs = guard.wrapTabsController(new TabsController())
		const rawPC = {
			clickElement: vi.fn(async () => ({ success: true, message: 'ok' })),
		} as unknown as RemotePageController
		const pc = guard.wrapPageController(rawPC, tabs)

		await tabs.init('passthrough')
		await tabs.openNewTab('https://b.test')
		const res = await pc.clickElement(0)

		expect(res).toEqual({ success: true, message: 'ok' })
		expect(sendGuardMessage).not.toHaveBeenCalled()
	})

	it('pre-check wakes frozen tab once, runs RPC, and restores previous active tab in background mode', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		let tabState: TabStateInfo = {
			exists: true,
			active: false,
			frozen: true,
			discarded: false,
			status: 'complete',
			windowId: 10,
		}
		const guardCalls: { action: TabGuardAction; payload: any }[] = []

		const guard = createTabGuard({
			unfreezePollTimeoutMs: 500,
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					return { success: true, state: { ...tabState } }
				}
				if (action === 'activate_tab') {
					if (payload.tabId === 100) {
						tabState = { ...tabState, active: true, frozen: false }
						return { success: true, previousActiveTabId: 1 }
					}
					return { success: true, previousActiveTabId: 100 }
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('wake frozen')
		await tabs.openNewTab('https://b.test')

		const clickElement = vi.fn(async () => ({ success: true, message: 'clicked' }))
		const pc = guard.wrapPageController({ clickElement } as unknown as RemotePageController, tabs)

		const res = await pc.clickElement(2)
		expect(res).toEqual({ success: true, message: 'clicked' })
		expect(clickElement).toHaveBeenCalledTimes(1)
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 100, focusWindow: 'if-minimized' },
		})
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 1, focusWindow: false },
		})
	})

	it('discarded tab wake polls live get_tab_state through unloaded -> loading -> complete and restores previous tab', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const stateSequence: TabStateInfo[] = [
			{
				exists: true,
				active: false,
				frozen: false,
				discarded: true,
				status: 'unloaded',
				windowId: 10,
			},
			{
				exists: true,
				active: true,
				frozen: false,
				discarded: true,
				status: 'unloaded',
				windowId: 10,
			},
			{
				exists: true,
				active: true,
				frozen: false,
				discarded: false,
				status: 'loading',
				windowId: 10,
			},
			{
				exists: true,
				active: true,
				frozen: false,
				discarded: false,
				status: 'complete',
				windowId: 10,
			},
		]
		let pollIdx = 0
		const guardCalls: { action: TabGuardAction; payload: any }[] = []

		const guard = createTabGuard({
			discardRestoreTimeoutMs: 2_000,
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					const idx = Math.min(pollIdx++, stateSequence.length - 1)
					return { success: true, state: { ...stateSequence[idx] } }
				}
				if (action === 'activate_tab') {
					return { success: true, previousActiveTabId: payload.tabId === 100 ? 1 : 100 }
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('wake discarded')
		// openNewTab leaves TabsController's cached tab status as 'complete'
		await tabs.openNewTab('https://b.test')

		const clickElement = vi.fn(async () => {
			expect(pollIdx).toBe(4)
			return { success: true, message: 'clicked-after-restore' }
		})
		const pc = guard.wrapPageController({ clickElement } as unknown as RemotePageController, tabs)

		const res = await pc.clickElement(0)
		expect(res).toEqual({ success: true, message: 'clicked-after-restore' })
		expect(clickElement).toHaveBeenCalledTimes(1)
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 1, focusWindow: false },
		})
	})

	it('pre-check fails fast on frozen tab when autoWakeStalledTab is disabled', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: false,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action) => {
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: {
							exists: true,
							active: false,
							frozen: true,
							discarded: false,
						},
					}
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('fail fast')
		await tabs.openNewTab('https://b.test')

		const clickElement = vi.fn(async () => ({ success: true, message: 'clicked' }))
		const pc = guard.wrapPageController({ clickElement } as unknown as RemotePageController, tabs)

		const res = await pc.clickElement(0)
		expect(res.success).toBe(false)
		expect(res.message).toContain('frozen')
		expect(clickElement).not.toHaveBeenCalled()
	})

	it('soft timeout wakes stalled tab without re-sending clickElement and restores previous tab', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		let resolveClick!: (val: { success: boolean; message: string }) => void
		const clickElement = vi.fn(
			() =>
				new Promise<{ success: boolean; message: string }>((resolve) => {
					resolveClick = resolve
				})
		)

		const guardCalls: { action: TabGuardAction; payload: any }[] = []
		const guard = createTabGuard({
			softTimeoutMs: 25,
			hardTimeoutMs: 200,
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: { exists: true, active: false, frozen: false, discarded: false },
					}
				}
				if (action === 'activate_tab') {
					if (payload.tabId === 100) {
						queueMicrotask(() => resolveClick({ success: true, message: 'woke-and-clicked' }))
						return { success: true, previousActiveTabId: 1 }
					}
					return { success: true, previousActiveTabId: 100 }
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('soft wake')
		await tabs.openNewTab('https://b.test')

		const pc = guard.wrapPageController({ clickElement } as unknown as RemotePageController, tabs)

		const res = await pc.clickElement(3)
		expect(res).toEqual({ success: true, message: 'woke-and-clicked' })
		// Must not re-send non-idempotent DOM action
		expect(clickElement).toHaveBeenCalledTimes(1)
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 100, focusWindow: 'if-minimized' },
		})
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 1, focusWindow: false },
		})
	})

	it('hard timeout returns failure without hanging or triggering unhandled rejection', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const guard = createTabGuard({
			softTimeoutMs: 20,
			hardTimeoutMs: 25,
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action) => {
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: { exists: true, active: false, frozen: false, discarded: false },
					}
				}
				if (action === 'activate_tab') {
					return { success: true, previousActiveTabId: 1 }
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('hard timeout')
		await tabs.openNewTab('https://b.test')

		const clickElement = vi.fn(() => new Promise(() => {}))
		const pc = guard.wrapPageController({ clickElement } as unknown as RemotePageController, tabs)

		const res = await pc.clickElement(1)
		expect(res.success).toBe(false)
		expect(res.message).toContain('timed out')
	})

	it('onAbort cancels pending RPC timeout wait immediately with AbortError and restores previous tab', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const guardCalls: { action: TabGuardAction; payload: any }[] = []
		const guard = createTabGuard({
			softTimeoutMs: 20,
			hardTimeoutMs: 10_000,
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: { exists: true, active: false, frozen: false, discarded: false },
					}
				}
				if (action === 'activate_tab') {
					if (payload.tabId === 100) {
						queueMicrotask(() => guard.onAbort())
						return { success: true, previousActiveTabId: 1 }
					}
					return { success: true }
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('abort task')
		await tabs.openNewTab('https://b.test')

		const clickElement = vi.fn(() => new Promise(() => {}))
		const pc = guard.wrapPageController({ clickElement } as unknown as RemotePageController, tabs)

		await expect(pc.clickElement(0)).rejects.toMatchObject({ name: 'AbortError' })
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 1, focusWindow: false },
		})
	})

	it('live config subscription switches modes mid-task and releases protected tabs when disabled', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		let listener: ((cfg: TabGuardConfig) => void) | null = null
		const guardCalls: { action: TabGuardAction; payload: any }[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			subscribeConfig: (fn) => {
				listener = fn
				return () => {
					listener = null
				}
			},
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('live config')
		await tabs.openNewTab('https://b.test')
		expect(guardCalls.filter((c) => c.action === 'activate_tab')).toHaveLength(0)

		// Live update to foreground mode applies to next switchToTab
		listener!({
			enabled: true,
			tabExecutionMode: 'foreground',
			autoWakeStalledTab: true,
			cdpKeepAlive: false,
		})
		await tabs.switchToTab(1)
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 1, focusWindow: false },
		})

		// Live disable immediately restores autoDiscardable and turns RPCs into passthrough
		listener!({
			enabled: false,
			tabExecutionMode: 'foreground',
			autoWakeStalledTab: true,
			cdpKeepAlive: false,
		})
		await new Promise((r) => setTimeout(r, 10))
		expect(guardCalls).toContainEqual({
			action: 'set_auto_discardable',
			payload: { tabId: 1, autoDiscardable: true },
		})
		expect(guardCalls).toContainEqual({
			action: 'set_auto_discardable',
			payload: { tabId: 100, autoDiscardable: true },
		})

		guardCalls.length = 0
		const clickElement = vi.fn(async () => ({ success: true, message: 'ok' }))
		const pc = guard.wrapPageController({ clickElement } as unknown as RemotePageController, tabs)
		expect(await pc.clickElement(0)).toEqual({ success: true, message: 'ok' })
		expect(guardCalls).toHaveLength(0)
	})

	it('normalizes { success: false, error }, handles unknown future DOM actions safely, and skips chrome:// URLs', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		let frozen = false
		const guardCalls: { action: TabGuardAction; payload: any }[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: false,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: { exists: true, active: false, frozen, discarded: false },
					}
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('normalize error')
		await tabs.openNewTab('https://b.test')

		const pc = guard.wrapPageController(
			{
				clickElement: vi.fn(async () => ({ success: false, error: 'boom' })),
				inputText: vi.fn(async () => null),
				pressKey: vi.fn(async () => ({ success: true, message: 'pressed' })),
				getBrowserState: vi.fn(async () => {
					throw new TypeError("Cannot set properties of null (setting 'header')")
				}),
				getLastUpdateTime: vi.fn(async () => 0),
				updateTree: vi.fn(async () => {}),
			} as unknown as RemotePageController & { pressKey: (k: string) => Promise<any> },
			tabs
		)

		const clickRes = await pc.clickElement(0)
		expect(clickRes).toMatchObject({ success: false, message: '❌ boom' })

		const inputRes = await pc.inputText(0, 'hi')
		expect(inputRes.success).toBe(false)
		expect(inputRes.message).toContain('No response from tab 100')

		await expect(pc.getBrowserState()).rejects.toThrow(
			'Operation "getBrowserState" on tab 100 failed'
		)

		// Future DOM action fails soft; read/tree methods throw.
		frozen = true
		const pressRes = await (pc as any).pressKey('Enter')
		expect(pressRes.success).toBe(false)
		expect(pressRes.message).toContain('frozen')
		await expect(pc.getLastUpdateTime()).rejects.toThrow('frozen')
		await expect(pc.updateTree()).rejects.toThrow('frozen')

		// Non-scriptable URL skips get_tab_state pre-check completely.
		await tabs.openNewTab('chrome://settings')
		guardCalls.length = 0
		const getBrowserStateOk = vi.fn(async () => ({ url: 'chrome://settings' }))
		const pcSettings = guard.wrapPageController(
			{ getBrowserState: getBrowserStateOk } as unknown as RemotePageController,
			tabs
		)
		await expect(pcSettings.getBrowserState()).resolves.toEqual({ url: 'chrome://settings' })
		expect(guardCalls.filter((c) => c.action === 'get_tab_state')).toHaveLength(0)
	})

	it('serializes in-flight onTaskEnd release before subsequent init protects tabs', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		const events: string[] = []
		let resolveRelease!: () => void
		const releasePromise = new Promise<void>((resolve) => {
			resolveRelease = resolve
		})

		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				if (action === 'set_auto_discardable') {
					if (payload.autoDiscardable === true) {
						await releasePromise
						events.push(`release:${payload.tabId}`)
					} else {
						events.push(`protect:${payload.tabId}`)
					}
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('task 1')
		expect(events).toEqual(['protect:1'])

		// Fire-and-forget cleanup from task 1 end, immediately followed by task 2 init
		void guard.onTaskEnd()
		const init2 = tabs.init('task 2')
		await new Promise((r) => setTimeout(r, 15))
		// Task 2 must wait until Task 1's release finishes before protecting again
		expect(events).toEqual(['protect:1'])

		resolveRelease()
		await init2
		expect(events).toEqual(['protect:1', 'release:1', 'protect:1'])
	})

	it('waitUntilTabLoaded recovers discarded/unloaded tabs in onBeforeStep flow and honors onAbort', async () => {
		const env = setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		let autoWake = true
		let stateSequence: TabStateInfo[] = [
			{
				exists: true,
				active: false,
				frozen: false,
				discarded: true,
				status: 'unloaded',
				windowId: 10,
			},
			{
				exists: true,
				active: true,
				frozen: false,
				discarded: false,
				status: 'loading',
				windowId: 10,
			},
			{
				exists: true,
				active: true,
				frozen: false,
				discarded: false,
				status: 'complete',
				windowId: 10,
			},
		]
		let pollIdx = 0
		const guardCalls: { action: TabGuardAction; payload: any }[] = []

		const guard = createTabGuard({
			discardRestoreTimeoutMs: 2_000,
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: autoWake,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					const idx = Math.min(pollIdx++, stateSequence.length - 1)
					const next = stateSequence[idx]
					if (!next.discarded && next.status === 'complete') {
						const tab = env.tabs.get(payload.tabId)
						if (tab) tab.status = 'complete'
					}
					return { success: true, state: { ...next } }
				}
				if (action === 'activate_tab') {
					return { success: true, previousActiveTabId: payload.tabId === 100 ? 1 : 100 }
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('onBeforeStep discard test')
		await tabs.openNewTab('https://b.test')

		// Step 1: Chrome discards tab 100 -> onBeforeStep runs syncTabs() then waitUntilTabLoaded(100)
		env.tabs.get(100)!.status = 'unloaded'
		await tabs.syncTabs()
		await expect(tabs.waitUntilTabLoaded(100)).resolves.toBeUndefined()
		expect(pollIdx).toBe(3)
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 100, focusWindow: 'if-minimized' },
		})
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 1, focusWindow: false },
		})

		// Step 2: When autoWakeStalledTab is false, unloaded still throws
		autoWake = false
		stateSequence = [
			{
				exists: true,
				active: false,
				frozen: false,
				discarded: true,
				status: 'unloaded',
				windowId: 10,
			},
		]
		pollIdx = 0
		await tabs.init('onBeforeStep no-wake')
		await tabs.openNewTab('https://c.test')
		env.tabs.get(101)!.status = 'unloaded'
		await tabs.syncTabs()
		await expect(tabs.waitUntilTabLoaded(101)).rejects.toThrow('unloaded')

		// Step 3: onAbort immediately aborts waitUntilTabLoaded even when no { signal } was passed
		autoWake = true
		await tabs.init('onBeforeStep abort')
		await tabs.openNewTab('https://d.test')
		env.tabs.get(102)!.status = 'loading'
		await tabs.syncTabs()
		const waitP = tabs.waitUntilTabLoaded(102)
		setTimeout(() => guard.onAbort(), 20)
		await expect(waitP).rejects.toMatchObject({ name: 'AbortError' })
	})

	it('window mode preserves surviving window on failed subsequent open and falls back if disabled before first open', async () => {
		const env = setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://origin.test',
				title: 'Origin',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		let liveListener: ((cfg: TabGuardConfig) => void) | null = null
		const openWindows = new Set<number>()
		let openWindowCount = 0

		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'window',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			subscribeConfig: (fn) => {
				liveListener = fn
				return () => {
					liveListener = null
				}
			},
			sendGuardMessage: async (action, payload) => {
				if (action === 'open_new_window') {
					openWindowCount += 1
					const windowId = env.allocateWindowId()
					const tabId = env.allocateTabId()
					openWindows.add(windowId)
					env.tabs.set(tabId, {
						id: tabId,
						windowId,
						url: 'about:blank',
						title: 'about:blank',
						status: 'complete',
						active: true,
						pinned: false,
						groupId: -1,
					})
					return { success: true, windowId, tabId }
				}
				if (action === 'check_window') {
					return { success: true, exists: openWindows.has(payload.windowId) }
				}
				if (action === 'close_tab') {
					env.tabs.delete(payload.tabId)
					return { success: true }
				}
				return { success: true }
			},
		})

		// Case 1: Dedicated window 500 stays alive even if tracked tab was removed & next open fails
		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('retain live window')
		await tabs.openNewTab('https://first.test')
		expect(env.tabs.get(101)?.windowId).toBe(500)

		env.tabs.delete(101)
		await tabs.syncTabs()
		expect(tabs.currentTabId).toBeNull()

		env.setFailOpenNewTab(true)
		await expect(tabs.openNewTab('https://blocked.test')).rejects.toThrow('Blocked by policy')
		env.setFailOpenNewTab(false)

		await tabs.openNewTab('https://reused.test')
		expect(openWindowCount).toBe(1)
		expect(env.tabs.get(102)?.windowId).toBe(500)

		// Case 2: Task starts in window mode, live toggle disables guard before first openNewTab
		openWindowCount = 0
		await tabs.init('disable before first open')
		liveListener!({
			enabled: false,
			tabExecutionMode: 'window',
			autoWakeStalledTab: true,
			cdpKeepAlive: false,
		})
		await tabs.openNewTab('https://fallback.test')
		expect(openWindowCount).toBe(0)
		expect(env.tabs.get(103)?.windowId).toBe(10)
	})

	it('cleanUpHighlights runs despite onAbort, skips frozen tabs without waking, and times out fast', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		let frozen = false
		const guardCalls: { action: TabGuardAction; payload: any }[] = []
		const guard = createTabGuard({
			cleanupTimeoutMs: 25,
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: { exists: true, active: false, frozen, discarded: false },
					}
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('cleanup test')
		await tabs.openNewTab('https://b.test')

		const cleanUpOk = vi.fn(async () => {})
		const pcOk = guard.wrapPageController(
			{ cleanUpHighlights: cleanUpOk } as unknown as RemotePageController,
			tabs
		)

		// Abort task first (as MultiPageAgent.stop does), then verify cleanUpHighlights still runs.
		guard.onAbort()
		await expect(pcOk.cleanUpHighlights()).resolves.toBeUndefined()
		expect(cleanUpOk).toHaveBeenCalledTimes(1)

		// Frozen tab: skip silently without calling activate_tab.
		frozen = true
		cleanUpOk.mockClear()
		guardCalls.length = 0
		await expect(pcOk.cleanUpHighlights()).resolves.toBeUndefined()
		expect(cleanUpOk).not.toHaveBeenCalled()
		expect(guardCalls.filter((c) => c.action === 'activate_tab')).toHaveLength(0)

		// Hung cleanUpHighlights rejects fast within cleanupTimeoutMs.
		frozen = false
		const pcHung = guard.wrapPageController(
			{ cleanUpHighlights: vi.fn(() => new Promise(() => {})) } as unknown as RemotePageController,
			tabs
		)
		await expect(pcHung.cleanUpHighlights()).rejects.toThrow('timed out after 25ms')
	})

	it('fast-fails immediately after soft timeout if activate_tab fails because the tab closed', async () => {
		setupMockChrome([
			{
				id: 1,
				windowId: 10,
				url: 'https://a.test',
				title: 'Tab A',
				status: 'complete',
				active: true,
				pinned: false,
				groupId: -1,
			},
		])

		let exists = true
		const guard = createTabGuard({
			softTimeoutMs: 20,
			hardTimeoutMs: 10_000,
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			}),
			sendGuardMessage: async (action) => {
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: { exists, active: false, frozen: false, discarded: false },
					}
				}
				if (action === 'activate_tab') {
					exists = false
					return { success: false, error: 'No tab with id: 100' }
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(new TabsController())
		await tabs.init('closed tab fast-fail')
		await tabs.openNewTab('https://b.test')

		const clickElement = vi.fn(() => new Promise(() => {}))
		const pc = guard.wrapPageController({ clickElement } as unknown as RemotePageController, tabs)

		const start = Date.now()
		const res = await pc.clickElement(0)
		expect(res.success).toBe(false)
		expect(res.message).toContain('no longer exists')
		expect(Date.now() - start).toBeLessThan(1_000)
	})
})

describe('createTabGuard CDP keep-alive integration', () => {
	const originalChrome = globalThis.chrome

	interface GuardCall {
		action: string
		payload?: Record<string, unknown>
	}

	afterEach(() => {
		vi.restoreAllMocks()
		if (originalChrome === undefined) {
			delete (globalThis as any).chrome
		} else {
			vi.stubGlobal('chrome', originalChrome)
		}
	})

	function makeRawTabs(initialTabId = 10) {
		let nextTabId = 20
		const rawTabs = {
			currentTabId: null as number | null,
			async init() {
				this.currentTabId = initialTabId
			},
			async openNewTab(url: string) {
				const tabId = nextTabId++
				await this.switchToTab(tabId)
				return `✅ Opened new tab ID ${tabId} with URL ${url}`
			},
			async switchToTab(tabId: number) {
				this.currentTabId = tabId
				return `✅ Switched to tab ID ${tabId}.`
			},
			async closeTab(tabId: number) {
				if (this.currentTabId === tabId) {
					this.currentTabId = initialTabId
				}
				return `✅ Closed tab ID ${tabId}.`
			},
			async syncTabs() {},
			async waitUntilTabLoaded() {},
			dispose() {},
		}
		return rawTabs
	}

	it('skips active initial tab on init, attaches on new background tab, and detaches on closeTab + onTaskEnd', async () => {
		const guardCalls: GuardCall[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'cdp_attach') return { success: true, attached: true }
				if (action === 'cdp_detach') return { success: true, detached: true }
				if (action === 'cdp_detach_all') return { success: true, detachedCount: 1 }
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: {
							exists: true,
							active: payload?.tabId === 10,
							frozen: false,
							discarded: false,
						},
					}
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('cdp-task')

		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toEqual([])

		await tabs.openNewTab('https://erp.internal/orders')
		expect(guardCalls).toContainEqual({ action: 'cdp_attach', payload: { tabId: 20 } })

		await tabs.closeTab(20)
		expect(guardCalls).toContainEqual({ action: 'cdp_detach', payload: { tabId: 20 } })

		await guard.onTaskEnd()
		expect(guardCalls).toContainEqual({ action: 'cdp_detach_all', payload: undefined })
	})

	it('lazily attaches CDP to initial tab once it becomes inactive during PageController RPC', async () => {
		const guardCalls: GuardCall[] = []
		let initialActive = true
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: {
							exists: true,
							active: initialActive,
							frozen: false,
							discarded: false,
						},
					}
				}
				if (action === 'cdp_attach') return { success: true, attached: true }
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('lazy-initial')
		const pc = guard.wrapPageController(
			{
				clickElement: async () => ({ success: true, message: 'clicked' }),
			} as any,
			tabs as any
		)

		await pc.clickElement(0)
		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toEqual([])

		initialActive = false
		await pc.clickElement(1)
		expect(guardCalls).toContainEqual({ action: 'cdp_attach', payload: { tabId: 10 } })
	})

	it('does not attach CDP when tabExecutionMode is foreground', async () => {
		const guardCalls: GuardCall[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'foreground',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: { exists: true, active: false, frozen: false, discarded: false },
					}
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('fg-task')
		await tabs.openNewTab('https://example.com')

		const pc = guard.wrapPageController(
			{
				clickElement: async () => ({ success: true, message: 'clicked' }),
			} as any,
			tabs as any
		)
		await pc.clickElement(0)

		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toEqual([])
	})

	it('trips per-task circuit breaker on canceled_by_user, keeps soft-timeout wake fallback, and resets on onTaskEnd', async () => {
		const guardCalls: GuardCall[] = []
		let attachAttempt = 0
		const guard = createTabGuard({
			softTimeoutMs: 40,
			hardTimeoutMs: 500,
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'cdp_attach') {
					attachAttempt++
					if (attachAttempt === 1) {
						return {
							success: true,
							attached: false,
							skipped: true,
							reason: 'canceled_by_user',
						}
					}
					return { success: true, attached: true }
				}
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: { exists: true, active: false, frozen: false, discarded: false },
					}
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('cancel-task')
		await tabs.openNewTab('https://erp.internal/1')
		await tabs.openNewTab('https://erp.internal/2')

		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toHaveLength(1)

		let resolveClick!: (value: { success: boolean; message: string }) => void
		const pc = guard.wrapPageController(
			{
				clickElement: () =>
					new Promise((resolve) => {
						resolveClick = resolve
					}),
			} as any,
			tabs as any
		)

		const pendingClick = pc.clickElement(0)
		await new Promise((r) => setTimeout(r, 70))
		expect(guardCalls).toContainEqual({
			action: 'activate_tab',
			payload: { tabId: 21, focusWindow: 'if-minimized' },
		})

		resolveClick({ success: true, message: 'woken and clicked' })
		await expect(pendingClick).resolves.toEqual({ success: true, message: 'woken and clicked' })
		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toHaveLength(1)

		await guard.onTaskEnd()
		await tabs.init('next-task')
		await tabs.openNewTab('https://erp.internal/3')

		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toHaveLength(2)
		expect(guardCalls).toContainEqual({ action: 'cdp_attach', payload: { tabId: 22 } })
	})

	it('detaches all CDP sessions when live config disables cdpKeepAlive or switches to foreground', async () => {
		let listener: ((cfg: any) => void) | undefined
		const guardCalls: GuardCall[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			subscribeConfig: (fn) => {
				listener = fn
				return () => {}
			},
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'cdp_attach') return { success: true, attached: true }
				if (action === 'cdp_detach_all') return { success: true, detachedCount: 1 }
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('live-config')
		expect(guardCalls.filter((c) => c.action === 'cdp_detach_all')).toHaveLength(1)

		await tabs.openNewTab('https://erp.internal/live')
		expect(guardCalls).toContainEqual({ action: 'cdp_attach', payload: { tabId: 20 } })

		listener!({
			enabled: true,
			tabExecutionMode: 'background',
			autoWakeStalledTab: true,
			cdpKeepAlive: false,
		})
		await new Promise((r) => setTimeout(r, 10))
		expect(guardCalls.filter((c) => c.action === 'cdp_detach_all')).toHaveLength(2)

		listener!({
			enabled: true,
			tabExecutionMode: 'background',
			autoWakeStalledTab: true,
			cdpKeepAlive: true,
		})
		await tabs.openNewTab('https://erp.internal/live-2')
		expect(guardCalls).toContainEqual({ action: 'cdp_attach', payload: { tabId: 21 } })

		listener!({
			enabled: true,
			tabExecutionMode: 'foreground',
			autoWakeStalledTab: true,
			cdpKeepAlive: true,
		})
		await new Promise((r) => setTimeout(r, 10))
		expect(guardCalls.filter((c) => c.action === 'cdp_detach_all')).toHaveLength(3)
	})

	it('attaches CDP when an active tab loses window focus or runs in dedicated window mode', async () => {
		const guardCalls: GuardCall[] = []
		let windowFocused = true
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: {
							exists: true,
							active: true,
							windowFocused,
							frozen: false,
							discarded: false,
						},
					}
				}
				if (action === 'cdp_attach') return { success: true, attached: true }
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('blur-task')
		const pc = guard.wrapPageController(
			{
				clickElement: async () => ({ success: true, message: 'clicked' }),
			} as any,
			tabs as any
		)

		await pc.clickElement(0)
		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toEqual([])

		windowFocused = false
		await pc.clickElement(1)
		expect(guardCalls).toContainEqual({ action: 'cdp_attach', payload: { tabId: 10 } })

		// Dedicated window mode attaches lazily on RPC even if tab is active within its own window
		const winCalls: GuardCall[] = []
		let winAttachAttempts = 0
		const winGuard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'window',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action, payload) => {
				winCalls.push({ action, payload })
				if (action === 'open_new_window') {
					return { success: true, windowId: 500, tabId: 99 }
				}
				if (action === 'cdp_attach') {
					winAttachAttempts++
					if (winAttachAttempts === 1) {
						return {
							success: true,
							attached: false,
							skipped: true,
							reason: 'url_not_debuggable',
						}
					}
					return { success: true, attached: true }
				}
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: {
							exists: true,
							active: true,
							windowFocused: true,
							frozen: false,
							discarded: false,
							cdpAttached: false,
						},
					}
				}
				return { success: true }
			},
		})

		const winTabs = winGuard.wrapTabsController(makeRawTabs(10) as any)
		await winTabs.init('window-cdp')
		await winTabs.openNewTab('https://erp.internal/win')
		const winPc = winGuard.wrapPageController(
			{
				clickElement: async () => ({ success: true, message: 'clicked' }),
			} as any,
			winTabs as any
		)
		await winPc.clickElement(0)
		expect(winCalls.filter((c) => c.action === 'cdp_attach')).toEqual([
			{ action: 'cdp_attach', payload: { tabId: 20 } },
			{ action: 'cdp_attach', payload: { tabId: 20 } },
		])
	})

	it('reconciles stale cdpAttachedTabIds cache and re-attaches when get_tab_state reports cdpAttached: false', async () => {
		const guardCalls: GuardCall[] = []
		let swAttached = true
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'cdp_attach') return { success: true, attached: true }
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: {
							exists: true,
							active: false,
							frozen: false,
							discarded: false,
							cdpAttached: swAttached,
						},
					}
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('reconcile-task')
		await tabs.openNewTab('https://erp.internal/reconcile')
		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toHaveLength(1)

		const pc = guard.wrapPageController(
			{
				clickElement: async () => ({ success: true, message: 'clicked' }),
			} as any,
			tabs as any
		)

		await pc.clickElement(0)
		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toHaveLength(1)

		swAttached = false
		await pc.clickElement(1)
		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toHaveLength(2)
	})

	it('short-circuits further cdp_attach calls after debugger_unsupported', async () => {
		const guardCalls: GuardCall[] = []
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'cdp_attach') {
					return {
						success: false,
						attached: false,
						skipped: true,
						reason: 'debugger_unsupported',
					}
				}
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: {
							exists: true,
							active: false,
							frozen: false,
							discarded: false,
							cdpAttached: false,
						},
					}
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('unsupported-task')
		await tabs.openNewTab('https://erp.internal/1')
		await tabs.openNewTab('https://erp.internal/2')

		const pc = guard.wrapPageController(
			{
				clickElement: async () => ({ success: true, message: 'clicked' }),
			} as any,
			tabs as any
		)
		await pc.clickElement(0)

		expect(guardCalls.filter((c) => c.action === 'cdp_attach')).toHaveLength(1)
	})

	it('aborts cleanly before invoking PageController method when onAbort fires during ensureCdpAttached', async () => {
		let resolveAttach!: (val: { success: boolean; attached: boolean }) => void
		const clickSpy = vi.fn(async () => ({ success: true, message: 'should not run' }))
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action) => {
				if (action === 'get_tab_state') {
					return {
						success: true,
						state: {
							exists: true,
							active: false,
							frozen: false,
							discarded: false,
							cdpAttached: false,
						},
					}
				}
				if (action === 'cdp_attach') {
					return new Promise((resolve) => {
						resolveAttach = resolve
					})
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('abort-attach')
		const pc = guard.wrapPageController({ clickElement: clickSpy } as any, tabs as any)

		const pending = pc.clickElement(0)
		await new Promise((r) => setTimeout(r, 15))
		guard.onAbort()
		resolveAttach({ success: true, attached: true })

		await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
		expect(clickSpy).not.toHaveBeenCalled()
	})

	it('isolates per-tab attach epochs when another tab closes mid-attach and detaches in-flight closed tab', async () => {
		const guardCalls: GuardCall[] = []
		const resolvers = new Map<number, (val: { success: boolean; attached: boolean }) => void>()
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action, payload) => {
				guardCalls.push({ action, payload })
				if (action === 'cdp_attach') {
					return new Promise((resolve) => {
						resolvers.set(payload.tabId, resolve)
					})
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('epoch-isolation')

		const sw20 = tabs.switchToTab(20)
		const sw21 = tabs.switchToTab(21)
		await new Promise((r) => setTimeout(r, 10))

		await tabs.closeTab(20)
		expect(guardCalls).toContainEqual({ action: 'cdp_detach', payload: { tabId: 20 } })

		resolvers.get(20)!({ success: true, attached: true })
		resolvers.get(21)!({ success: true, attached: true })
		await Promise.all([sw20, sw21])

		// Stale tab 20 attach must not pollute cdpAttachedTabIds
		await tabs.closeTab(20)
		expect(
			guardCalls.filter((c) => c.action === 'cdp_detach' && c.payload?.tabId === 20)
		).toHaveLength(1)

		// Unrelated tab 21 attach must succeed and still be tracked for closeTab(21)
		await tabs.closeTab(21)
		expect(
			guardCalls.filter((c) => c.action === 'cdp_detach' && c.payload?.tabId === 21)
		).toHaveLength(1)
	})

	it('connects runtime.Port on attach, caps rapid reconnects, and disconnects on onTaskEnd', async () => {
		const ports: {
			disconnect: ReturnType<typeof vi.fn>
			triggerDisconnect: () => void
		}[] = []
		const connectMock = vi.fn(() => {
			const disconnectListeners = new Set<() => void>()
			const port = {
				name: CDP_KEEPALIVE_PORT_NAME,
				disconnect: vi.fn(),
				onDisconnect: {
					addListener: vi.fn((fn: () => void) => disconnectListeners.add(fn)),
				},
				triggerDisconnect: () => {
					for (const fn of [...disconnectListeners]) fn()
				},
			}
			ports.push(port)
			return port
		})

		vi.stubGlobal('chrome', {
			runtime: {
				id: 'ext-id',
				lastError: undefined,
				connect: connectMock,
			},
		})

		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action) => {
				if (action === 'cdp_attach') return { success: true, attached: true }
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('port-task')
		await tabs.openNewTab('https://erp.internal/port')

		expect(connectMock).toHaveBeenCalledTimes(1)
		expect(connectMock).toHaveBeenCalledWith({ name: CDP_KEEPALIVE_PORT_NAME })

		// 1st unexpected disconnect triggers reconnect (#2 total)
		ports[0].triggerDisconnect()
		expect(connectMock).toHaveBeenCalledTimes(2)

		// Explicit onTaskEnd disconnects cleanly without reconnecting
		await guard.onTaskEnd()
		expect(ports[1].disconnect).toHaveBeenCalledTimes(1)
		ports[1].triggerDisconnect()
		expect(connectMock).toHaveBeenCalledTimes(2)

		// Next task resets reconnect counter and caps rapid disconnects at 3 reconnects (1 + 3 = 4)
		connectMock.mockClear()
		ports.length = 0
		await tabs.init('port-cap-task')
		await tabs.openNewTab('https://erp.internal/port-cap')
		expect(connectMock).toHaveBeenCalledTimes(1)

		ports[0].triggerDisconnect()
		ports[1].triggerDisconnect()
		ports[2].triggerDisconnect()
		ports[3].triggerDisconnect()
		expect(connectMock).toHaveBeenCalledTimes(4)
	})

	it('forces cdp_detach_all on init only when CDP is active for the loaded config', async () => {
		const runInit = async (cfg: TabGuardConfig) => {
			const guardCalls: GuardCall[] = []
			const guard = createTabGuard({
				loadConfig: async () => cfg,
				sendGuardMessage: async (action, payload) => {
					guardCalls.push({ action, payload })
					return { success: true }
				},
			})
			const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
			await tabs.init('fresh-init')
			return guardCalls.filter((c) => c.action === 'cdp_detach_all').length
		}

		expect(
			await runInit({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			})
		).toBe(1)

		expect(
			await runInit({
				enabled: true,
				tabExecutionMode: 'window',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			})
		).toBe(1)

		expect(
			await runInit({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: false,
			})
		).toBe(0)

		expect(
			await runInit({
				enabled: true,
				tabExecutionMode: 'foreground',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			})
		).toBe(0)
	})

	it('clears cache on port idle without reconnecting and resets reconnect attempts on next attach', async () => {
		const ports: {
			disconnect: ReturnType<typeof vi.fn>
			triggerMessage: (msg: unknown) => void
			triggerDisconnect: () => void
		}[] = []
		const connectMock = vi.fn(() => {
			const messageListeners = new Set<(msg: unknown) => void>()
			const disconnectListeners = new Set<() => void>()
			const port = {
				name: CDP_KEEPALIVE_PORT_NAME,
				disconnect: vi.fn(),
				onMessage: {
					addListener: vi.fn((fn: (msg: unknown) => void) => messageListeners.add(fn)),
				},
				onDisconnect: {
					addListener: vi.fn((fn: () => void) => disconnectListeners.add(fn)),
				},
				triggerMessage: (msg: unknown) => {
					for (const fn of [...messageListeners]) fn(msg)
				},
				triggerDisconnect: () => {
					for (const fn of [...disconnectListeners]) fn()
				},
			}
			ports.push(port)
			return port
		})

		vi.stubGlobal('chrome', {
			runtime: {
				id: 'ext-id',
				lastError: undefined,
				connect: connectMock,
			},
		})

		let attachCount = 0
		const guard = createTabGuard({
			loadConfig: async () => ({
				enabled: true,
				tabExecutionMode: 'background',
				autoWakeStalledTab: true,
				cdpKeepAlive: true,
			}),
			sendGuardMessage: async (action) => {
				if (action === 'cdp_attach') {
					attachCount++
					return { success: true, attached: true }
				}
				return { success: true }
			},
		})

		const tabs = guard.wrapTabsController(makeRawTabs(10) as any)
		await tabs.init('idle-port-task')
		await tabs.openNewTab('https://erp.internal/idle-1')
		expect(attachCount).toBe(1)
		expect(connectMock).toHaveBeenCalledTimes(1)

		// Consume 2 of 3 rapid reconnect attempts
		ports[0].triggerDisconnect()
		ports[1].triggerDisconnect()
		expect(connectMock).toHaveBeenCalledTimes(3)

		// SW idle signal clears cdpAttachedTabIds and disconnects without reconnect loop
		ports[2].triggerMessage({ type: 'idle' })
		ports[2].triggerDisconnect()
		expect(ports[2].disconnect).toHaveBeenCalledTimes(1)
		expect(connectMock).toHaveBeenCalledTimes(3)

		// Same tab 20 re-attaches cleanly (cache cleared) and opens fresh port with attempts reset
		await tabs.switchToTab(20)
		expect(attachCount).toBe(2)
		expect(connectMock).toHaveBeenCalledTimes(4)

		// Fresh reconnect budget of 3 attempts is available again (4 + 3 = 7 total)
		ports[3].triggerDisconnect()
		ports[4].triggerDisconnect()
		ports[5].triggerDisconnect()
		ports[6].triggerDisconnect()
		expect(connectMock).toHaveBeenCalledTimes(7)
	})
})
