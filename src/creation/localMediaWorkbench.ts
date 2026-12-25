import { runWorkbenchTurn, type Operation, type Step } from '../core/workbenchTurn.ts'
import { makeMedia, mediaSkills, originalBlob, readMediaOriginal, type MediaInput, type MediaKind, type RecordItem } from './media.ts'

type Call = Extract<Step, { kind: 'call' }>['call']

/** Plan from the already explicit offline request and actual previous step, not another model call. */
export async function runLocalMediaWorkbench(
  kind: MediaKind,
  input: MediaInput,
  signal: AbortSignal,
  temporary: boolean,
  current: () => boolean,
  observed?: (item: RecordItem) => void,
  onFailure?: (item: RecordItem) => void,
) {
  const skill = mediaSkills[kind]
  if (input.speech || input.revision || !Object.hasOwn(skill.workflows, input.action) ||
      (kind === 'audio' && (input.file || input.moreClips?.length)) || (temporary && (input.file || input.moreClips?.length)))
    throw Error('本机制作不能附带外部连接、未获准材料或未装配的动作。')
  const action = input.action
  const label = kind === 'image' ? '图片' : kind === 'video' ? '视频' :
    action === 'speech' ? '旁白' : action === 'music' ? '配乐' : '音效'
  const make: Call = { id: crypto.randomUUID(), name: 'local_media_make', args: { action } }
  const checkId = crypto.randomUUID()
  const receipts = new Map<string, Operation>()
  let made: RecordItem | undefined
  let checked: RecordItem | undefined
  let failure: unknown
  const decide = await runWorkbenchTurn({
    current,
    signal,
    async select(history) {
      if (!history.length) return { kind:'call', call:make }
      if (history.length === 1 && history[0].operation.id === make.id && made?.digest && receipts.has(make.id)) {
        return { kind:'call', call:{ id:checkId,name:'verify_local_media',args:{ original:made.id, digest:made.digest } } }
      }
      return { kind:'text', text:'没有可供下一步复验的原件。' }
    },
    async admit(frame) {
      if (frame.id === make.id && frame.name === make.name) return {
        validate: args => Object.keys(args).length === 1 && args.action === action,
        definition: {
          name: make.name,
          label,
          description: '运行已经批准的本机媒体动作与检查，只读取本轮明确选定的原料，不调用供应商。',
          parameters: { type:'object',additionalProperties:false,required:['action'],
            properties:{action:{type:'string',enum:[action]}} },
          async execute(_id, _params, stepSignal) {
            try {
              const item = await makeMedia(kind, input, stepSignal ?? signal, onFailure, temporary)
              const review = item.reviews?.at(-1)
              if (item.kind !== kind || item.skill !== skill.id || item.version !== skill.version ||
                  !item.blob || !item.digest || !review || review.outcome === 'failed')
                throw Error(label + '未通过本机检查，没有交付。')
              observed?.(item)
              made = item
              const text = '技术检查已完成，待按同一原件核对 ' + item.id
              receipts.set(make.id, {id:make.id,text})
              return { content:[{type:'text',text}],details:{ source:item.id } }
            } catch (error) {
              failure = error
              throw error
            }
          },
        },
      }
      const original = made
      if (frame.id !== checkId || frame.name !== 'verify_local_media' || !original?.digest || !receipts.has(make.id)) return
      const digest = original.digest
      return {
        validate: args => Object.keys(args).length === 2 && args.original === original.id && args.digest === digest,
        definition: {
          name:frame.name,
          label:'核对同一原件',
          description:'按本轮已有的产物引用、版本和摘要核对，不重做或选择其他作品。',
          parameters:{type:'object',additionalProperties:false,required:['original','digest'],
            properties:{original:{type:'string',enum:[original.id]},digest:{type:'string',enum:[digest]}}},
          async execute(_id, _params, stepSignal) {
            try {
              const item = temporary
                ? {...original,blob:await originalBlob(original)}
                : await readMediaOriginal(kind, original.id, digest)
              ;(stepSignal ?? signal).throwIfAborted()
              if (item.kind !== kind || item.skill !== skill.id || item.version !== skill.version || item.input.action !== action)
                throw Error('原件或技能版本已变化，未交付替代结果。')
              checked = item
              const text='已制作本机'+label+'。'
              receipts.set(checkId,{id:checkId,text})
              return {content:[{type:'text',text}],details:{source:item.id}}
            } catch (error) {
              failure = error
              throw error
            }
          },
        },
      }
    },
    async operation(id) { return receipts.get(id) },
    async decide({ operation, toolError }) {
      if (!operation || toolError) return { kind:'blocked', reason:label+'缺少可验收的本机原件；没有重新制作。' }
      if (operation.id === make.id) return { kind:'continue',evidence:operation.text }
      if (operation.id === checkId && checked) return { kind:'done',text:operation.text }
      return {kind:'blocked',reason:'未取得当前原件的验证，未重做。'}
    },
  })
  if (decide.kind !== 'done' || !checked)
    throw failure ?? Error(decide.kind === 'blocked' ? decide.reason : '本机制作未取得有效回执。')
  return { original:checked,text:decide.text,steps:['本机制作与技术检查','按摘要核对同一原件'] }
}
