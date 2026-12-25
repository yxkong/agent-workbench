import { install } from './macos.mjs'
import { cargoEnv } from './cargo.mjs'
import { nativeBuild } from './native-build.mjs'
import { desktopRun } from './desktop-run.mjs'
import { build, createServer } from 'vite'
import { validateProfile } from '../src/core/profile.ts'
import { spawnSync } from 'node:child_process'
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const [, , action, id = 'base', edition] = process.argv
if (!/^[a-z][a-z0-9-]*$/.test(id)) throw Error('产品标识无效')
const dir = resolve('products', id)
const { name, identifier } = validateProfile(JSON.parse(readFileSync(join(dir, 'product.json'), 'utf8')))
const options = {
  resolve: {
    alias: { '@product': join(dir, 'index.ts') },
    dedupe: ['react', 'react-dom', 'lucide-react', '@tauri-apps/api'],
  },
  plugins: [
    {
      name: 'title',
      transformIndexHtml: (html) =>
        html.replace('<title>Agent Workbench</title>', '<title>' + name + '</title>'),
    },
  ],
  build: { outDir: 'dist/' + id, target: 'es2022' },
  server: { host: '127.0.0.1' },
}
function exec(program, args) {
  const r = spawnSync(program, args, { stdio: 'inherit' })
  if (r.error) throw r.error
  if (r.status !== 0) process.exit(r.status ?? 1)
}
const adapter = join(dir, 'build.mjs')
if (edition && !existsSync(adapter)) throw Error('此产品不支持额外的安装选项')
if (action === 'dev') {
  const server = await createServer(options)
  await server.listen()
  server.printUrls()
} else {
  // Only check modules reachable from this edition. Other products may not be installed.
  mkdirSync('.tmp', { recursive: true })
  const project = '.tmp/tsconfig-' + id + '.json'
  writeFileSync(
    project,
    JSON.stringify({
      extends: '../tsconfig.json',
      compilerOptions: { paths: { '@product': ['../products/' + id + '/index.ts'] } },
      include: ['../src/main.tsx'],
    }),
  )
  if (edition !== 'monitor') {
    exec(process.execPath, ['node_modules/typescript/bin/tsc', '--project', project])
    await build(options)
  }
  if (action !== 'build' && existsSync(adapter)) {
    const { native } = await import(pathToFileURL(adapter).href)
    await native({ action, edition, name, id, install })
  } else if (!['build', 'stage'].includes(action)) {
    const base = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'))
    const config = {
      identifier,
      productName: name,
      build: { frontendDist: '../dist/' + id },
      app: { windows: [{ ...base.app.windows[0], title: name }] },
      bundle: { icon: ['png', 'icns', 'ico'].map((ext) => '../products/' + id + '/icons/icon.' + ext) },
    }
    Object.assign(process.env, cargoEnv('base'))
    delete process.env.PULSE_EDITION
    nativeBuild({ config, bundle: action === 'bundle' })
    if (action === 'bundle' && process.platform === 'darwin') install(process.env.CARGO_TARGET_DIR, name)
    if (action === 'desktop')
      await desktopRun(
        'base',
        join(
          process.env.CARGO_TARGET_DIR,
          'debug/agent-workbench' + (process.platform === 'win32' ? '.exe' : ''),
        ),
      )
  }
}
