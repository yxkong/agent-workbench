import type { DraftFiles } from './attachments'
import { Paperclip, X, ArrowRight, ArrowUp, Cable, ChevronDown, Square } from 'lucide-react'
import {
  createContext,
  useLayoutEffect,
  useRef,
  type ClipboardEventHandler,
  type ReactNode,
  type RefObject,
} from 'react'
import './message-composer.css'

// Keep private follow-up drafts out of ordinary chat storage.
export const TaskComposer = createContext<{
  node: HTMLElement
  draft?: string
  attach: (active: boolean) => void
} | null>(null)
type Props = {
  files?: DraftFiles
  filesDisabled?: boolean
  inputRef?: RefObject<HTMLTextAreaElement | null>
  label: string
  draft: string
  placeholder: string
  maxLength?: number
  readOnly?: boolean
  disabled?: boolean
  autoFocus?: boolean
  onDraftChange: (draft: string) => void
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>
  canSend: boolean
  onSend: () => void
  sendLabel: string
  sendTitle?: string
  needsSetup?: boolean
  onStop?: () => void
  stopLabel?: string
  stopDisabled?: boolean
  context?: ReactNode
  children: ReactNode
  className?: string
}

function resize(el: HTMLTextAreaElement | null) {
  if (!el?.clientWidth) return
  el.style.height = 'auto'
  el.style.height = el.scrollHeight + 'px'
}

// The caller owns the draft, permissions and what "send" actually does (including previews).
export function MessageComposer({
  files,
  filesDisabled,
  inputRef,
  label,
  draft,
  placeholder,
  maxLength,
  readOnly,
  disabled,
  autoFocus,
  onDraftChange,
  onPaste,
  canSend,
  onSend,
  sendLabel,
  sendTitle,
  needsSetup,
  onStop,
  stopLabel = '停止生成',
  stopDisabled,
  context,
  children,
  className = '',
}: Props) {
  const local = useRef<HTMLTextAreaElement>(null)
  const area = inputRef ?? local
  const picker = useRef<HTMLInputElement>(null)
  const locked = filesDisabled || readOnly || disabled || files?.reading
  const allowed = canSend && !readOnly && !disabled && !files?.reading
  function receive(batch: File[]) {
    if (!locked && files && batch.length) {
      void files.add(batch)
      area.current?.focus()
    }
  }
  useLayoutEffect(() => resize(area.current), [area, draft])
  useLayoutEffect(() => {
    const el = area.current
    // Text reflows when the assistant expands, a sidebar opens or a hidden view returns.
    if (!el || typeof ResizeObserver === 'undefined') return
    let width = el.clientWidth
    const observer = new ResizeObserver(() => {
      if (width !== el.clientWidth) {
        width = el.clientWidth
        resize(el)
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [area])

  return (
    <div
      className={('entry ' + className).trim()}
      onDragOver={(e) => {
        if (files && e.dataTransfer.types.includes('Files')) e.preventDefault()
      }}
      onDrop={(e) => {
        if (!files || !e.dataTransfer.files.length) return
        e.preventDefault()
        receive(Array.from(e.dataTransfer.files))
      }}
    >
      {context}
      {files && (
        <>
          <input
            hidden
            type="file"
            multiple
            ref={picker}
            aria-label="选择附件文件"
            disabled={locked}
            onChange={(e) => {
              receive(Array.from(e.target.files ?? []))
              e.target.value = ''
            }}
          />
          {!!files.files.length && (
            <div className="draft-files">
              {files.files.map(({ name, mime, data }, i) => (
                <span key={i} title={name}>
                  {mime.startsWith('image/') && (
                    <img alt={name} src={'data:' + mime + ';base64,' + data} />
                  )}
                  <span>{name}</span>
                  <button
                    type="button"
                    aria-label={'移除附件 ' + name}
                    disabled={locked}
                    onClick={() => files.remove(i)}
                  >
                    <X />
                  </button>
                </span>
              ))}
            </div>
          )}
          {files.reading && <small role="status">正在读取附件…</small>}
          {files.error && (
            <small className="error" role="alert">
              {files.error}
            </small>
          )}
        </>
      )}
      <textarea
        ref={area}
        aria-label={label}
        rows={2}
        autoFocus={autoFocus}
        readOnly={readOnly}
        disabled={disabled}
        maxLength={maxLength}
        placeholder={placeholder}
        value={draft}
        onChange={(e) => onDraftChange(e.target.value)}
        onPaste={(e) => {
          if (!files) return onPaste?.(e)
          const list = Array.from(e.clipboardData.files)
          if (!list.length)
            for (const item of Array.from(e.clipboardData.items ?? [])) {
              const file = item.kind === 'file' && item.getAsFile()
              if (file) list.push(file)
            }
          if (!list.length) return
          e.preventDefault()
          receive(list)
        }}
        onKeyDown={(e) => {
          if (
            e.key !== 'Enter' ||
            e.shiftKey ||
            e.altKey ||
            e.nativeEvent.isComposing ||
            e.nativeEvent.keyCode === 229
          )
            return
          e.preventDefault()
          if (allowed) onSend()
        }}
      />
      <div className="toolbar">
        {files && (
          <button
            type="button"
            className="mini"
            aria-label="添加附件"
            title={files.templates ? '添加图片、PDF、文本或导入本机模板' : '添加图片、PDF 或文本文件'}
            disabled={locked}
            onClick={() => picker.current?.click()}
          >
            <Paperclip />
          </button>
        )}
        {children}
        {onStop ? (
          <button
            type="button"
            className="go"
            aria-label={stopLabel}
            title={stopLabel}
            disabled={stopDisabled}
            onClick={onStop}
          >
            <Square fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className="go"
            aria-label={sendLabel}
            title={sendTitle ?? sendLabel}
            disabled={!allowed}
            onClick={onSend}
          >
            {needsSetup && draft.trim() ? <ArrowRight /> : <ArrowUp />}
          </button>
        )}
      </div>
    </div>
  )
}

export function ComposerModelButton({
  model,
  fallback,
  label,
  title,
  expanded,
  disabled,
  onClick,
}: {
  model?: string
  fallback: string
  label: string
  title?: string
  expanded?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="pick"
      title={title ?? label}
      aria-label={label}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={onClick}
    >
      {!model && <Cable />}
      <span>{model || fallback}</span>
      <ChevronDown />
    </button>
  )
}
