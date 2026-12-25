import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { accessSync, constants, cpSync } from 'node:fs'
import { publish } from './lifecycle.mjs'

// Local installer: ad hoc signature, atomic swap with one retained previous build.
export function install(target, name, profile = 'debug') {
  const verify = (app) => {
    const executable = execFileSync(
      '/usr/libexec/PlistBuddy',
      ['-c', 'Print :CFBundleExecutable', join(app, 'Contents/Info.plist')],
      { encoding: 'utf8' },
    ).trim()
    if (!/^[a-zA-Z0-9_.-]+$/.test(executable)) throw Error('Invalid bundle executable')
    accessSync(join(app, 'Contents/MacOS', executable), constants.X_OK)
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
  }
  const app = name + '.app'
  const to = resolve('dist/macos', app)
  const result = publish(
    to,
    (next) => {
      cpSync(join(target, profile, 'bundle/macos', app), next, {
        recursive: true,
        verbatimSymlinks: true,
      })
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', next])
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', next])
    },
    { verify },
  )
  console.log('Installed ' + to + ' (' + profile + ')', result.previous ? 'prior=' + result.previous : '')
  return result
}
