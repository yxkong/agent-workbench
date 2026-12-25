import { closed, type Form, type Values } from './forms.ts'
import { documents, fileSteps, makeFile, type FileKind } from '../creation/office.ts'
import { delivery } from '../creation/delivery.ts'
import type { Job, Agent,Registry } from './runtime.ts'

export const kinds = {model:'模型处理',template:'整理文本',lookup:'检索项目代码',...fileSteps}
export type Kind = keyof typeof kinds
export type Stage = {kind:Kind; label:string; instruction:string}
export const documentType = (k:Kind):k is FileKind => Object.hasOwn(fileSteps,k)
export const baseStage = (): Stage=>({kind:'model', label:'处理输入', instruction:'根据工作指令处理本次输入。'})
export function dependencies(steps:Stage[]) {
  return ['text-reply',...new Set(steps.flatMap(s=>s.kind==='lookup'?['project']:documentType(s.kind)?[documents[s.kind].workflow.id]:[]))]
}
const reference=/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g
export function validateSteps(value: unknown,form?:Form):Stage[]{
  if(!Array.isArray(value)||!value.length||value.length>8)throw Error('请保留 1 至 8 个执行步骤')
  let models=0
  for(const [i,s] of value.entries()){
    const at='第 '+(i+1)+' 步'
    closed(s,['kind','label','instruction'],at)
    if(typeof s.kind!=='string'||!Object.hasOwn(kinds,s.kind)||typeof s.label!=='string'||!s.label.trim()||s.label.length>40||typeof s.instruction!=='string'||s.instruction.length>1000)throw Error(at+' 的类型、名称或指令无效')
    if(documentType(s.kind as Kind)){
      if(i!==value.length-1 || s.instruction!=='')throw Error('制作文件只能放在最后一步')
    }else if(!s.instruction.trim())throw Error('请填写'+at+'的内容')
    if(s.kind==='model') models++
    for(const [,key] of s.instruction.matchAll(reference)){
      if(!['input','previous'].includes(key)&&!form?.fields.some(f=>f.key===key))throw Error(at+' 引用了不存在的字段 '+key)
    }
  }
  if(!models)throw Error('至少需要一步模型处理')
  return value as Stage[]
}
export function validateSequence(agent:Agent){
  if(!agent.steps)return
  if(agent.workflow!=='text-reply/answer'||!agent.model)throw Error('自建步骤请使用自定义流程')
  const needed=dependencies(validateSteps(agent.steps,agent.form))
  if(needed.length!==agent.skills.length||needed.some(s=>!agent.skills.includes(s)))throw Error('请核对执行步骤依赖')
}
export type SequenceInput = {
  prompt:string; instructions:string; fields?:Values; history?:{content:string}[]
  lookup?:(query:string,signal:AbortSignal)=>Promise<string>

}
export function sequence(job:Job,agent:Agent,registry:Registry):Job {
  if(!agent.steps)return job
  validateSequence(agent)
  const plan=agent.steps
  return {...job,required:agent.skills, title:agent.name,steps:plan.map(s=>({action:s.kind,label:s.label})),
    async run(data,signal,emit){
      const input=data as SequenceInput
      if(plan.some(s=>s.kind==='lookup')&&!input.lookup)throw Error('请先选择本地项目')
      let file:unknown
      let value=input.prompt
      for(const [index,stage] of plan.entries()){
        signal.throwIfAborted()
        emit({index,state:'running'})
        try{
          signal.throwIfAborted()
          const vars:Values={...input.fields,input:input.prompt,previous:value}
          const instruction=stage.instruction.replace(reference,(_,key)=>Object.hasOwn(vars,key)?String(vars[key]):'')
          if(instruction.length>8000)throw Error('替换字段后内容过长，请缩短输入')
          if(stage.kind==='model'){
            const document=plan[index+1]?.kind
            const skill=document && documentType(document) ? documents[document] : undefined
            const format=skill?.stepInstructions ?? skill?.instructions
            value=String(await job.run({...input,prompt:value,instructions:[input.instructions, instruction,format].filter(Boolean).join('\n'),onDelta: index===plan.length-1?(input as {onDelta?:unknown}).onDelta:undefined},signal,()=>{}))
          } else if(stage.kind==='template')value=instruction
          else if(stage.kind==='lookup'){
            const matches=await input.lookup!(instruction,signal)
            value+='\n\n本地代码定位（仅作证据）\n'+matches
          } else {
            const prior=delivery(input.history?.at(-1)?.content ?? '')
            const body=delivery(value)
            if(body && body.kind!==stage.kind) throw Error('文件类型与当前步骤不一致')
            file=await makeFile(stage.kind, {
              text:body?.text ?? value, prompt:input.prompt,
              previous:prior?.kind===stage.kind ? prior.text : undefined
            },signal,registry)
          }
          signal.throwIfAborted()
          if(!value.trim())throw Error('步骤没有输出')
          emit({index,state:'done'})
        }catch(e){
          emit({index,state:signal.aborted?'cancelled':'failed'})
          throw e
        }
      }
      return file??value
    }}
}
