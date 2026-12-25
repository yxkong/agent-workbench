import { style } from './style.ts'

export const designs = [
  { id: 'journal', name: '松绿日落 · 观点简报', guide: '先给结论，再分屏呈现证据与行动。' },
  {
    id: 'ledger',
    name: '靛蓝网格 · 数据报告',
    guide: '先给结论，数据对照使用同单位、两列的数值表，写明口径。',
  },
  { id: 'folio', name: '绛红纸本 · 编辑特写', guide: '用短标题、导语、引文与段落建立阅读层次。' },
] as const
export function chooseDesign(prompt: string) {
  return (
    designs.find((d) => prompt.includes(d.name.slice(0, 4))) ??
    (/数据|指标|对比|运营|看板/.test(prompt)
      ? designs[1]
      : /编辑|杂志|人物|故事/.test(prompt)
        ? designs[2]
        : designs[0])
  )
}

export function designStyle(id: string, custom?: { dark?: string; accent?: string; font?: string }) {
  const cover = ':is(.cover,.cover-long)'
  const extra =
    id === 'ledger'
      ? 'section{background:#f3f6ff;color:#131f42}' +
        cover +
        '{background:#101e49;color:#f5fbff}' +
        cover +
        ' header,' +
        cover +
        ' strong{color:#9bdef9}' +
        cover +
        ':before{right:4%;width:29%;border-radius:0;background:repeating-linear-gradient(90deg,#84cffa 0 9%,transparent 9% 12%);clip-path:polygon(0 72%,25% 72%,25% 53%,50% 53%,50% 31%,75% 31%,75% 0,100% 0,100% 100%,0 100%)}' +
        cover +
        ':after{display:none}strong,li:before,th{color:#224da4}.bar{background-image:linear-gradient(90deg,#80b9ff var(--width),transparent 0)}.feature h2,.paper h2{font-family:inherit}.feature h2:before,.paper h2:before{background:#3266ff}'
      : id === 'folio'
        ? 'section{background:#fffbf4;color:#3b1824}h1,h2,blockquote{font-family:"Songti SC",serif}' +
          cover +
          '{background:#49132b;color:#fff5e2}' +
          cover +
          ' header,' +
          cover +
          ' strong{color:#ffd4a0}' +
          cover +
          ':before{right:-4%;width:36%;border-radius:60% 60% 0 0;background:repeating-radial-gradient(ellipse at bottom,#ffc18d 0 .35cqw,transparent .36cqw 1.6cqw)}' +
          cover +
          ':after{display:none}strong,li:before,th{color:#982948}.feature h2:before,.paper h2:before{background:#982948}'
        : ''
  const css = style + extra
  return !custom
    ? css
    : css +
        (custom.dark ? cover + '{background:#' + custom.dark + '}' : '') +
        (custom.accent
          ? 'strong,li:before,th{color:#' +
            custom.accent +
            '}.feature h2:before,.paper h2:before{background:#' +
            custom.accent +
            '}'
          : '') +
        (custom.font ? 'main{font-family:"' + custom.font + '",system-ui}' : '')
}
