import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scheduleFrame } from '../src/frame.ts'

test('暂停动画时仍能显示首段并更新嵌入页，恢复时不重复执行，卸载后取消', async () => {
  const callbacks = []
  globalThis.requestAnimationFrame = (cb) => callbacks.push(cb)
  globalThis.cancelAnimationFrame = () => {}
  try {
    let deliveries = 0
    const next = () => scheduleFrame(() => deliveries++)
    next()
    next()()
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(deliveries, 1)
    for (const callback of callbacks) callback()
    assert.equal(deliveries, 1)
    next()
    callbacks.at(-1)()
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(deliveries, 2)
  } finally {
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
  }
})
