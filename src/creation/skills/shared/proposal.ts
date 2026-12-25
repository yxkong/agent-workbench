import { currentInstruction, guidanceOnly } from '../../../chat/currentInstruction.ts'
import { mediaSkills, type MediaKind, type MediaInput } from '../../media.ts'
import { moods, musicSeconds, fitMusic } from '../audio/scripts/score.ts'
import { durations, storyboard } from '../video/scripts/storyboard.ts'
import type { Agent } from '../../../core/runtime.ts'
import { effects } from '../audio/scripts/generate.ts'
import { looks, blueprints } from '../image/scripts/generate.ts'
export const aspects = ['16:9', '3:2', '1:1', '4:5', '3:4', '9:16']
export function initialMedia(kind: MediaKind): MediaInput {
  return {
    action: kind === 'audio' ? 'speech' : 'make',
    text: '',
    caption: '',
    aspect: '16:9',
    blueprint: 'editorial-cover',
    style: kind === 'audio' ? '' : '实拍',
    soundtrack: kind === 'video' ? 'surf' : false,
    seconds: kind === 'video' ? 5 : 2,
    bars: 4,
    tempo: 92,
    voice: 'Tingting',
    rate: 175,
  }
}

export function localEffectRequest(prompt: string, role?: Agent): { input: MediaInput } | { blocked: string } | undefined {
  const text = currentInstruction(prompt)
  if (guidanceOnly(prompt) || !/(?:制作|生成|做(?:个|一|两)|create|generate)/iu.test(text) ||
    !/(?:音效|提示音|sound effect|notification sound)/iu.test(text)) return
  if (role && !role.skills.includes(mediaSkills.audio.id)) return { blocked: '当前角色不能制作本机音效，请在普通聊天中继续。' }
  if (/(?:配乐|原创音乐|旁白|配音|视频|图片|music|voiceover|video)/iu.test(text))
    return { blocked: '请把音效和其它作品分开制作，当前草稿已保留。' }
  const style = effects.find((name) => text.includes(name)) ??
    (/提示音|notification sound/iu.test(text) ? effects[0] : undefined)
  const value = text.match(/([\d.]+|[一二两三四五六七八九十])\s*(?:秒|seconds?\b)/iu)?.[1]
  const seconds = value ? ({ 一: 1, 二: 2, 两: 2, 三: 3, 四: 4 } as Record<string, number>)[value] ?? Number(value) : undefined
  if (!style || !seconds || !Number.isInteger(seconds) || seconds < 1 || seconds > 4)
    return { blocked: '制作本机音效前，请指定类型（消息提示、轻柔转场、低频冲击）和时长（1 到 4 整秒）。草稿已保留。' }
  return { input: { ...initialMedia('audio'), action: 'effect', style, seconds } }
}

const formats = {
  image:
    'image 仅做封面排版。text 为标题，可选 caption、aspect ' +
    aspects.join('/') +
    '、blueprint ' +
    blueprints.map((b) => b.id).join('/') +
    '、style 实拍或' +
    looks.join('/'),
  video:
    'video 片头。text 为标题，可选 caption、seconds ' +
    durations.join('/') +
    '、style 实拍或' +
    looks.join('/') +
    '、soundtrack 为 music、silent 或实拍的 surf。单图为标题动效，多镜头可由用户在工作台选取 MP4。先交代场景，再用动作推进，最后留出读标题的时间。',
  music:
    'music 乐器采样编曲。style ' +
    moods.join('/') +
    '，任选 seconds 4–32 整秒或 bars 2/4/8 和 tempo 60–150。末小节回应前句，收尾在目标时长内。',
  speech: 'speech 本机配音。text 为逐字文稿，rate 为 100–260。检查读音与停顿。',
  effect: 'effect 独立音效。style ' + effects.join('/') + '，seconds 1–4。',
}
export type Format = keyof typeof formats
const kindOf = (f: Format): MediaKind => (f === 'video' || f === 'image' ? f : 'audio')
const names = Object.keys(formats) as Format[]
const allowed = (role?: Agent) =>
  names.filter((f) => !role || role.skills.includes(mediaSkills[kindOf(f)].id))

// Only the bundled workflows describe which originals their inspectors can read.
// Matching a subject never invokes the creation action.
const workflowOf = (format: Format) =>
  format === 'image' || format === 'video'
    ? mediaSkills[format].workflows.make
    : mediaSkills.audio.workflows[format]
export function reviewSubjects(text: string) {
  return names.filter((f) => workflowOf(f).reviewSubjects.some((name) => text.includes(name)))
}

export function reviewPlan(kind: Format, role?: Agent) {
  if (!allowed(role).includes(kind)) return
  return ['```media', JSON.stringify({ kind, review: true }), '```'].join('\n')
}
export type MediaScope = { formats: readonly Format[]; action: 'guide' | 'review' | 'plan' }

// Ordinary chat may discuss a skill without allowing a model response to open
// its action card. The same frozen selection controls disclosure and parsing.
export function mediaScope(prompt: string, role?: Agent): MediaScope {
  const text = currentInstruction(prompt)
  const formats = reviewSubjects(text).filter((kind) => allowed(role).includes(kind))
  const noReview = /(?:不要|别|不用|无需|不必|禁止)\s*(?:再|重新)?\s*(?:检查|复核)/u
  const review = /复核|复查|检查|核对/u
  const make = /制作|生成|创建|编制|编辑|修改|(?:做|改)(?:一|成|个)|帮我(?:做|改)/u
  const action = formats.length !== 1 || guidanceOnly(prompt) || noReview.test(text)
    ? 'guide'
    : review.test(text) ? 'review' : make.test(text) ? 'plan' : 'guide'
  return { formats, action }
}

export function mediaInstructions(role?: Agent, scope?: MediaScope) {
  const enabled = scope?.formats ?? allowed(role)
  if (!enabled.length) return ''
  const format = enabled[0]
  if (scope?.action === 'guide')
    return '本轮只提供与所问媒体有关的专业建议，不打开方案、不制作。相关能力：' +
      enabled.map((f) => workflowOf(f).title).join('、') + '。按用户问题解释，不假定已检查原件。'
  if (scope?.action === 'review')
    return '要求复核已有本机作品时，可用单个 media 代码围栏，正文为 {"kind":"' +
      format + '","review":true}。用户选择原件，严禁制作；若已有检查摘要，直接根据证据分析。'
  return [
    '明确要求制作或修改时可用单个 media 代码围栏，正文为 JSON 对象，kind 指定一项，其他字段如下。普通讨论、评价、排障直接回答。缺关键内容先澄清，不编造素材。仅提出可编辑本机方案，未经用户操作不能声称执行、保存或验收。实拍只提供固定海岸素材，不能代替模型生成其他场景。禁止输出路径、连接、权限或工具指令。',
    ...enabled.map((f) => formats[f]),
  ].join('\n')
}

export type Proposal = { review?: true; reviewLabel?: string; kind: MediaKind; input: MediaInput; summary: string }
export function proposal(value: unknown, role?: Agent, scope?: MediaScope): Proposal | undefined {
  if (typeof value !== 'string') return
  const match = value.trim().match(/^\x60{3}media[ \t]*\r?\n([\s\S]+?)\r?\n\x60{3}$/i)
  if (!match || scope?.action === 'guide') return
  const invalid = () => {
    throw Error('方案含有不支持的参数，请核对技能、时长和素材。未执行制作。')
  }
  if (value.trim().length > 5100 || match[1].length > 5000) invalid()
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(match[1])
  } catch {
    return invalid()
  }
  const f = raw?.kind as Format
  if (scope && (!scope.formats.includes(f) || (raw?.review === true) !== (scope.action === 'review')))
    return
  if (!allowed(role).includes(f)) return invalid()
  const kind = kindOf(f),
    input = initialMedia(kind)
  if (kind === 'audio') input.action = f as MediaInput['action']
  if (raw.review === true) {
    if (Object.keys(raw).some((k) => k !== 'kind' && k !== 'review')) return invalid()
    const label = kind === 'audio' ? workflowOf(f).title : mediaSkills[kind].title.replace('制作', '')
    return {
      kind,
      input,
      review: true,
      reviewLabel: label,
      summary: '选择要检查的' + label + '原件。只复核已有内容，不重新制作。',
    }
  }
  const keys: string[] = ['kind']
  const field = (name: string) => {
    keys.push(name)
    return raw[name]
  }
  const choice = <T extends string | number>(name: string, list: readonly T[], fallback: T): T => {
    const val = field(name)
    if (val === undefined) return fallback
    if (!list.includes(val as T)) return invalid()
    return val as T
  }
  const number = (name: string, min: number, max: number, fallback: number) => {
    const v = field(name)
    if (v === undefined) return fallback
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return invalid()
    return v
  }
  const text = (name: string, max: number, required = true) => {
    const v = field(name)
    if (v === undefined && !required) return ''
    if (typeof v !== 'string' || (required && !v.trim()) || v.length > max) return invalid()
    return v.trim()
  }
  let summary = ''
  if (f === 'music') {
    input.style = choice('style', moods, moods[0])
    if (raw.seconds !== undefined) Object.assign(input, fitMusic(number('seconds', 4, 32, 10)))
    else {
      input.bars = choice('bars', [2, 4, 8], 4)
      input.tempo = number('tempo', 60, 150, 92)
    }
    summary = input.style + ' · ' + input.bars + ' 小节 · ' + musicSeconds(input).toFixed(2) + ' 秒'
  } else if (f === 'effect') {
    input.style = choice('style', effects, effects[0])
    input.seconds = number('seconds', 1, 4, 2)
    summary = input.style + ' · ' + input.seconds + ' 秒'
  } else if (f === 'speech') {
    input.text = text('text', 1200)
    input.rate = number('rate', 100, 260, 175)
    summary = '本机配音 · ' + input.text.length + ' 字 · 语速 ' + input.rate
  } else {
    input.text = text('text', 60)
    input.caption = text('caption', 60, false)
    input.style = choice('style', ['实拍', ...looks], '实拍')
    summary = input.text + ' · ' + (input.style === '实拍' ? '内置海岸实拍' : input.style)
    if (f === 'video') {
      input.seconds = choice('seconds', durations, 5)
      const sea = input.style === '实拍'
      const sound = choice(
        'soundtrack',
        sea ? ['surf', 'music', 'silent'] : ['music', 'silent'],
        sea ? 'surf' : 'music',
      )
      input.soundtrack = sound === 'surf' ? 'surf' : sound === 'music'
      summary +=
        ' · ' + input.seconds + ' 秒 · ' + storyboard(input.seconds, sea ? 'shore' : 'image').summary
    } else {
      input.blueprint = choice(
        'blueprint',
        blueprints.map((b) => b.id),
        input.blueprint,
      )
      input.aspect = choice(
        'aspect',
        aspects,
        blueprints.find((b) => b.id === input.blueprint)!.aspect[0],
      )
      summary += ' · ' + input.aspect
    }
  }
  if (Object.keys(raw).some((k) => !keys.includes(k))) return invalid()
  return { kind, input, summary }
}

/** Ordinary chat and the studio call the same deterministic local audio steps.
 *  Only explicit local generation with complete parameters bypasses the model.
 */
export function localAudioRequest(prompt: string, role?: Agent): { input: MediaInput } | { blocked: string } | undefined {
  const text = currentInstruction(prompt)
  if (/(?:不用|禁用|(?:不要|不得|禁止|别|不)(?:使用|调用|用))\s*(?:任何|所有)?\s*技能/u.test(text)) return
  // Inspection of an existing file never implicitly grants a redo.
  if (/(?:复核|复查|检查|核对)[^。！？;；]{0,36}(?:再|并|然后|接着)\s*(?:重新)?(?:生成|制作|重做|合成)/u.test(text)) return
  const effect = localEffectRequest(prompt, role)
  if (effect) return effect
  if (guidanceOnly(prompt) || !/(?:只在本机|仅在本机|本机制作|在本机|离线)/u.test(text)) return
  const audio = /(?:制作|生成|创作|做(?:个|一)|朗读|合成|念)/u.test(text)
  const music = /配乐|音乐|背景曲|原创曲/u.test(text)
  const voice = /旁白|配音|朗读|念出/u.test(text)
  if (!audio || (!music && !voice)) return
  if (role && !role.skills.includes(mediaSkills.audio.id))
    return { blocked: '当前角色不能制作本机音频，请在普通聊天中继续。' }
  if ((music && voice) || /视频|图片|调用模型|MiniMax|在线配音/u.test(text))
    return { blocked: '请分别提供音频要求。当前未联网、未制作，草稿已保留。' }
  if (music) {
    const mood = moods.find((name) => text.includes(name))
    const seconds = Number(text.match(/(\d+)\s*秒/u)?.[1])
    if (!mood || !Number.isInteger(seconds) || seconds < 4 || seconds > 32)
      return { blocked: '本机配乐还需要明确曲风和 4 至 32 秒的整数时长。没有发送给模型。' }
    return { input: { ...initialMedia('audio'), ...fitMusic(seconds), style: mood, action: 'music' } }
  }
  // Text inside quotes is only the literal narration, never authorization.
  const script = prompt.match(/(?:文稿|内容|朗读)\s*(?:是|为)?\s*[:：]\s*(?:「([^」]+)」|“([^”]+)”|"([^"]+)"|([^\r\n]+))/u)
  const words = (script?.slice(1).find(Boolean) ?? '').trim()
  if (!words || words.length > 1400) return { blocked: '本机旁白需要文稿。请用“文稿：…”明确要朗读的内容。没有发送给模型。' }
  return { input: { ...initialMedia('audio'), text: words, action: 'speech' } }
}

/** Establish a real editable draft for the existing local renderer, not a
 * model-generated artifact or an automatically dispatched video request. */
export function localVisualDraft(prompt: string, role?: Agent): { plan: string } | { blocked: string } | undefined {
  const request = currentInstruction(prompt)
  if (!/(?:只在本机|仅在本机|本机制作|在本机|离线)/u.test(request) || guidanceOnly(prompt) ||
    /(?:不用|禁用|(?:不要|不得|禁止|别|不)(?:使用|调用|用))\s*(?:任何|所有)?\s*技能|复核|检查|核对/u.test(request)) return
  if (!/制作|生成|做(?:个|一)/u.test(request)) return
  const image = /(?:封面|海报)/u.test(request)
  const video = /(?:片头|短片)/u.test(request)
  if (!image && !video) return
  if (image && video || /配乐|旁白|调用模型|参考视频|首尾帧/u.test(request))
    return { blocked:'本机封面和短片分别准备，不会把不同制作要求混在一起。草稿未发送。' }
  const kind = image ? 'image' : 'video'
  if (!allowed(role).includes(kind)) return { blocked:'当前角色未获准使用对应的本机制作技能，草稿未发送。' }
  const title = prompt.match(/(?:主标题|标题)\s*[:：]\s*(?:「([^」]+)」|“([^”]+)”|"([^"]+)"|([^，,。\r\n]+))/u)
    ?.slice(1).find(Boolean)?.trim()
  if (!title || title.length > 60) return { blocked:'请补充主标题（最多 60 字）。当前未发送或开始制作。' }
  const seconds = request.match(/(\d+)\s*秒/u)?.[1]
  if (kind === 'video' && seconds && !durations.includes(+seconds))
    return { blocked:'本机短片不支持这个时长。请选 ' + durations.join('、') + ' 秒。' }
  const raw = { kind, text: title, ...(kind === 'video' && seconds ? { seconds: +seconds } : {}),
    ...(kind === 'video' && /无声|不带声音/u.test(request) ? { soundtrack: 'silent' } : {}) }
  const fence = String.fromCharCode(96).repeat(3)
  const plan = [fence+'media', JSON.stringify(raw), fence].join('\n')
  return proposal(plan, role) ? { plan } : { blocked:'没有构成可用的本机制作草稿。' }
}
