import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { inUse } from './lifecycle.mjs'

// This receipt is the handoff for a QA app and its disposable HOME/resources.
// Heavy data is removed on all normal exits. SIGKILL is recovered next time.
export function temporaryRun(name, workspace = process.cwd()) {
  if (!/^[a-z][a-z0-9-]+$/.test(name)) throw Error('Invalid run name')
  const slot = resolve(workspace, '.tmp/runs', name),
    work = join(slot, 'work')
  const lock = join(slot, 'lock'),
    record = join(slot, 'receipt.json')
  const start = (pid) => {
    try {
      if (process.platform === 'win32')
        return execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "$ErrorActionPreference='Stop'; (Get-Process -Id $env:WORKBENCH_RUN_PID).StartTime.ToUniversalTime().Ticks",
          ],
          { encoding: 'utf8', env: { ...process.env, WORKBENCH_RUN_PID: String(pid) } },
        ).trim()
      return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim()
    } catch {
      return ''
    }
  }
  mkdirSync(slot, { recursive: true })
  if (existsSync(lock)) {
    const old = JSON.parse(readFileSync(record))
    if (!Number.isSafeInteger(old.pid) || old.pid <= 0) throw Error('Cannot verify run owner: ' + record)
    const found = start(old.pid)
    let active = found && old.start ? found === old.start : true
    if (!found || !old.start) {
      try {
        // A missing timestamp can mean denied process inspection, not a dead owner.
        // Signal zero only checks existence and never changes the process.
        process.kill(old.pid, 0)
      } catch (error) {
        if (error.code === 'ESRCH') active = false
        else if (error.code !== 'EPERM') throw error
      }
    }
    if (active || inUse(work)) throw Error('Run still active: ' + record)
    rmSync(lock, { recursive: true })
  }
  if (inUse(work)) throw Error('Disposable directory still in use: ' + work)
  mkdirSync(lock)
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { mode: 0o700 })
  const receipt = {
    pid: process.pid,
    start: start(process.pid),
    purpose: name,
    work,
    status: 'running',
    processes: [],
    artifacts: [],
    retained: true,
  }
  const save = () => writeFileSync(record, JSON.stringify(receipt, null, 2) + '\n')
  save()
  const children = new Map()
  const groupLive = (pid) =>
    execFileSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' })
      .split('\n')
      .some((line) => {
        const [group, state] = line.trim().split(/\s+/)
        return Number(group) === pid && !state?.startsWith('Z')
      })
  const track = (child, group = false) => {
    children.set(child, group)
    receipt.processes.push({ pid: child.pid, start: start(child.pid), group, status: 'running' })
    save()
    child.once('exit', (code, signal) => {
      Object.assign(
        receipt.processes.find((p) => p.pid === child.pid),
        { status: 'exited', code, signal },
      )
      save()
    })
    return child
  }
  const stop = (signal = 'SIGTERM') => {
    for (const [child, group] of children) {
      if (!child.pid) continue
      try {
        if (group && groupLive(child.pid)) process.kill(-child.pid, signal)
        else if (child.exitCode === null && child.signalCode === null) child.kill(signal)
      } catch (e) {
        // macOS may report EPERM for a process group during its final zombie
        // transition. Ignore only when ps confirms it has no live members.
        if (e.code !== 'ESRCH' && !(group && e.code === 'EPERM' && !groupLive(child.pid))) throw e
      }
    }
  }
  const settle = async () => {
    stop()
    const live = () =>
      [...children].some(([child, group]) => {
        if (!child.pid) return false
        if (!group) return child.exitCode === null && child.signalCode === null
        return groupLive(child.pid)
      })
    const deadline = Date.now() + 2000
    while (live() && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50))
    stop('SIGKILL')
    await new Promise((res) => setTimeout(res, 50))
  }
  const cleanup = (code) => {
    stop()
    receipt.status = code === 0 ? 'success' : 'failed/interrupted'
    if (!inUse(work)) {
      rmSync(work, { recursive: true, force: true })
      receipt.retained = false
    }
    receipt.retention = receipt.retained
      ? 'Still in use; retire on next same-name run once users exit'
      : 'Receipt only; work removed'
    save()
    rmSync(lock, { recursive: true })
  }
  process.once('exit', cleanup)
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ])
    process.once(signal, () => {
      settle().finally(() => process.exit(code))
    })
  return {
    work,
    track,
    stop: settle,
    artifact(path, purpose) {
      receipt.artifacts.push({ path, purpose })
      save()
    },
  }
}
