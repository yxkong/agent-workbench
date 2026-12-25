import { spawn } from 'node:child_process'
import { temporaryRun } from './temporary-run.mjs'
import { cargoEnv, root } from './cargo.mjs'

export async function desktopRun(product, executable, cwd = root) {
  const run = temporaryRun('desktop-' + product, root)
  run.artifact(executable, 'Desktop build in shared Cargo target; owned until this command exits')
  const child = run.track(
    spawn(executable, [], {
      cwd,
      env: cargoEnv(product),
      stdio: 'inherit',
      detached: process.platform !== 'win32',
    }),
    process.platform !== 'win32',
  )
  try {
    const code = await new Promise((res, rej) => {
      child.once('error', rej)
      child.once('exit', (code) => res(code ?? 1))
    })
    if (code !== 0) process.exitCode = code
  } finally {
    await run.stop()
  }
}
