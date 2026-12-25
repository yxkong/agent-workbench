import { useEffect, useState, useRef } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { Clapperboard, X } from 'lucide-react'
import { Dialog } from '../Dialog'
import {
  mediaSkills,
  makeMedia,
  originalBlob,
  recheck,
  readMediaOriginal,
  recent,
  type MediaKind,
  type MediaInput,
  type RecordItem,
} from './media.ts'
import { useModels } from '../models/context'
import { activeServices, hasKey } from '../models/services'
import { moods, voices, effects, onlineVoices } from './skills/audio/scripts/generate.ts'
import { looks, blueprints } from './skills/image/scripts/generate.ts'
import { aspects, initialMedia } from './skills/shared/proposal.ts'
import { fitMusic, musicSeconds } from './skills/audio/scripts/score.ts'
import { storyboard, durations, sourceOf } from './skills/video/scripts/storyboard.ts'
import './media.css'

function Output({ item, review, busy, readOnly, request }: {
  item: RecordItem; review?: () => void; busy: boolean; readOnly?: boolean; request?: string
}) {
  const latest = request ? item.reviews?.find((r) => r.request === request) : item.reviews?.at(-1)
  const player = useRef<HTMLMediaElement | null>(null)
  function jump(time: number) {
    const el = player.current
    if (!el || !Number.isFinite(time) || time < 0 || !Number.isFinite(el.duration) || time >= el.duration) {
      setNotice('原件不可播放或定位超出范围，没有切换到其他作品。')
      return
    }
    el.currentTime = time
    void el.play().catch(() => setNotice('已定位，请按播放键。'))
  }
  const [src, show] = useState('')
  const [zoom, expand] = useState(false)
  const data = item.input
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!item.blob) return
    const url = URL.createObjectURL(item.blob)
    show(url)
    return () => URL.revokeObjectURL(url)
  }, [item])
  async function save() {
    if (readOnly || !item.blob) return
    try {
      if (!isTauri()) {
        const link = document.createElement('a')
        link.href = src
        link.download = 'work-' + item.at + '.' + { image: 'png', video: 'mp4', audio: 'wav' }[item.kind]
        link.click()
        return
      }
      const path = await invoke<string | null>(
        item.kind === 'image' ? 'export_png' : 'export_media',
        new Uint8Array(await item.blob.arrayBuffer()),
      )
      setNotice(path ? '已保存 ' + path : '')
    } catch (e) {
      setNotice(String(e))
    }
  }
  return (
    <>
      {src &&
        (item.kind === 'image' ? (
          <>
            <button className="media-zoom" aria-label="放大封面" onClick={() => expand(true)}>
              <img alt="封面预览" src={src} />
            </button>
            {zoom && (
              <Dialog close={() => expand(false)} title="封面原图">
                <img className="media-full" alt="封面原图" src={src} />
              </Dialog>
            )}
          </>
        ) : item.kind === 'video' ? (
          <video
            ref={(el) => {
              player.current = el
            }}
            poster={item.poster}
            playsInline
            controls
            src={src}
          />
        ) : (
          <audio
            ref={(el) => {
              player.current = el
            }}
            controls
            src={src}
          />
        ))}
      <p>{item.info}</p>
      {latest && (
        <div className="media-checks" role="status">
          <strong>
            {latest.outcome === 'failed'
              ? '未达到要求'
              : latest.outcome === 'review'
                ? '仍需人工复核'
                : '已通过检查'}
          </strong>
          {item.version !== latest.version && (
            <p>
              按当前 v{latest.version} 规则复核旧版 v{item.version} 原件。
            </p>
          )}
          {latest.checks
            .filter((c) => c.status !== 'passed' || c.position !== undefined)
            .map((c) => (
              <p key={c.name}>
                {c.position !== undefined ? (
                  <button type="button" className="link" onClick={() => jump(c.position!)}>
                    {c.name} ▶
                  </button>
                ) : (
                  c.name
                )}{' '}
                · {c.evidence} {c.next}
              </p>
            ))}
        </div>
      )}
      {item.blob && review && (
        <button className="sub" disabled={busy} onClick={review}>
          复核原件
        </button>
      )}
      {!readOnly && item.blob && (
        <button className="sub" onClick={() => void save()}>
          另存为
        </button>
      )}
      {notice && <p role="status">{notice}</p>}
      <details>
        <summary>制作记录</summary>
        <p>
          {item.skill} · v{item.version} · {data.speech ? '在线配音 · ' + data.speech.name : '本机制作'}
        </p>
        <p>
          {new Date(item.at).toLocaleString()} · {item.fileName}
        </p>
        <p>{data.text}</p>
        <p>
          {data.action === 'speech'
            ? data.voice + ' · 语速 ' + data.rate
            : data.action === 'music'
              ? data.style +
                ' · ' +
                data.tempo +
                ' BPM · ' +
                data.bars +
                ' 小节 · 演奏版本 ' +
                ((data.variation ?? 0) + 1)
              : data.action === 'effect'
                ? data.style + ' · ' + data.seconds + ' 秒'
                : [data.caption, item.fileName ? '自选背景' : data.style].filter(Boolean).join(' · ')}
        </p>
        {!item.fileName && data.style === '实拍' && (
          <p>实拍素材 · Santa Rosa Island Waves · Blervis · CC0</p>
        )}
        {data.speech && (
          <p>
            会话 {data.speech.session}
            <br />
            请求 {item.requestId || '未收到请求编号，请按会话查单'}
          </p>
        )}
        {item.reviews
          ?.slice()
          .reverse()
          .map((r, i) => (
            <div key={i} className="media-checks">
              <strong>
                {new Date(r.at).toLocaleString()} · 检查规则 v{r.version}
              </strong>
              {r.checks.map((c) => (
                <p key={c.name}>
                  {c.status === 'passed' ? '通过' : c.status === 'failed' ? '失败' : '待复核'} · {c.name}{' '}
                  · {c.evidence}
                </p>
              ))}
            </div>
          ))}
        {item.digest && <small>SHA-256 {item.digest}</small>}
      </details>
    </>
  )
}

export function LocalEffectOutput({ id, digest, temporary, action }: { id: string; digest: string; temporary?: RecordItem; action?: 'speech' | 'music' }) {
  const [loaded, setLoaded] = useState(temporary)
  const [issue, showIssue] = useState('')
  useEffect(() => {
    if (temporary) return
    let active = true
    void readMediaOriginal('audio', id, digest).then(
      (item) => { if (active) setLoaded(item) },
      (error) => { if (active) showIssue(error instanceof Error ? error.message : '无法打开同一版音频。') },
    )
    return () => { active = false }
  }, [id, digest, temporary])
  return <section className="media-view">
    <strong>{action === 'music' ? '本机配乐' : action === 'speech' ? '本机旁白' : '本机音效'}</strong>
    {loaded ? <Output item={loaded} busy={false} /> : <p role="status">{issue || '正在读取本机音频…'}</p>}
  </section>
}
function titleOf(row: RecordItem) {
  return row.input.action === 'speech'
    ? '配音 · ' + row.input.text.slice(0, 16)
    : row.input.action === 'make'
      ? row.input.text.trim() || row.input.caption?.trim() || row.fileName || row.info || '未命名作品'
      : mediaSkills.audio.workflows[row.input.action].title + ' · ' + row.input.style
}
export function MediaStudio({
  kind,
  close,
  surface = 'dialog',
  seed,
  report,
  linked,
  reviewOnly,
  localReview,
  localOnly = false,
}: {
  kind: MediaKind
  close: () => void
  surface?: 'dialog' | 'session'
  reviewOnly?: boolean
  localOnly?: boolean
  localReview?: { request: string; temporary: boolean; digest?: string }
  linked?: string
  seed?: MediaInput
  report?: (item: RecordItem) => void
}) {
  const { book, manager } = useModels()
  const models = reviewOnly || localOnly ? [] : activeServices(book).filter(
    (s) =>
      !s.managed &&
      s.protocol !== 'messages' &&
      /^speech-2[.]8-(hd|turbo)$/.test(s.model) &&
      (!s.needsKey || hasKey(s)),
  )
  const skill = mediaSkills[kind]
  const audio = kind === 'audio',
    video = kind === 'video'
  const [state, change] = useState<MediaInput>(() => seed ?? initialMedia(kind))
  const [checking, check] = useState(false)
  const patch = (part: Partial<MediaInput>) => change((v) => ({ ...v, ...part }))
  const [history, record] = useState<RecordItem[]>([])
  const [picked, pick] = useState<RecordItem>()
  const [issue, warn] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)
  const [pictures, setPictures] = useState<RecordItem[]>([])
  const [source, sourceId] = useState('')
  const [missing, missingFile] = useState('')
  function restore(row: RecordItem) {
    warn('')
    pick(row)
    change(row.input)
    sourceId('')
    if (fileInput.current) fileInput.current.value = ''
    missingFile(row.fileName ?? '')
  }
  const [busy, wait] = useState(false)
  const control = useRef<AbortController | null>(null)
  async function chooseOriginal(row: RecordItem) {
    if (!localReview) return restore(row)
    if (control.current) return
    const token = (control.current = new AbortController())
    check(true)
    pick(undefined)
    warn('')
    try {
      const blob = await originalBlob(row)
      token.signal.throwIfAborted()
      restore({ ...row, blob })
    } catch (e) {
      if (!token.signal.aborted) warn(e instanceof Error ? e.message : '无法读取原件。')
    } finally {
      control.current = null
      if (!token.signal.aborted) check(false)
    }
  }

  useEffect(() => {
    let live = true
    if (video && !reviewOnly)
      recent('image')
        .then((list) => {
          if (live) setPictures(list.filter((item) => item.blob))
        })
        .catch(() => warn('无法读取本机封面'))
    recent(kind)
      .then((list) => {
        if (live && !control.current) {
          if (reviewOnly) list = list.filter((row) => row.input.action === seed?.action && !!row.blob)
          if (linked && localReview) list = list.filter((row) => row.id === linked && row.digest === localReview.digest)
          record(list)
          const previous = linked ? list.find((row) => row.id === linked) : !seed ? list[0] : undefined
          if (previous) void chooseOriginal(previous)
          else if (linked) warn('未找到关联的本机记录，已保留方案。')
        }
      })
      .catch(() => warn('无法读取本机制作记录'))
    return () => {
      live = false
      control.current?.abort()
    }
  }, [kind, linked, localReview?.digest])
  const voice = state.action === 'speech',
    music = state.action === 'music',
    effect = state.action === 'effect'
  const hint = blueprints.find((b) => b.id === state.blueprint)!
  const realSea = video && !state.file && state.style === '实拍'
  const clip = video && state.file?.type === 'video/mp4'
  const count = 1 + (state.moreClips?.length ?? 0)
  const invalidClips = clip && (count > 5 || count > state.seconds)
  const timeline =
    video && !reviewOnly && !invalidClips ? storyboard(state.seconds, sourceOf(state)) : undefined
  const online = voice && state.speech
  const route = online && models.find((m) => m.id === online.id && m.model === online.model)
  const previewTitle = reviewOnly
    ? '选择要核对的原件'
    : voice
      ? '配音预览'
      : music
        ? '配乐预览'
        : effect
          ? '音效预览'
          : video
            ? '片头预览'
            : '图片预览'
  const previewDetail = reviewOnly
    ? '从下方记录中选择版本，复核后结果会显示在这里。'
    : voice
      ? '输入文稿并选择声音后，可在这里试听。'
      : music
        ? '预计 ' + musicSeconds(state).toFixed(2) + ' 秒 · ' + state.style
        : effect
          ? state.style
          : invalidClips
            ? '镜头过多，请延长时长或减少片段，最多五段。'
            : video
              ? timeline?.summary
              : state.style + ' · ' + state.aspect
  async function review() {
    if (!picked || control.current || (localReview && linked && (picked.id !== linked || picked.digest !== localReview.digest))) return
    const token = (control.current = new AbortController())
    check(true)
    warn('')
    try {
      const result = await recheck(picked, token.signal, localReview)
      token.signal.throwIfAborted()
      pick(result)
      if (reviewOnly || linked === result.id) report?.(result)
      record((list) => list.map((row) => (row.id === result.id ? result : row)))
    } catch (e) {
      if (!token.signal.aborted) warn(e instanceof Error ? e.message : '复核失败。')
    } finally {
      control.current = null
      check(false)
    }
  }
  const [localReceipt, showLocalReceipt] = useState<string>()
  const run = async () => {
    if (reviewOnly || control.current) return
    wait(true)
    warn('')
    const token = (control.current = new AbortController())
    try {
      if (online && !route) throw Error('该语音连接已不可用，请重新选择。')
      const voiceSource = route
        ? { id: route.id, name: route.name, model: route.model, session: crypto.randomUUID() }
        : undefined
      showLocalReceipt(undefined)
      const input = {
        ...state,
        soundtrack: state.soundtrack === 'surf' && !realSea ? true as const : state.soundtrack,
        speech: voiceSource,
        revision: voiceSource ? await manager.publish() : undefined,
        text: music || effect ? '' : state.text,
      }
      const failed = (item: RecordItem) => {
        pick(item)
        report?.(item)
      }
      const result = voiceSource
        ? await makeMedia(kind, input, token.signal, failed)
        : (await (await import('./localMediaWorkbench.ts')).runLocalMediaWorkbench(
          kind,input,token.signal,false,() => control.current===token,undefined,failed,
        )).original
      token.signal.throwIfAborted()
      pick(result)
      report?.(result)
      if (!voiceSource) showLocalReceipt(result.id)
    } catch (e) {
      warn(e instanceof Error ? e.message : String(e))
    } finally {
      control.current = null
      wait(false)
      recent(kind)
        .then(record)
        .catch(() => warn('记录读取失败，请检查本机存储空间。'))
    }
  }
  const options = (values: (string | number)[]) =>
    values.map((x) => (
      <option key={x} value={x}>
        {x}
      </option>
    ))
  const records = (
    <>
      <h3>本机作品与记录</h3>
      {history.length ? (
        history.map((row) => (
          <button
            className="media-row"
            aria-pressed={picked?.id === row.id}
            key={row.id}
            disabled={busy || checking}
            onClick={() => void chooseOriginal(row)}
          >
            <span>{titleOf(row)}</span>
            <small>
              {row.reviews?.at(-1)?.outcome === 'failed'
                ? '未通过'
                : row.blob
                  ? new Date(row.at).toLocaleString() + ' · v' + row.version
                  : '未完成'}
            </small>
          </button>
        ))
      ) : (
        <small>还没有可用的本机记录。</small>
      )}
    </>
  )
  const body = (
    <div className="media-studio">
      <section className="media-controls">
        {reviewOnly ? (
          <>
            {records}
            <p>{localReview?.temporary
              ? '选择作品后点「复核原件」。本次结论只在当前窗口显示，不会写入作品记录。'
              : '选择作品后点「复核原件」。原文件与历次结论都会保留。'}</p>
            <small>
              {localReview
                ? '不调用模型，不重新制作。原件和本机复核结果不会发给模型。'
                : '不调用模型，不重新制作。检查摘要会带回本轮对话，下次发送时供助手分析。文件、路径和服务凭据留在本机。'}
            </small>
            {issue && (
              <p role="alert" className="error">
                {issue}
              </p>
            )}
          </>
        ) : (
          <>
            {audio && (
              <div className="segments" role="group" aria-label="音频类型">
                {Object.entries(mediaSkills.audio.workflows).map(([id, flow]) => (
                  <button
                    key={id}
                    aria-pressed={state.action === id}
                    disabled={busy || checking}
                    onClick={() => {
                      warn('')
                      if (id === state.action) return
                      const row = history.find((v) => v.input.action === id)
                      if (row) restore(row)
                      else {
                        patch({
                          action: id as MediaInput['action'],
                          style: id === 'music' ? moods[0] : id === 'effect' ? effects[0] : '',
                        })
                        pick(undefined)
                      }
                    }}
                  >
                    {flow.title}
                  </button>
                ))}
              </div>
            )}
            <fieldset disabled={busy || checking}>
              {!music && !effect && (
                <label>
                  {voice ? '配音文稿' : '主标题'}
                  <textarea
                    rows={voice ? 5 : 2}
                    maxLength={voice ? 1200 : 60}
                    value={state.text}
                    placeholder={voice ? '输入要朗读的文字…' : '可手动分成两行'}
                    onChange={(e) => patch({ text: e.target.value })}
                  />
                </label>
              )}
              {!audio && (
                <>
                  <label>
                    副标题
                    <input
                      value={state.caption}
                      maxLength={60}
                      onChange={(e) => patch({ caption: e.target.value })}
                    />
                  </label>
                  <label>
                    {video ? '背景图片或 1–5 个 MP4（按顺序剪辑）' : '背景图片（可选）'}
                    <input
                      ref={fileInput}
                      type="file"
                      multiple={video}
                      accept={
                        video
                          ? 'image/png,image/jpeg,image/webp,video/mp4'
                          : 'image/png,image/jpeg,image/webp'
                      }
                      onChange={(e) => {
                        sourceId('')
                        missingFile('')
                        const [file, ...moreClips] = Array.from(e.target.files ?? [])
                        if (
                          moreClips.length &&
                          [file, ...moreClips].some((f) => f.type !== 'video/mp4')
                        ) {
                          warn('多选时只支持 MP4。请重新选择素材。')
                          e.target.value = ''
                          patch({ file: undefined, moreClips: undefined })
                          missingFile('多种格式的素材')
                          return
                        }
                        warn('')
                        patch({ file, moreClips })
                      }}
                    />
                  </label>
                  {clip && count > 1 && (
                    <ol className="clip-order">
                      {[state.file!, ...(state.moreClips ?? [])].map((f, i) => (
                        <li key={i}>
                          <span>{f.name}</span>
                          {i > 0 && (
                            <button
                              type="button"
                              className="link"
                              onClick={() => {
                                const list = [state.file!, ...(state.moreClips ?? [])]
                                list.splice(i - 1, 0, ...list.splice(i, 1))
                                patch({ file: list[0], moreClips: list.slice(1) })
                              }}
                            >
                              上移
                            </button>
                          )}
                        </li>
                      ))}
                    </ol>
                  )}
                  {video && pictures.length > 0 && (
                    <label>
                      选用本机封面
                      <select
                        value={source}
                        onChange={(e) => {
                          const row = pictures.find((r) => r.id === e.target.value)
                          sourceId(e.target.value)
                          missingFile('')
                          if (fileInput.current) fileInput.current.value = ''
                          patch({
                            moreClips: undefined,
                            file: row?.blob
                              ? new File([row.blob], row.id + '.png', { type: 'image/png' })
                              : undefined,
                          })
                        }}
                      >
                        <option value="">不选用</option>
                        {pictures.map((row) => (
                          <option key={row.id} value={row.id}>
                            {titleOf(row)} · {new Date(row.at).toLocaleString()}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {missing && (
                    <small>
                      上次使用了 {missing}，再次制作请重选素材或
                      <button type="button" className="sub" onClick={() => missingFile('')}>
                        改用内置素材
                      </button>
                    </small>
                  )}
                  {!video && (
                    <>
                      <label>
                        构图
                        <select
                          value={state.blueprint}
                          onChange={(e) => patch({ blueprint: e.target.value })}
                        >
                          {blueprints.map((b) => (
                            <option value={b.id} key={b.id}>
                              {b.use}
                            </option>
                          ))}
                        </select>
                      </label>
                      <small>
                        此处为封面排版。{hint.composition}。{hint.check}
                      </small>
                      <label>
                        画幅
                        <select
                          value={state.aspect}
                          onChange={(e) => patch({ aspect: e.target.value })}
                        >
                          {options(aspects)}
                        </select>
                      </label>
                    </>
                  )}
                </>
              )}
              {voice ? (
                <>
                  <label>
                    配音来源
                    <select
                      value={state.speech?.id ?? ''}
                      onChange={(e) => {
                        const model = models.find((s) => s.id === e.target.value)
                        patch({
                          speech: model
                            ? { id: model.id, name: model.name, model: model.model, session: '' }
                            : undefined,
                          voice: model ? Object.keys(onlineVoices)[0] : 'Tingting',
                        })
                      }}
                    >
                      <option value="">本机 · macOS 系统声音</option>
                      {online && !route && (
                        <option value={online.id} disabled>
                          原语音连接已不可用
                        </option>
                      )}
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          MiniMax · {m.model} · {m.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {!models.length && (
                    <small>
                      如需 MiniMax 配音，请在模型服务中启用 speech-2.8-hd 或 speech-2.8-turbo。
                    </small>
                  )}
                  <label>
                    {online ? '在线声音' : '本机声音'}
                    <select value={state.voice} onChange={(e) => patch({ voice: e.target.value })}>
                      {Object.entries(online ? onlineVoices : voices).map(([id, name]) => (
                        <option key={id} value={id}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    语速 · {state.rate}
                    <input
                      type="range"
                      min="100"
                      max="260"
                      step="5"
                      value={state.rate}
                      onChange={(e) => patch({ rate: +e.target.value })}
                    />
                  </label>
                </>
              ) : (
                !state.file && (
                  <label>
                    {music ? '音乐风格' : effect ? '音效类型' : '画面配色与素材'}
                    <select value={state.style} onChange={(e) => patch({ style: e.target.value })}>
                      {!music && !effect && <option value="实拍">实拍 · 圣罗莎岛</option>}
                      {video ? (
                        <>
                          <option value="海岸">海岸 · 靛青版画</option>
                          <option value="日落">日落 · 暖沙暮色</option>
                          <option value="夜色">夜色 · 克莱因蓝</option>
                        </>
                      ) : (
                        options(music ? moods : effect ? effects : looks)
                      )}
                    </select>
                  </label>
                )
              )}
              {(clip || (!audio && !state.file && state.style === '实拍')) && (
                <label>
                  标题位置
                  <select
                    value={state.position ?? 'auto'}
                    onChange={(e) => patch({ position: e.target.value as MediaInput['position'] })}
                  >
                    <option value="auto">跟随构图</option>
                    <option value="left">左上方</option>
                    <option value="center">上方居中</option>
                    <option value="bottom">左下方</option>
                  </select>
                </label>
              )}
              {music && (
                <>
                  <label>
                    每分钟拍数 · {Number(state.tempo.toFixed(2))}
                    <input
                      type="range"
                      min="60"
                      max="150"
                      value={state.tempo}
                      onChange={(e) => patch({ tempo: +e.target.value })}
                    />
                  </label>
                  <label>
                    小节数
                    <select value={state.bars} onChange={(e) => patch({ bars: +e.target.value })}>
                      {options([2, 4, 8])}
                    </select>
                  </label>
                  <label>
                    按目标时长编曲
                    <select
                      value={
                        Number.isInteger(musicSeconds(state)) ? Math.round(musicSeconds(state)) : ''
                      }
                      onChange={(e) => patch(fitMusic(+e.target.value))}
                    >
                      <option value="" disabled>
                        按速度和小节计算
                      </option>
                      {Array.from({ length: 29 }, (_, i) => (
                        <option key={i} value={i + 4}>
                          {i + 4} 秒
                        </option>
                      ))}
                    </select>
                  </label>
                  <small>预计 {musicSeconds(state).toFixed(2)} 秒，最后一小节在时长内收束。</small>
                </>
              )}
              {video && (
                <label>
                  片头配乐与环境声
                  <select
                    value={
                      realSea && state.soundtrack === 'surf' ? 'surf' : state.soundtrack ? 'on' : 'off'
                    }
                    onChange={(e) =>
                      patch({
                        soundtrack: e.target.value === 'surf' ? 'surf' : e.target.value === 'on',
                      })
                    }
                  >
                    {realSea && <option value="surf">海浪 · 现场收音</option>}
                    <option value="on">清晨 · 钢琴与大提琴</option>
                    <option value="off">无声</option>
                  </select>
                </label>
              )}
              {(effect || video) && (
                <label>
                  时长（秒）
                  <select value={state.seconds} onChange={(e) => patch({ seconds: +e.target.value })}>
                    {options(video ? durations : [1, 2, 3, 4])}
                  </select>
                </label>
              )}
            </fieldset>
            {report && (
              <small>
                {localOnly ? '检查摘要只在本机当前对话显示，不发送给模型。' : '本次制作的检查摘要将带回当前对话，后续追问时会随上下文发送。不会附带文件或路径。'}
              </small>
            )}
            {online ? (
              <p role="status" className="speech-notice">
                {route
                  ? '只将文稿和声音参数发送至 ' +
                    route.baseUrl +
                    ' · ' +
                    route.model +
                    '。调用 1 次，按服务计费。停止等待可能仍产生费用。'
                  : '此语音服务已停用，未发送文稿。'}
              </p>
            ) : (
              <small>
                {voice
                  ? '使用 macOS 系统语音。'
                  : music
                    ? '本机编曲，使用实录钢琴和弦乐采样。不同版本的演奏力度和时值略有变化。'
                    : video
                      ? invalidClips
                        ? '镜头过多，请延长时长或减少片段，最多五段。'
                        : timeline?.summary +
                          (clip ? '。居中裁到 16:9，保留所选配乐，不使用原声。' : '。')
                      : ''}
                作品与记录保存在本机，无需上传或付费。
              </small>
            )}
            {busy ? (
              <button className="sub" onClick={() => control.current?.abort()}>
                {online ? '停止等待' : '停止制作'}
              </button>
            ) : (
              <button
                className="primary"
                disabled={
                  checking ||
                  invalidClips ||
                  !!missing ||
                  !!(online && !route) ||
                  (!music && !effect && !state.text.trim())
                }
                onClick={() => void run()}
              >
                {online ? '确认发送并配音' : '开始制作'}
              </button>
            )}
            {issue && (
              <p role="alert" className="error">
                {issue}
              </p>
            )}
          </>
        )}
      </section>
      <section className="media-result" aria-label="制作结果与记录">
        {picked?.id === localReceipt && localReceipt && (
          <p className="media-receipt" role="status">本机制作完成，已按摘要读回同一份原件。</p>
        )}
        <div className={'media-view' + (!busy && !picked ? ' media-view-empty' : '')}>
          {busy ? (
            <div className="media-progress" role="status">
              <span>正在制作…</span>
              <small>可以收起创作区，制作会在后台继续。</small>
            </div>
          ) : picked ? (
            <Output key={picked.id} item={picked} review={review} busy={checking} readOnly={reviewOnly}
              request={localReview?.temporary ? undefined : localReview?.request} />
          ) : (
            <div className="media-empty">
              <span className="media-empty-icon" aria-hidden="true"><Clapperboard /></span>
              <strong>{previewTitle}</strong>
              <p>{previewDetail}</p>
            </div>
          )}
        </div>
        {checking && <p role="status">正在读取和检查原件…</p>}
        {!reviewOnly && records}
      </section>
    </div>
  )
  if (surface === 'session')
    return (
      <section
        className="media-session"
        aria-labelledby={'media-session-title-' + kind}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          close()
        }}
      >
        <header>
          <div>
            <span className="media-session-context">
              <Clapperboard />
              当前会话
            </span>
            <h2 id={'media-session-title-' + kind}>
              {reviewOnly ? '复核已有作品' : skill.title}
            </h2>
          </div>
          <button type="button" className="icon" aria-label="关闭" onClick={close}>
            <X />
          </button>
        </header>
        {body}
      </section>
    )
  return (
    <Dialog close={close} title={reviewOnly ? '复核已有作品' : skill.title}>
      {body}
    </Dialog>
  )
}
