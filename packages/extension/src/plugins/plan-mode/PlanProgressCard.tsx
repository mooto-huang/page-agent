import {
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Circle,
	Layers,
	ListTodo,
	Loader2,
	XCircle,
} from 'lucide-react'
import { useState } from 'react'

import { cn } from '@/lib/utils'

import type { PlanModeSnapshot, SubtaskRecord } from './controller'
import type { PlanItemStatus } from './prompts'

function PlanItemIcon({ status }: { status: PlanItemStatus }) {
	switch (status) {
		case 'completed':
			return <CheckCircle2 className="size-3.5 text-green-500 shrink-0 mt-0.5" />
		case 'in_progress':
			return <Loader2 className="size-3.5 text-blue-500 animate-spin shrink-0 mt-0.5" />
		case 'failed':
			return <XCircle className="size-3.5 text-destructive shrink-0 mt-0.5" />
		case 'pending':
		default:
			return <Circle className="size-3.5 text-muted-foreground/60 shrink-0 mt-0.5" />
	}
}

export function PlanProgressCard({ snapshot }: { snapshot: PlanModeSnapshot | null }) {
	const [expanded, setExpanded] = useState(true)

	if (!snapshot?.enabled || snapshot.items.length === 0) {
		return null
	}

	const total = snapshot.items.length
	const completed = snapshot.items.filter((i) => i.status === 'completed').length
	const failed = snapshot.items.filter((i) => i.status === 'failed').length
	const pct = Math.round((completed / total) * 100)

	return (
		<div className="border-b bg-muted/20 px-3 py-2">
			<button
				type="button"
				onClick={() => setExpanded((prev) => !prev)}
				className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
			>
				<div className="flex items-center gap-1.5 min-w-0">
					<ListTodo className="size-3.5 text-blue-500 shrink-0" />
					<span className="text-[11px] font-semibold tracking-wide text-foreground">
						Plan Progress
					</span>
					<span className="text-[10px] font-mono text-muted-foreground">
						{completed}/{total}
					</span>
					{failed > 0 && (
						<span className="text-[10px] font-mono text-destructive">({failed} failed)</span>
					)}
				</div>
				<div className="flex items-center gap-2 shrink-0">
					<div className="w-16 h-1.5 rounded-full bg-muted overflow-hidden">
						<div
							className={cn(
								'h-full transition-all duration-300',
								failed > 0 ? 'bg-amber-500' : 'bg-green-500'
							)}
							style={{ width: `${pct}%` }}
						/>
					</div>
					{expanded ? (
						<ChevronDown className="size-3.5 text-muted-foreground" />
					) : (
						<ChevronRight className="size-3.5 text-muted-foreground" />
					)}
				</div>
			</button>

			{expanded && (
				<ul className="mt-2 space-y-1.5 max-h-44 overflow-y-auto pr-1">
					{snapshot.items.map((item) => (
						<li key={item.id} className="flex items-start gap-2 text-[11px] leading-snug">
							<PlanItemIcon status={item.status} />
							<div className="min-w-0 flex-1">
								<div
									className={cn(
										'text-foreground/90',
										item.status === 'completed' && 'text-muted-foreground'
									)}
								>
									<span className="font-mono text-[10px] text-muted-foreground mr-1">
										[{item.id}]
									</span>
									<span>{item.title}</span>
								</div>
								{item.note && (
									<div className="text-[10px] text-muted-foreground/80 line-clamp-1">
										{item.note}
									</div>
								)}
							</div>
						</li>
					))}
				</ul>
			)}
		</div>
	)
}

export function SubtaskStatusBadge({ status }: { status: SubtaskRecord['status'] }) {
	const styles: Record<SubtaskRecord['status'], string> = {
		running: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30',
		completed: 'bg-green-500/10 text-green-600 dark:text-green-400 border-green-500/30',
		failed: 'bg-destructive/10 text-destructive border-destructive/30',
		max_steps: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
		error: 'bg-destructive/10 text-destructive border-destructive/30',
		aborted: 'bg-muted text-muted-foreground border-border',
	}

	return (
		<span
			className={cn(
				'text-[9px] font-medium uppercase px-1.5 py-0.5 rounded border',
				styles[status]
			)}
		>
			{status.replace('_', ' ')}
		</span>
	)
}

export function LiveSubtaskCard({
	record,
	children,
}: {
	record: SubtaskRecord
	children?: React.ReactNode
}) {
	const [expanded, setExpanded] = useState(true)

	return (
		<div className="rounded-lg border-l-2 border-l-indigo-500/60 border bg-muted/30 p-2.5">
			<button
				type="button"
				onClick={() => setExpanded((prev) => !prev)}
				className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
			>
				<div className="flex items-center gap-1.5 min-w-0">
					<Layers className="size-3.5 text-indigo-500 shrink-0" />
					<span className="text-[11px] font-semibold text-foreground truncate">
						Subtask #{record.subtaskNumber}: {record.goal}
					</span>
				</div>
				<div className="flex items-center gap-1.5 shrink-0">
					<span className="text-[10px] font-mono text-muted-foreground">
						{record.stepsUsed}/{record.maxSteps}
					</span>
					<SubtaskStatusBadge status={record.status} />
					{expanded ? (
						<ChevronDown className="size-3 text-muted-foreground" />
					) : (
						<ChevronRight className="size-3 text-muted-foreground" />
					)}
				</div>
			</button>

			{expanded && children && (
				<div className="mt-2 pl-2.5 border-l border-border/60 space-y-2">{children}</div>
			)}
		</div>
	)
}
