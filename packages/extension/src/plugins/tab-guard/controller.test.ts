import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RemotePageController } from '../../agent/RemotePageController'
import { TabsController } from '../../agent/TabsController'
import { createTabGuard } from './controller'
import type { TabGuardAction, TabGuardConfig, TabStateInfo } from './storage'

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
