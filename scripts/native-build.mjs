import { spawnSync } from 'node:child_process'
import { cargoEnv, root } from './cargo.mjs'

export function nativeBuild({
  product = 'base',
  profile = 'debug',
  bundle = true,
  config,
  env = process.env,
}) {
  if (product !== 'base') throw Error('Unknown product')
  if (!['debug', 'release'].includes(profile)) throw Error('Unknown build profile')
  const buildEnv = cargoEnv(product, env)
  if (process.platform === 'darwin')
    config = {
      ...config,
      bundle: {
        ...config?.bundle,
        macOS: { ...config?.bundle?.macOS, minimumSystemVersion: buildEnv.MACOSX_DEPLOYMENT_TARGET },
      },
    }
  const args = [
    'node_modules/@tauri-apps/cli/tauri.js',
    'build',
    ...(profile === 'debug' ? ['--debug'] : []),
    ...(bundle
      ? ['--bundles', process.platform === 'darwin' ? 'app' : process.platform === 'win32' ? 'nsis' : 'deb']
      : ['--no-bundle']),
    '--config',
    JSON.stringify(config),
  ]
  const result = spawnSync(process.execPath, args, { cwd: root, env: buildEnv, stdio: 'inherit' })
  if (result.error || result.status !== 0)
    throw Error('Native build failed', { cause: result.error ?? result.signal ?? result.status })
  return buildEnv.CARGO_TARGET_DIR
}
