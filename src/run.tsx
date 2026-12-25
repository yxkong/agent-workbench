import { useEffect, useRef, useState } from 'react'
import { Check, CircleX, LoaderCircle } from 'lucide-react'
import type { Job, Event } from './core/runtime'

export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function useJob<T>(job: Job) {
  const active = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [states, setStates] = useState<Event['state'][]>([])
  const [error, setError] = useState('')
  const [result, setResult] = useState<T | null>(null)
  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [],
  )
  function reset() {
    active.current?.abort()
    active.current = null
    setBusy(false)
    setResult(null)
    setError('')
    setStates([])
  }
  async function run(data: unknown) {
    reset()
    const token = new AbortController()
    active.current = token
    setBusy(true)
    try {
      const out = await job.run(data, token.signal, ({ index, state }) => {
        if (active.current === token)
          setStates((old) => {
            const next = [...old]
            next[index] = state
            return next
          })
      })
      if (active.current === token) setResult(out as T)
    } catch (e) {
      if (active.current === token)
        setError(
          token.signal.aborted
            ? job.usesModel
              ? '已停止等待，服务可能已处理请求。'
              : '已取消，可重新运行'
            : message(e),
        )
    } finally {
      if (active.current === token) {
        setBusy(false)
        active.current = null
      }
    }
  }
  return { run, reset, cancel: () => active.current?.abort(), result, error, busy, states }
}

export function Steps({ job, states = [] }: { job: Job; states?: Event['state'][] }) {
  return (
    <ol className="steps" aria-label="工作流程">
      {job.steps.map(({ label }, i) => (
        <li key={i} className={states[i]}>
          <span>
            {states[i] === 'done' ? (
              <Check />
            ) : states[i] === 'running' ? (
              <LoaderCircle className="spin" />
            ) : states[i] ? (
              <CircleX />
            ) : (
              i + 1
            )}
          </span>
          {label}
        </li>
      ))}
    </ol>
  )
}
