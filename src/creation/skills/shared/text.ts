export function lines(text: string) {
  if (!text.trim() || text.length > 60000) throw Error('请提供 1 至 60000 字符的内容')
  const body = text
    .split(/\r?\n/)
    .map((s) => s.replace(/\*\*/g, '').trim())
    .filter((s) => s && !s.startsWith('~~~') && !s.startsWith('\x60\x60\x60'))
  if (!body.length) throw Error('未获得可用正文')
  return body
}

export function pageNumber(raw: string) {
  const digits = '零一二三四五六七八九'
  const value = raw.replace('两', '二')
  if (/^\d+$/.test(value)) return Number(value)
  if (!/^(?:[一二三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)$/.test(value)) return 0
  const [left, right] = value.split('十')
  return right === undefined
    ? digits.indexOf(left)
    : 10 * digits.indexOf(left || '一') + digits.indexOf(right || '零')
}
