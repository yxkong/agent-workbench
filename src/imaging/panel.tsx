import { useEffect, useRef, useState } from 'react'
import { Download, Play, ImagePlus, Link2, Crop, Scan, FileImage, CheckCircle2 } from 'lucide-react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import type { Workspace } from '../compose'
import { WorkspaceLayout } from '../workspace'
import { useJob, message } from '../run'
import { dimensions, type Asset } from './engine'
import { example } from './example'

const ratios = ['原图', '1:1', '4:3', '3:4', '16:9', '9:16']
function aspect(value: string, original: number) {
  if (value === '原图') return original
  const [w, h] = value.split(':').map(Number)
  return w / h
}
function scaled(n: number, aspect: number) {
  return {
    width: Math.max(1, Math.round(n * Math.min(1, aspect))),
    height: Math.max(1, Math.round(n / Math.max(1, aspect))),
  }
}
function useUrl(blob?: Blob) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!blob) {
      setUrl('')
      return
    }
    const data = URL.createObjectURL(blob)
    setUrl(data)
    return () => URL.revokeObjectURL(data)
  }, [blob])
  return url
}
type Photo = { file: File; width: number; height: number; sample: boolean }
export function ImagePanel({ job }: Workspace) {
  const editable = job.input === 'layout'
  const [photo, setPhoto] = useState<Photo>()
  const [ratio, setRatio] = useState('原图')
  const [size, setSize] = useState({ width: 1024, height: 640 })
  const [fit, setFit] = useState<'contain' | 'crop'>('crop')
  const [issue, setIssue] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [reading, setReading] = useState(false)
  const [original, setOriginal] = useState(false)
  const [over, setOver] = useState(false)
  const filePicker = useRef<HTMLInputElement>(null)
  const sequence = useRef(0)
  const { run, reset, result, error, busy, states, cancel } = useJob<Asset>(job)
  const inputUrl = useUrl(photo?.file)
  const outputUrl = useUrl(result?.blob)
  const source = photo ? photo.width / photo.height : 1.6
  const target = aspect(ratio, source)
  const long = Math.max(size.width, size.height)
  const valid = [size.width, size.height].every((n) => Number.isInteger(n) && n >= 1 && n <= 4096)
  const locked = busy || saving || reading
  function clear() {
    reset()
    setIssue('')
    setNotice('')
    setOriginal(false)
  }
  async function load(file?: File) {
    const key = ++sequence.current
    clear()
    setReading(true)
    setPhoto(undefined)
    try {
      const next = file ?? (await example())
      const dim = await dimensions(next)
      if (sequence.current !== key) return
      setPhoto({ ...dim, file: next, sample: !file })
      setRatio('原图')
      setSize(scaled(1024, dim.width / dim.height))
    } catch (e) {
      if (sequence.current === key) setIssue(message(e))
    } finally {
      if (sequence.current === key) setReading(false)
    }
  }
  useEffect(() => {
    void load()
    return () => {
      sequence.current++
    }
  }, [])
  function adjust(axis: 'width' | 'height', n: number) {
    clear()
    setSize(
      axis === 'width'
        ? { width: n, height: Math.max(1, Math.round(n / target)) }
        : { height: n, width: Math.max(1, Math.round(n * target)) },
    )
  }
  async function save() {
    if (!result || !outputUrl || saving) return
    setIssue('')
    setSaving(true)
    setNotice('')
    try {
      if (isTauri()) {
        const name = await invoke<string | null>(
          'export_png',
          new Uint8Array(await result.blob.arrayBuffer()),
        )
        setNotice(name ? '已另存为 ' + name : '已取消保存，可重新导出')
      } else {
        const a = document.createElement('a')
        a.href = outputUrl
        a.download = 'output-' + result.width + 'x' + result.height + '.png'
        a.click()
        setNotice('已请求下载，请查看浏览器下载记录')
      }
    } catch (e) {
      setIssue(message(e))
    } finally {
      setSaving(false)
    }
  }
  const viewResult = result && !original
  const shown = viewResult ? result : photo
  const warning = issue || error || (!valid && editable ? '宽高需为 1 到 4096 的整数' : '')
  return (
    <WorkspaceLayout
      job={job}
      states={states}
      title="输出设置"
      tag="PNG"
      controls={
        <fieldset disabled={locked || !photo}>
          {editable ? (
            <>
              <label>画面比例</label>
              <div className="ratios">
                {ratios.map((v) => {
                  const r = aspect(v, source)
                  return (
                    <button
                      key={v}
                      aria-pressed={ratio === v}
                      onClick={() => {
                        clear()
                        setRatio(v)
                        setSize(scaled(valid ? long : 1024, r))
                      }}
                    >
                      <i
                        style={{
                          width: Math.max(4, 23 * Math.min(1, r)),
                          height: Math.max(4, 23 / Math.max(1, r)),
                        }}
                      />
                      {v}
                    </button>
                  )
                })}
              </div>
              <label>
                分辨率<span>按长边</span>
              </label>
              <div className="segments">
                {[1, 2, 4].map((n) => (
                  <button
                    key={n}
                    aria-pressed={long === n * 1024}
                    onClick={() => {
                      clear()
                      setSize(scaled(n * 1024, target))
                    }}
                  >
                    {n}K
                  </button>
                ))}
              </div>
              <label>
                尺寸<span>最大 4096 px</span>
              </label>
              <div className="dims">
                {(['width', 'height'] as const).map((axis, i) => (
                  <div key={axis}>
                    {i === 1 && <Link2 aria-label="比例锁定" />}
                    <label>
                      {i ? 'H' : 'W'}
                      <input
                        type="number"
                        min="1"
                        max="4096"
                        value={size[axis] || ''}
                        aria-label={i ? '高度' : '宽度'}
                        onChange={(e) => adjust(axis, Number(e.target.value))}
                      />
                    </label>
                  </div>
                ))}
              </div>
              <label>画面适配</label>
              <div className="segments">
                <button
                  aria-pressed={fit === 'crop'}
                  onClick={() => {
                    clear()
                    setFit('crop')
                  }}
                >
                  <Crop />
                  居中裁切
                </button>
                <button
                  aria-pressed={fit === 'contain'}
                  onClick={() => {
                    clear()
                    setFit('contain')
                  }}
                >
                  <Scan />
                  完整显示
                </button>
              </div>
              <p>
                {fit === 'crop'
                  ? '铺满画面，超出边缘的部分会被裁切。'
                  : '保留原图内容，空白区域使用透明背景。'}
              </p>
            </>
          ) : (
            <>
              <label>转换方式</label>
              <h3>保留原始尺寸和透明度</h3>
              <p>输入图片每边最多 4096 像素。动画仅导出静态画面，图片元数据不会保留。</p>
            </>
          )}
        </fieldset>
      }
      actions={
        <>
          {' '}
          {result && (
            <strong>
              <CheckCircle2 />
              已核验 · {Math.ceil(result.blob.size / 1024)} KB
            </strong>
          )}
          <div aria-live="polite" className={warning ? 'error' : 'note'}>
            {warning || notice}
          </div>
          {busy ? (
            <button className="sub" onClick={cancel}>
              取消执行
            </button>
          ) : result ? (
            <button className="primary" disabled={saving || !outputUrl} onClick={save}>
              <Download />
              {saving ? '保存中…' : '导出 PNG'}
            </button>
          ) : (
            <button
              className="primary"
              disabled={!photo || !valid || locked}
              onClick={() => {
                clear()
                void run({ file: photo!.file, ...size, fit })
              }}
            >
              <Play fill="currentColor" />
              运行工作流
            </button>
          )}
        </>
      }
    >
      <section
        className={'card canvas' + (over ? ' over' : '')}
        onDragOver={(e) => {
          e.preventDefault()
          if (!locked) setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault()
          setOver(false)
          if (!locked && e.dataTransfer.files.length) void load(e.dataTransfer.files[0])
        }}
      >
        <header>
          <div className="line file">
            <FileImage />
            <span>{photo?.file.name ?? '选择图片'}</span>
            {photo?.sample && <small>示例</small>}
          </div>
          <input
            ref={filePicker}
            hidden
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void load(file)
              e.target.value = ''
            }}
          />
          <button className="sub" disabled={locked} onClick={() => filePicker.current?.click()}>
            <ImagePlus />
            选择图片
          </button>
        </header>
        <div className="art">
          {photo && inputUrl ? (
            <img
              alt={viewResult ? '输出预览' : '原图预览'}
              src={viewResult ? outputUrl || undefined : inputUrl}
            />
          ) : (
            <button className="sub" disabled={locked} onClick={() => filePicker.current?.click()}>
              {reading ? '读取中…' : '点击或拖入一张图片'}
            </button>
          )}
        </div>
        <footer>
          {shown && (
            <span className="line">
              <b>{viewResult ? '结果' : '原图'}</b>
              {shown.width} × {shown.height} px
            </span>
          )}
          {result ? (
            <button className="link" onClick={() => setOriginal(!original)}>
              {original ? '查看结果' : '对比原图'}
            </button>
          ) : photo?.sample ? (
            <span>可拖入 PNG、JPEG 或 WebP</span>
          ) : (
            <button className="link" disabled={locked} onClick={() => load()}>
              使用示例
            </button>
          )}
        </footer>
      </section>
    </WorkspaceLayout>
  )
}
