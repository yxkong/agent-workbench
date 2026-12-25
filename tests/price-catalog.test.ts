import assert from 'node:assert/strict'
import test from 'node:test'
import { convert, matches, type Quote } from '../src/models/priceCatalog.ts'
import { meter, settings, saveRates } from '../src/chat/usage.ts'
import { modelKey, newService } from '../src/models/services.ts'

const q: Quote = {
  slug: 'vendor',
  model: 'flash',
  provider: 'Demo',
  input: 2,
  output: 8,
  read: 0.04,
  write: null,
  conditions: '',
  checked: null,
  sourceLevel: null,
  sourceUrl: null,
}
test('报价整条换算，保留空值和零价，原币不依赖汇率', () => {
  assert.deepEqual(convert(q, 'CNY', 'USD', 8), { input: 0.25, output: 1, read: 0.005 })
  assert.deepEqual(convert(q, 'USD', 'CNY', 8), { input: 16, output: 64, read: 0.32 })
  assert.deepEqual(convert({ ...q, write: 0 }, 'CNY', 'CNY', NaN), {
    input: 2,
    output: 8,
    read: 0.04,
    write: 0,
  })
  for (const rate of [0, -1, NaN, Infinity, 1e-12])
    assert.equal(convert(q, 'CNY', 'USD', rate), undefined)
  assert.equal(convert(q, 'USD', 'CNY', 1e9), undefined)
  const aliases = ['a/flash', 'FLASH', 'flash', 'flash-v4'].map((model) => ({ ...q, model }))
  assert.deepEqual(
    matches(aliases, 'flash').map((x) => x.model),
    ['flash', 'FLASH', 'a/flash', 'flash-v4'],
  )
})
test('保存只影响后续请求，按连接与账号隔离，协议共享，旧价格和损坏的出处兼容', () => {
  const data = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
    },
  })
  try {
    const service = {
      ...newService(),
      model: 'flash',
      connection: 'one',
      baseUrl: 'https://example.org/v1',
    }
    const old = { input: 3, output: 9 }
    data.set('wb.price.v2.' + modelKey(service), JSON.stringify(old))
    const active = meter(service)
    const sample = { input: 1e6, output: 0, read: 2, write: 0, requestId: null }
    saveRates(service, { input: 1, output: 2 }, 'USD')
    assert.equal(active(sample).estimate, 3)
    assert.equal(active(sample).currency, 'CNY')
    assert.equal(meter({ ...service, id: 'two', protocol: 'messages' })(sample).estimate, 1)
    assert.equal(meter({ ...service, connection: 'other' })(sample).estimate, null)
    saveRates({ ...service, owner: 'alpha' }, { input: 0, output: 0 }, 'CNY')
    assert.equal(meter({ ...service, owner: 'alpha' })(sample).estimate, 0)
    assert.equal(meter({ ...service, owner: 'beta' })(sample).estimate, null)
    data.set(
      'wb.price.v3.' + modelKey(service),
      JSON.stringify({ rates: old, currency: 'USD', reference: { model: {} } }),
    )
    assert.deepEqual(settings(service), { currency: 'USD', rates: old })
  } finally {
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})
