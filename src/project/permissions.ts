import { useLayoutEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { target, type Project, type Thread } from '../chat/state'
import type { Service } from '../models/services'
import { message } from '../run'

import { needsGrant, supportsTools, type Policy } from './modes'

// The grant stays in memory. Changing the effective task revokes even in-flight proposals.
export function usePermissions(
  thread: Thread,
  project: Project | undefined,
  service: Service | undefined,
  patch: (fields: Partial<Thread>) => void,
) {
  const [grant, setGrant] = useState<{ scope: string; id: string; policy: Policy }>()
  const [noTests, setNoTests] = useState('')
  const [waiting, wait] = useState(false)
  const [error, report] = useState('')
  const scope = JSON.stringify([
    thread.id,
    project?.id,
    project?.path,
    thread.generation,
    service && target(service),
    thread.engine,
  ])
  const destination =
    project && service ? JSON.stringify([project.id, project.path, target(service)]) : ''
  const inCode = thread.mode === 'code' && !thread.readonlyCode
  const token = inCode && grant?.scope === scope ? grant.id : undefined
  const current = useRef<string | undefined>(undefined)
  const policy: Policy = !inCode
    ? 'read'
    : token && grant
      ? grant.policy
      : noTests === scope
        ? 'patch'
        : 'batch'
  useLayoutEffect(() => {
    if (!inCode || noTests !== scope) setNoTests('')
  }, [scope, inCode, noTests])
  useLayoutEffect(() => {
    current.current = token
    if (grant && !token) {
      setGrant(undefined)
      void invoke('project_auto', { path: null, thread: null }).catch((e) => report(message(e)))
    }
  }, [grant, token])
  async function choose(next: Policy) {
    if (waiting) return false
    if (next === policy) {
      if (next === 'read' && !thread.readonlyCode) patch({ readonlyCode: true })
      return true
    }
    report('')
    wait(true)
    try {
      if (needsGrant(next)) {
        if (next === 'full' && !supportsTools(thread.engine))
          throw Error('请选择 Pi、Codex、Claude Code 或 dsh')
        if (!project) throw Error('请先选择项目')
        const id = await invoke<string>('project_auto', {
          path: project.path,
          thread: thread.id,
          mode: next,
        })
        if (!id) throw Error('未获得会话授权')
        setGrant({ scope, id, policy: next })
      } else if (grant) {
        await invoke('project_auto', { path: null, thread: null })
        setGrant(undefined)
      }
      setNoTests(next === 'patch' ? scope : '')
      patch({
        readonlyCode: next === 'read',
        ...(next !== 'read' && thread.mode !== 'code' ? { mode: 'code', agent: '' } : {}),
      })
      return true
    } catch (e) {
      if (needsGrant(next)) setGrant(undefined)
      report(message(e))
      return false
    } finally {
      wait(false)
    }
  }
  return {
    policy,
    destination,
    token,
    choose,
    waiting,
    error,
    current,
    clear: () => {
      setGrant(undefined)
      setNoTests('')
      report('')
    },
  }
}
