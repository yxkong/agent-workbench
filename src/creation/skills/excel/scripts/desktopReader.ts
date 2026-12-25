import { maxExcelBytes } from './workbookLimits'

export type ExcelWorkerRequest = { kind: 'render'; text: string; maxRows?: number } | { kind: 'preview'; bytes: Uint8Array }
export type ExcelWorkerReply =
  | { kind: 'render'; bytes: Uint8Array }
  | { kind: 'preview'; rows: string[][] }
  | { kind: 'failed' }


function run(request: ExcelWorkerRequest): Promise<ExcelWorkerReply> {
  return new Promise((resolve, reject) => {
    // One scoped worker owns each readback. No late or cross-task replies can reach the host.
    const worker = new Worker(new URL('./desktopReader.worker.ts', import.meta.url))
    const fail = () => finish({ kind: 'failed' })
    const watchdog = setTimeout(fail, 15_000)
    function finish(reply: ExcelWorkerReply) {
      clearTimeout(watchdog)
      worker.terminate()
      if (reply.kind === request.kind) resolve(reply)
      else reject(new Error('工作簿回读未完成。'))
    }
    worker.onmessage = (event: MessageEvent<ExcelWorkerReply>) => finish(event.data)
    worker.onerror = fail
    worker.onmessageerror = fail
    try {
      // A preview still owns the original host bytes for export. Do not transfer its buffer.
      worker.postMessage(request)
    } catch {
      fail()
    }
  })
}

export async function renderVerifiedExcel(text: string, maxRows?: number) {
  const reply = await run({ kind: 'render', text, maxRows })
  if (reply.kind !== 'render' || !(reply.bytes instanceof Uint8Array) ||
      reply.bytes.length === 0 || reply.bytes.length > maxExcelBytes) {
    throw Error('工作簿回读未完成。')
  }
  return reply.bytes
}

export async function previewExcel(bytes: Uint8Array) {
  if (bytes.length === 0 || bytes.length > maxExcelBytes) throw Error('工作簿大小不符合预览要求。')
  const reply = await run({ kind: 'preview', bytes: bytes.slice() })
  if (reply.kind !== 'preview') throw Error('工作簿回读未完成。')
  return reply.rows
}
