import { useEffect, useRef, useState } from 'react'

import { Switch } from '@/components/ui/switch'

import {
	DEFAULT_TAB_GUARD_CONFIG,
	type TabExecutionMode,
	type TabGuardConfig,
	isCdpDebuggerSupported,
	loadTabGuardConfig,
	saveTabGuardConfig,
	subscribeTabGuardConfig,
} from './storage'

export function TabGuardSettings() {
	const [config, setConfig] = useState<TabGuardConfig>(DEFAULT_TAB_GUARD_CONFIG)
	const cdpSupported = isCdpDebuggerSupported()
	const mountedRef = useRef(true)
	const pendingWritesRef = useRef(0)

	useEffect(() => {
		mountedRef.current = true
		loadTabGuardConfig().then((loaded) => {
			if (mountedRef.current && pendingWritesRef.current === 0) {
				setConfig(loaded)
			}
		})
		const unsubscribe = subscribeTabGuardConfig((next) => {
			if (mountedRef.current && pendingWritesRef.current === 0) {
				setConfig(next)
			}
		})
		return () => {
			mountedRef.current = false
			unsubscribe()
		}
	}, [])

	const updateConfig = (patch: Partial<TabGuardConfig>) => {
		setConfig((prev) => ({ ...prev, ...patch }))
		pendingWritesRef.current += 1
		saveTabGuardConfig(patch)
			.then((saved) => {
				pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1)
				if (mountedRef.current && pendingWritesRef.current === 0) {
					setConfig(saved)
				}
			})
			.catch(() => {
				pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1)
				if (mountedRef.current && pendingWritesRef.current === 0) {
					void loadTabGuardConfig().then((loaded) => {
						if (mountedRef.current && pendingWritesRef.current === 0) {
							setConfig(loaded)
						}
					})
				}
			})
	}

	return (
		<div className="flex flex-col gap-3 p-3 rounded-md border bg-muted/30">
			<label className="flex items-center justify-between gap-2 cursor-pointer">
				<div className="flex flex-col gap-0.5">
					<span className="text-xs font-medium">Background Tab Guard</span>
					<span className="text-[10px] text-muted-foreground leading-tight">
						Prevents background tabs from throttling or freezing. Window mode applies on next task.
					</span>
				</div>
				<Switch checked={config.enabled} onCheckedChange={(enabled) => updateConfig({ enabled })} />
			</label>

			{config.enabled && (
				<div className="flex flex-col gap-3 pt-2 border-t border-border/50">
					<div className="flex flex-col gap-1.5">
						<label htmlFor="tab-execution-mode" className="text-xs text-muted-foreground">
							Tab Execution Mode
						</label>
						<select
							id="tab-execution-mode"
							value={config.tabExecutionMode}
							onChange={(e) =>
								updateConfig({ tabExecutionMode: e.target.value as TabExecutionMode })
							}
							className="h-8 text-xs rounded-md border border-input bg-background px-2 cursor-pointer"
						>
							<option value="background">Background (keep focus)</option>
							<option value="foreground">Auto-focus tab</option>
							<option value="window">Dedicated window</option>
						</select>
					</div>

					{config.tabExecutionMode !== 'foreground' && (
						<>
							<label className="flex items-center justify-between gap-2 cursor-pointer">
								<div className="flex flex-col gap-0.5">
									<span className="text-xs text-muted-foreground">
										Auto-wake frozen/stalled tab
									</span>
									<span className="text-[10px] text-muted-foreground leading-tight">
										Briefly activates tab if frozen or timed out
									</span>
								</div>
								<Switch
									checked={config.autoWakeStalledTab}
									onCheckedChange={(autoWakeStalledTab) => updateConfig({ autoWakeStalledTab })}
								/>
							</label>

							{cdpSupported && (
								<label className="flex items-center justify-between gap-2 cursor-pointer">
									<div className="flex flex-col gap-0.5">
										<span className="text-xs text-muted-foreground">
											CDP Keep-Alive & Focus Emulation
										</span>
										<span className="text-[10px] text-muted-foreground leading-tight">
											Keeps background SPAs focused & awake via debugger (shows Chrome banner;
											conflicts with DevTools)
										</span>
									</div>
									<Switch
										checked={config.cdpKeepAlive}
										onCheckedChange={(cdpKeepAlive) => updateConfig({ cdpKeepAlive })}
									/>
								</label>
							)}
						</>
					)}
				</div>
			)}
		</div>
	)
}
