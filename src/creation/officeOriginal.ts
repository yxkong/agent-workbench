import { del, get, set } from 'idb-keyval'
import { localWorks, workDigest } from './localWorks.ts'
import type { FileKind } from './office.ts'

type OfficeRef = { product: string; turn: string }
type Original = { kind: FileKind; digest: string; blob: Blob }
const key = ({ product, turn }: OfficeRef) => 'office:' + product + ':' + turn
const absent = '找不到已交付的原文件或摘要不符。正文仍可查看，不会重新制作。'

export async function retainOfficeOriginal(ref: OfficeRef, kind: FileKind, bytes: Uint8Array) {
  if (!bytes.byteLength || bytes.byteLength > 24 * 1024 * 1024) throw Error('原件大小不受支持。')
  const blob = new Blob([Uint8Array.from(bytes)])
  const value = { kind, digest: await workDigest(await blob.arrayBuffer()), blob }
  await set(key(ref), value, localWorks())
  return value.digest
}

export async function readOfficeOriginal(ref: OfficeRef, kind: FileKind, digest: string) {
  const original = await get<Original>(key(ref), localWorks())
  if (original?.kind !== kind || original.digest !== digest || !(original.blob instanceof Blob))
    throw Error(absent)
  const bytes = await original.blob.arrayBuffer()
  if (await workDigest(bytes) !== digest) throw Error(absent)
  return new Uint8Array(bytes)
}

export const discardOfficeOriginal = (ref: OfficeRef) => del(key(ref), localWorks())
