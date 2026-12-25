import { currentInstruction, requiresLocal } from './currentInstruction.ts'
import { reviewSubjects, type Format } from '../creation/skills/shared/proposal.ts'

export type LocalReviewDecision =
  | { kind: Format; additional?: Format[] }
  | { blocked: string }

export function disablesSkills(text: string) {
  return /(?:别(?:用|使用|调用)|不要(?:用|使用|调用)|不(?:用|使用|调用)|禁用)\s*(?:任何|全部|所有)?\s*技能(?!\s*(?:吗|么|是不是))/u.test(currentInstruction(text))
}
/** A draft-only handoff is not authorization to write files, implement, or delegate work. */
export function designDraftOnly(text: string) {
  const direct = currentInstruction(text)
  const targets = /需求(?:规格|说明|文档)?/u.test(direct) && /\bSDD\b|技术设计|详细设计/iu.test(direct)
  const onlyDraft = /(?:只要|只需|只|仅限|仅)\s*(?:先)?\s*(?:写|拟|起草|输出|整理|给出|给我|提供)?\s*(?:一份|两份)?\s*(?:需求|SDD|技术设计|详细设计)/iu.test(direct)
  const noImplementation = /(?:不|不要|别|禁止)\s*(?:实施|实现|改(?:动|写)?代码|执行|落盘)/u.test(direct)
  return targets && (onlyDraft || noImplementation)
}
export function localReviewDecision(text: string): LocalReviewDecision | undefined {
  const visible = currentInstruction(text)
  // A restriction on where data can go is independent of the user's goal.
  const local = requiresLocal(text)
  if (disablesSkills(text))
    return local ? { blocked: '已按要求不使用技能，也没有发送给模型。' } : undefined
  const textHold = { blocked: '本次未发送。当前没有可离线整理这段文字的能力。草稿已保留。' }
  const hold = local ? (/整理|总结|摘要|提炼|归纳|summari[sz]/iu.test(visible)
    ? textHold
    : { blocked: '已保留草稿，不会发送给模型。请说明要复核的原件，制作和保存需要单独确认。' }) : undefined
  if (designDraftOnly(text) || /只讨论|只解释|(?:不用|不要|别|禁止|无需|不必|不)(?:再|去)?(?:复核|检查|核对|分析|看|听)/u.test(visible)) return hold
  if (!local && /(?:允许|请|让|使用|用)模型/u.test(visible)) return

  const request = visible.replace(/(?:不要|不得|不许|禁止|别|不需要|不)(?:再|重新|自动)?(?:生成|制作|重做|编辑|修改|覆盖|保存|发布|另存)/gu, '')
  if (/生成|制作|重做|编辑|修改|覆盖|保存|发布|另存|只改|改成|帮我做/u.test(request)) return hold

  const inspect = /复[查核检]|检[查测]|核对|听(?:下|听|一下)|看(?:下|看|一下)/u.test(request)
  const question = /为什么|怎么|哪里|有没有|分析|是否/u.test(request)
  const concrete = /原件|原曲|原片|原图|上次|刚才|之前|以前|原来|已有|这[首张段个次份]|那[首张段个份]|[\d一二三四五六七八九十]+\s*秒/u.test(request)
  if (!local && (!concrete || /(?:怎么|如何|怎样)(?:才能|可以|去)?(?:检查|复核|核对)|是什么意思|是什么[?？]?$|接口|源码|报错/u.test(request))) return
  if (!inspect && !question && !(local && request.includes('查'))) return hold

  // A reference to the soundtrack of a video doesn't identify two files.
  const subjects = new Set<Format>()
  for (const clause of request.split(/[、,;。?!\n]|和|以及|还有|同时/u)) {
    const matches = reviewSubjects(clause)
    if (matches.length > 1) return hold
    if (matches.length) subjects.add(matches[0])
  }
  const [kind, ...additional] = subjects
  if (!kind) return hold
  return additional.length ? { kind, additional } : { kind }
}
