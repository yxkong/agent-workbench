import { previewTable, render, verifyTable } from './author'
import { maxExcelBytes } from './workbookLimits'
import type { ExcelWorkerReply, ExcelWorkerRequest } from './desktopReader'

self.onmessage = async ({ data }: MessageEvent<ExcelWorkerRequest>) => {
  let reply: ExcelWorkerReply
  try {
    if (data.kind === 'render') {
      const bytes = await render(data.text, {}, data.maxRows)
      if (bytes.length > maxExcelBytes) throw Error('工作簿超过大小限制。')
      await verifyTable(data.text, bytes, data.maxRows)
      reply = { kind: 'render', bytes }
    } else if (data.kind === 'preview') {
      if (data.bytes.length > maxExcelBytes) throw Error('工作簿超过大小限制。')
      reply = { kind: 'preview', rows: await previewTable(data.bytes) }
    } else {
      reply = { kind: 'failed' }
    }
  } catch {
    reply = { kind: 'failed' }
  }
  self.postMessage(reply)
}
