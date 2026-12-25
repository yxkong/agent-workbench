import type { ReactNode } from 'react'
import { SlidersHorizontal, Workflow } from 'lucide-react'
import type { Event, Job } from './core/runtime'
import { Steps } from './run'

type Props = {
  job: Job
  states: Event['state'][]
  children: ReactNode
  title: string
  tag?: string
  controls: ReactNode
  actions: ReactNode
  showFlow?: boolean
  statusLabel?: string
  className?: string
}

export function WorkspaceLayout({
  job,
  states,
  children,
  title,
  tag,
  controls,
  actions,
  showFlow = true,
  statusLabel,
  className = '',
}: Props) {
  const status = states.includes('failed')
    ? '执行失败'
    : states.includes('cancelled')
      ? '已取消'
      : !states.length
        ? job.steps.length + ' 个步骤'
        : states.at(-1) === 'done' && states.length === job.steps.length
          ? '已完成'
          : '执行中'
  return (
    <div className={'columns ' + className}>
      <div className="stage">
        {children}
        {showFlow && (
          <section className="card flow">
            <header>
              <h3>
                <Workflow />
                执行流程
              </h3>
              <span aria-live="polite">{statusLabel ?? status}</span>
            </header>
            <Steps job={job} states={states} />
          </section>
        )}
      </div>
      <section className="card options">
        <header>
          <h3>
            <SlidersHorizontal />
            {title}
          </h3>
          {tag && <small>{tag}</small>}
        </header>
        {controls}
        <div className="actions">{actions}</div>
      </section>
    </div>
  )
}
