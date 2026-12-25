import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import { memo, Children, isValidElement, useState, type ReactNode } from 'react'
import { Copy, Check } from 'lucide-react'

function CodeBlock({ children }: { children?: ReactNode }) {
  const node = Children.toArray(children)[0]
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle')
  if (
    !isValidElement<{ className?: string; children?: ReactNode }>(node) ||
    typeof node.props.children !== 'string'
  )
    return <pre>{children}</pre>
  const code = node.props.children.replace(/\n$/, '')
  const lang = node.props.className?.match(/language-([a-z0-9_+#.-]{1,24})\b/i)?.[1] ?? '代码'
  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setState('done')
    } catch {
      setState('failed')
    }
    setTimeout(() => setState('idle'), 1800)
  }
  return (
    <div className="code-snippet">
      <div className="snippet-toolbar">
        <span>{lang}</span>
        <button type="button" onClick={() => void copy()} aria-label="复制代码">
          {state === 'done' ? <Check /> : <Copy />}
          {state === 'failed' ? '请手动复制' : state === 'done' ? '已复制' : '复制'}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  )
}

const components = {
  pre: CodeBlock,
  table: ({ children }: { children?: ReactNode }) => (
    <div className="table-scroll">
      <table>{children}</table>
    </div>
  ),
}
export default memo(function Answer({ text }: { text: string }) {
  return (
    <Markdown
      components={components}
      remarkPlugins={[gfm]}
      skipHtml
      disallowedElements={['img', 'a', 'input']}
      unwrapDisallowed
    >
      {text}
    </Markdown>
  )
})
