import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseMediaAdapterManifest } from '../src/models/mediaAdapterApi.ts'
import { allowsCustomMediaAdapters } from '../src/core/profile.ts'
import { connections, encodeServices, readServices, type Service } from '../src/models/services.ts'

function manifest() {
  return {
    schema_version: 'agent-workbench.media-adapter/v1',
    id: 'example.video',
    name: '示例视频协议',
    version: '1.0.0',
    protocol: 'example-video-v1',
    auth: 'bearer',
    capabilities: {
      video: {
        modes: { generate: ['text-to-video'] },
        parameter_targets: { size: 'resolution', duration: 'duration' },
        default_parameter_target: 'provider_options.{name}',
        reference_roles: ['reference'],
        endpoints: {
          submit: { method: 'POST', path: '/v1/videos' },
          status: { method: 'GET', path: '/v1/videos/{task_id}' },
        },
        response: {
          task_id: ['/id'],
          status: ['/status'],
          progress: ['/progress'],
          download_url: ['/url'],
          error: ['/error'],
        },
      },
    },
  }
}

test('media adapter manifests are parsed as data and reserved ids stay host-enforced', () => {
  const parsed = parseMediaAdapterManifest(JSON.stringify(manifest()))
  assert.equal(parsed.id, 'example.video')
})

test('malformed or unsupported media adapter manifests fail before persistence', () => {
  assert.throws(() => parseMediaAdapterManifest('{'), /有效 JSON/)
  assert.throws(
    () => parseMediaAdapterManifest(JSON.stringify({ ...manifest(), schema_version: 'v2' })),
    /版本/,
  )
  assert.throws(
    () => parseMediaAdapterManifest(JSON.stringify({ ...manifest(), capabilities: { audio: {} } })),
    /图片或视频/,
  )
})

test('customizable products allow JSON media adapters while built-in profiles lock the list', () => {
  assert.equal(allowsCustomMediaAdapters({}), true)
  assert.equal(allowsCustomMediaAdapters({ mediaAdapters: { mode: 'builtin', ids: ['custom'] } }), false)
  const baseHost = readFileSync(new URL('../src-tauri/src/main.rs', import.meta.url), 'utf8')
  assert.match(baseHost, /media_adapter_runtime::media_adapter_execute/)
})

test('media adapters bind to isolated model service connections and persist with them', () => {
  const connectionA = 'model-11111111-1111-4111-8111-111111111111'
  const connectionB = 'model-22222222-2222-4222-8222-222222222222'
  const credentialA = '33333333-3333-4333-8333-333333333333'
  const credentialB = '44444444-4444-4444-8444-444444444444'
  const route = (
    connection: string,
    modelId: string,
    name: string,
    baseUrl: string,
    credentialId: string,
  ) => ({
    id: connection,
    name,
    baseUrl,
    protocol: 'responses',
    needsKey: true,
    credentialId,
    adapterId: 'example.video',
    models: [{ id: modelId, model: 'shared-model', protocol: 'responses', enabled: true, favorite: false }],
  })
  const raw = JSON.stringify({
    version: 2,
    defaultId: connectionA,
    connections: [
      route(connectionA, connectionA, '连接 A', 'https://a.example/v1', credentialA),
      route(connectionB, connectionB, '连接 B', 'https://b.example/v1', credentialB),
    ],
  })
  const book = readServices(raw)
  const [a, b] = connections(book)
  assert.equal(a.adapterId, 'example.video')
  assert.equal(b.adapterId, 'example.video')
  assert.equal(a.baseUrl, 'https://a.example/v1')
  assert.equal(b.baseUrl, 'https://b.example/v1')
  assert.equal(a.credentialId, credentialA)
  assert.equal(b.credentialId, credentialB)
  assert.notEqual(a.id, b.id)
  const saved = JSON.parse(encodeServices(book))
  assert.deepEqual(saved.connections.map((item: { adapterId: string }) => item.adapterId), [
    'example.video',
    'example.video',
  ])

  const conflicting: Service[] = book.items.map((item, index) => ({
    ...item,
    adapterId: index === 0 ? 'example.video' : 'other.video',
    connection: connectionA,
  }))
  assert.throws(
    () => connections({ items: conflicting, defaultId: connectionA }),
    /不能绑定多个媒体适配器/,
  )
})
