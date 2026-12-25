// Bounded local publication: current + one previous; no random staging archives.
// A durable journal recovers interrupted swaps on the next invocation.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const save = (path, value) => {
  writeFileSync(path + '.new', JSON.stringify(value, null, 2) + '\n')
  renameSync(path + '.new', path)
}
function identity(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}
export function inUse(path) {
  if (!existsSync(path)) return false
  if (process.platform === 'win32') {
    // Windows itself rejects removal of a directory/executable with live open
    // handles. Check process references first, then let rm report sharing errors.
    const script =
      "$ErrorActionPreference='Stop'; $p=$env:WORKBENCH_GC_PATH; Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($p,[System.StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.Contains($p)) } | ForEach-Object { $_.ProcessId }"
    return !!execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      env: { ...process.env, WORKBENCH_GC_PATH: resolve(path) + '\\' },
    }).trim()
  }
  const processes = execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8' })
  if (processes.split('\n').some((line) => line.includes(resolve(path) + '/'))) return true
  // Also protects cwd, loaded resources and children whose command is just node.
  try {
    return !!execFileSync('lsof', ['-t', '+D', resolve(path)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (e) {
    if (e.status === 1 && !e.stdout?.toString().trim() && !e.stderr?.toString().trim()) return false
    throw Error('Cannot determine directory users: ' + path, { cause: e })
  }
}
export function publicationPaths(destination, workspace = process.cwd()) {
  const key = createHash('sha256').update(resolve(destination)).digest('hex').slice(0, 20)
  const slot = resolve(workspace, '.tmp/lifecycle', key)
  return {
    slot,
    next: join(slot, 'next'),
    prior: join(slot, 'pending-prior'),
    previous: join(slot, 'previous'),
    journal: join(slot, 'journal.json'),
    lock: join(slot, 'lock'),
  }
}
export function publish(destination, prepare, { workspace = process.cwd(), verify = () => {} } = {}) {
  destination = resolve(destination)
  const p = publicationPaths(destination, workspace)
  mkdirSync(p.slot, { recursive: true })
  const owner = join(p.lock, 'owner.json')
  try {
    mkdirSync(p.lock)
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    // An empty/incomplete lock is ambiguous; never steal it.
    if (!existsSync(owner)) throw Error('Incomplete publication lock: ' + p.lock)
    const old = json(owner)
    if (identity(old.pid) === old.start) throw Error('Publication active: PID ' + old.pid)
    rmSync(p.lock, { recursive: true })
    mkdirSync(p.lock)
  }
  save(owner, { pid: process.pid, start: identity(process.pid), destination })
  const remove = (path) => {
    if (inUse(path)) throw Error('Directory still in use: ' + path)
    rmSync(path, { recursive: true, force: true })
  }
  const recover = () => {
    if (!existsSync(p.journal)) return
    const state = json(p.journal)
    if (state.destination !== destination) throw Error('Publication journal mismatch')
    if (state.committed) {
      if (existsSync(p.prior)) {
        remove(p.previous)
        renameSync(p.prior, p.previous)
      }
    } else if (existsSync(p.prior)) {
      remove(destination)
      renameSync(p.prior, destination)
    } else if (!state.hadCurrent && !existsSync(p.next)) {
      remove(destination)
    }
    remove(p.next)
    rmSync(p.journal)
  }
  let settled = false
  const finish = (status, error) => {
    if (settled) return
    try {
      recover()
      save(join(p.slot, 'receipt.json'), {
        destination,
        previous: existsSync(p.previous) ? p.previous : null,
        pid: process.pid,
        status,
        error: error?.message,
        finished: new Date().toISOString(),
      })
    } finally {
      settled = true
      rmSync(p.lock, { recursive: true })
    }
  }
  // Synchronous copy/sign/rename sections cannot dispatch JS signal callbacks.
  // The journal handles a hard interruption; exit handles normal exceptions.
  const onExit = () => {
    if (!settled) finish('interrupted')
  }
  process.once('exit', onExit)
  try {
    recover()
    for (const path of [destination, p.previous, p.next])
      if (inUse(path)) throw Error('Close directory users before publishing: ' + path)
    remove(p.next)
    save(p.journal, { destination, hadCurrent: existsSync(destination), committed: false })
    prepare(p.next)
    verify(p.next)
    mkdirSync(resolve(destination, '..'), { recursive: true })
    // Recheck after potentially slow signing/copying.
    if (inUse(destination)) throw Error('Destination became active: ' + destination)
    if (existsSync(destination)) renameSync(destination, p.prior)
    renameSync(p.next, destination)
    verify(destination)
    save(p.journal, { destination, committed: true })
    finish('success')
    return {
      destination,
      previous: existsSync(p.previous) ? p.previous : null,
      receipt: join(p.slot, 'receipt.json'),
    }
  } catch (e) {
    finish('failed', e)
    throw e
  } finally {
    process.off('exit', onExit)
  }
}
