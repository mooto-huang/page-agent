import { defaultCdpGuard } from './cdp'
import type { TabGuardAction, TabGuardFocusWindow, TabStateInfo } from './storage'

const PREFIX = '[TabGuard.background]'

const ACTIVE_GUARD_ACTIONS = new Set<TabGuardAction>([
	'open_new_window',
	'check_window',
	'activate_tab',
	'set_auto_discardable',
	'get_tab_state',
	'cdp_attach',
])

export function handleTabGuardMessage(
	message: { type: 'TAB_GUARD'; action: TabGuardAction; payload?: any },
	_sender: chrome.runtime.MessageSender,
	sendResponse: (response: unknown) => void
): true | undefined {
	const { action, payload } = message

	if (ACTIVE_GUARD_ACTIONS.has(action)) {
		defaultCdpGuard.touchActivity()
	}

	switch (action) {
		case 'open_new_window': {
			chrome.windows
				.create({
					url: payload?.url || 'about:blank',
					focused: payload?.focused === true,
					type: 'normal',
				})
				.then((win) => {
					sendResponse({
						success: true,
						windowId: win?.id,
						tabId: win?.tabs?.[0]?.id,
					})
				})
				.catch((error) => {
					sendResponse({
						success: false,
						error: error instanceof Error ? error.message : String(error),
					})
				})
			return true
		}

		case 'check_window': {
			chrome.windows
				.get(payload?.windowId as number)
				.then(() => {
					sendResponse({ success: true, exists: true })
				})
				.catch(() => {
					sendResponse({ success: true, exists: false })
				})
			return true
		}

		case 'activate_tab': {
			;(async () => {
				const tabId = payload?.tabId as number
				const tab = await chrome.tabs.get(tabId)
				const [prev] =
					tab.windowId != null
						? await chrome.tabs.query({ active: true, windowId: tab.windowId })
						: []

				await chrome.tabs.update(tabId, { active: true })

				const focusWindow = payload?.focusWindow as TabGuardFocusWindow | undefined
				if (focusWindow && tab.windowId != null) {
					try {
						const win = await chrome.windows.get(tab.windowId)
						if (win.state === 'minimized') {
							await chrome.windows.update(tab.windowId, { state: 'normal', focused: true })
						} else if (focusWindow === true) {
							await chrome.windows.update(tab.windowId, { focused: true })
						}
					} catch {
						// Best-effort window focus; tab activation already succeeded.
					}
				}

				sendResponse({
					success: true,
					previousActiveTabId: prev?.id != null && prev.id !== tabId ? prev.id : null,
					windowId: tab.windowId,
				})
			})().catch((error) => {
				console.error(PREFIX, 'activate_tab failed', error)
				sendResponse({
					success: false,
					error: error instanceof Error ? error.message : String(error),
				})
			})
			return true
		}

		case 'set_auto_discardable': {
			chrome.tabs
				.update(payload?.tabId as number, {
					autoDiscardable: Boolean(payload?.autoDiscardable),
				})
				.then(() => {
					sendResponse({ success: true })
				})
				.catch((error) => {
					sendResponse({
						success: false,
						error: error instanceof Error ? error.message : String(error),
					})
				})
			return true
		}

		case 'get_tab_state': {
			;(async () => {
				const tabId = payload?.tabId as number
				const tab = await chrome.tabs.get(tabId)
				const rawTab = tab as unknown as Record<string, unknown>

				let windowFocused: boolean | undefined
				if (tab.windowId != null && typeof chrome !== 'undefined' && chrome.windows?.get) {
					try {
						const win = await chrome.windows.get(tab.windowId)
						windowFocused = win.focused && win.state !== 'minimized'
					} catch {
						// Best-effort window focus check.
					}
				}

				const state: TabStateInfo = {
					exists: true,
					active: tab.active,
					frozen: Boolean(rawTab.frozen),
					discarded: tab.discarded,
					status: tab.status,
					windowId: tab.windowId,
					...(windowFocused !== undefined ? { windowFocused } : {}),
					cdpAttached: defaultCdpGuard.isAttached(tabId),
				}
				sendResponse({ success: true, state })
			})().catch(() => {
				const state: TabStateInfo = {
					exists: false,
					active: false,
					frozen: false,
					discarded: false,
					cdpAttached: false,
				}
				sendResponse({ success: true, state })
			})
			return true
		}

		case 'close_tab': {
			chrome.tabs
				.remove(payload?.tabId as number)
				.then(() => {
					sendResponse({ success: true })
				})
				.catch((error) => {
					sendResponse({
						success: false,
						error: error instanceof Error ? error.message : String(error),
					})
				})
			return true
		}

		case 'cdp_attach': {
			defaultCdpGuard
				.attachTab(payload?.tabId as number)
				.then((result) => sendResponse(result))
				.catch((error) => {
					sendResponse({
						success: false,
						attached: false,
						error: error instanceof Error ? error.message : String(error),
					})
				})
			return true
		}

		case 'cdp_detach': {
			defaultCdpGuard
				.detachTab(payload?.tabId as number)
				.then((result) => sendResponse(result))
				.catch((error) => {
					sendResponse({
						success: false,
						error: error instanceof Error ? error.message : String(error),
					})
				})
			return true
		}

		case 'cdp_detach_all': {
			const tabIds = Array.isArray(payload?.tabIds) ? (payload.tabIds as number[]) : undefined
			defaultCdpGuard
				.detachAll(tabIds)
				.then((result) => sendResponse(result))
				.catch((error) => {
					sendResponse({
						success: false,
						error: error instanceof Error ? error.message : String(error),
					})
				})
			return true
		}

		default:
			sendResponse({ success: false, error: `Unknown TAB_GUARD action: ${action}` })
			return
	}
}
