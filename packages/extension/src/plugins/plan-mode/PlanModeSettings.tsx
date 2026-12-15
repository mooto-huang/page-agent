import { useEffect, useRef, useState } from 'react'

import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'

import {
	DEFAULT_PLAN_MODE_CONFIG,
	PLAN_MODE_LIMITS,
	type PlanModeConfig,
	loadPlanModeConfig,
	normalizePlanModeConfig,
	savePlanModeConfig,
	subscribePlanModeConfig,
} from './storage'

export function PlanModeSettings() {
	const [config, setConfig] = useState<PlanModeConfig>(DEFAULT_PLAN_MODE_CONFIG)
	const [plannerStepsDraft, setPlannerStepsDraft] = useState(
		String(DEFAULT_PLAN_MODE_CONFIG.plannerMaxSteps)
	)
	const [subtaskStepsDraft, setSubtaskStepsDraft] = useState(
		String(DEFAULT_PLAN_MODE_CONFIG.subtaskMaxSteps)
	)
	const mountedRef = useRef(true)
	const pendingWritesRef = useRef(0)

	const syncConfigAndDrafts = (next: PlanModeConfig) => {
		setConfig(next)
		setPlannerStepsDraft(String(next.plannerMaxSteps))
		setSubtaskStepsDraft(String(next.subtaskMaxSteps))
	}

	useEffect(() => {
		mountedRef.current = true
		loadPlanModeConfig().then((loaded) => {
			if (mountedRef.current && pendingWritesRef.current === 0) {
				syncConfigAndDrafts(loaded)
			}
		})
		const unsubscribe = subscribePlanModeConfig((next) => {
			if (mountedRef.current && pendingWritesRef.current === 0) {
				syncConfigAndDrafts(next)
			}
		})
		return () => {
			mountedRef.current = false
			unsubscribe()
		}
	}, [])

	const updateConfig = (patch: Partial<PlanModeConfig>) => {
		const optimistic = normalizePlanModeConfig({ ...config, ...patch })
		syncConfigAndDrafts(optimistic)
		pendingWritesRef.current += 1
		savePlanModeConfig(patch)
			.then((saved) => {
				pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1)
				if (mountedRef.current && pendingWritesRef.current === 0) {
					syncConfigAndDrafts(saved)
				}
			})
			.catch(() => {
				pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1)
				if (mountedRef.current && pendingWritesRef.current === 0) {
					void loadPlanModeConfig().then((loaded) => {
						if (mountedRef.current && pendingWritesRef.current === 0) {
							syncConfigAndDrafts(loaded)
						}
					})
				}
			})
	}

	const commitSteps = (field: 'plannerMaxSteps' | 'subtaskMaxSteps') => {
		const draft = field === 'plannerMaxSteps' ? plannerStepsDraft : subtaskStepsDraft
		const trimmed = draft.trim()
		const parsed = Number(trimmed)
		if (!trimmed || !Number.isFinite(parsed)) {
			if (field === 'plannerMaxSteps') {
				setPlannerStepsDraft(String(config.plannerMaxSteps))
			} else {
				setSubtaskStepsDraft(String(config.subtaskMaxSteps))
			}
			return
		}

		const normalized = normalizePlanModeConfig({ ...config, [field]: parsed })
		if (normalized[field] === config[field]) {
			if (field === 'plannerMaxSteps') {
				setPlannerStepsDraft(String(normalized.plannerMaxSteps))
			} else {
				setSubtaskStepsDraft(String(normalized.subtaskMaxSteps))
			}
			return
		}

		updateConfig({ [field]: normalized[field] })
	}

	return (
		<div className="flex flex-col gap-3 p-3 rounded-md border bg-muted/30">
			<label className="flex items-center justify-between gap-2 cursor-pointer">
				<div className="flex flex-col gap-0.5">
					<span className="text-xs font-medium">Plan Mode</span>
					<span className="text-[10px] text-muted-foreground leading-tight">
						Splits long tasks into isolated subtasks to prevent context bloat. Applies on next task.
					</span>
				</div>
				<Switch checked={config.enabled} onCheckedChange={(enabled) => updateConfig({ enabled })} />
			</label>

			{config.enabled && (
				<div className="flex flex-col gap-3 pt-2 border-t border-border/50">
					<div className="grid grid-cols-2 gap-2">
						<div className="flex flex-col gap-1">
							<label htmlFor="plan-mode-planner-steps" className="text-xs text-muted-foreground">
								Planner Max Steps
							</label>
							<Input
								id="plan-mode-planner-steps"
								type="number"
								min={PLAN_MODE_LIMITS.plannerMaxSteps.min}
								max={PLAN_MODE_LIMITS.plannerMaxSteps.max}
								value={plannerStepsDraft}
								onChange={(e) => setPlannerStepsDraft(e.target.value)}
								onBlur={() => commitSteps('plannerMaxSteps')}
								onKeyDown={(e) => {
									if (e.key === 'Enter') {
										e.preventDefault()
										e.currentTarget.blur()
									}
								}}
								className="h-8 text-xs [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none [-moz-appearance:textfield]"
							/>
						</div>

						<div className="flex flex-col gap-1">
							<label htmlFor="plan-mode-subtask-steps" className="text-xs text-muted-foreground">
								Subtask Max Steps
							</label>
							<Input
								id="plan-mode-subtask-steps"
								type="number"
								min={PLAN_MODE_LIMITS.subtaskMaxSteps.min}
								max={PLAN_MODE_LIMITS.subtaskMaxSteps.max}
								value={subtaskStepsDraft}
								onChange={(e) => setSubtaskStepsDraft(e.target.value)}
								onBlur={() => commitSteps('subtaskMaxSteps')}
								onKeyDown={(e) => {
									if (e.key === 'Enter') {
										e.preventDefault()
										e.currentTarget.blur()
									}
								}}
								className="h-8 text-xs [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none [-moz-appearance:textfield]"
							/>
						</div>
					</div>

					<label className="flex items-center justify-between gap-2 cursor-pointer">
						<div className="flex flex-col gap-0.5">
							<span className="text-xs text-muted-foreground">
								Allow direct DOM actions in planner
							</span>
							<span className="text-[10px] text-muted-foreground leading-tight">
								Keep click/input tools available in planner (disabled by default to force isolation)
							</span>
						</div>
						<Switch
							checked={config.allowDirectDomActionsInPlanner}
							onCheckedChange={(allowDirectDomActionsInPlanner) =>
								updateConfig({ allowDirectDomActionsInPlanner })
							}
						/>
					</label>
				</div>
			)}
		</div>
	)
}
