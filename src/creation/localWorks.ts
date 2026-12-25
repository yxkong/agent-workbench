import { createStore } from 'idb-keyval'

// Media and Office versions use the same local works store with separate key namespaces.
let store: ReturnType<typeof createStore> | undefined
export const localWorks = () => (store ??= createStore('workbench-creative', 'works'))

export async function workDigest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
