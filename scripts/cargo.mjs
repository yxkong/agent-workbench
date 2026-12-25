// Shared Cargo settings for local checks and desktop builds.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { temporaryRun } from './temporary-run.mjs'

export const root = fileURLToPath(new URL('..', import.meta.url))
export function cargoEnv(product = 'base', env = process.env, workspace = env.WORKBENCH_BUILD_ROOT || root) {
  if (product !== 'base') throw Error('Unknown Cargo product')
  const result = {
    ...env,
    CARGO_TARGET_DIR: resolve(workspace, '.tmp/cargo'),
    CARGO_PROFILE_DEV_DEBUG: '0',
    CARGO_PROFILE_TEST_DEBUG: '0',
    CARGO_INCREMENTAL: '0',
  }
  if (process.platform === 'darwin') {
    const config = JSON.parse(readFileSync(resolve(root, 'src-tauri/tauri.conf.json'), 'utf8'))
    result.MACOSX_DEPLOYMENT_TARGET = config.bundle?.macOS?.minimumSystemVersion || (process.arch === 'arm64' ? '11.0' : '10.13')
  }
  return result
}
export async function cargo(product, args) {
  if (product !== 'base') throw Error('Unknown Cargo product')
  const env = cargoEnv(product)
  const run = temporaryRun('cargo-' + product, root)
  run.artifact(env.CARGO_TARGET_DIR, 'Reusable Cargo target; retained independently of temporary run')
  const [command = 'test', ...flags] = args
  const child = run.track(
    spawn('cargo', [command, '--locked', '--manifest-path', 'src-tauri/Cargo.toml', ...flags], {
      cwd: root, env, stdio: 'inherit', detached: process.platform !== 'win32',
    }),
    process.platform !== 'win32',
  )
  try {
    return await new Promise((res, rej) => {
      child.once('error', rej)
      child.once('exit', (code) => res(code ?? 1))
    })
  } finally {
    await run.stop()
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await cargo('base', process.argv.slice(2))
