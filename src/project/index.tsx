import {FormFields} from '../FormFields'
import {submitValues,type Values} from '../core/forms'
import { createContext, useContext,useState } from 'react'
import { FolderCode } from 'lucide-react'
import type { Module, Workspace } from '../compose'
import type { Agent } from '../core/runtime'
import { projectAgents, projectRegistry, projectSkill } from './tasks'
export const UseInChat = createContext<(a: Agent, parameters?: string) => void>(() => {})
function OpenProject({ agent }: Workspace) {
  const choose = useContext(UseInChat)
  const [values,change]=useState<Values>({})
  if(agent.form?.fields.length){
    let parameters='',error=''
    try {
      const data=submitValues(agent.form,values)
      parameters=['任务要求：'+agent.instructions,...agent.form.fields.filter(f=>Object.hasOwn(data,f.key)).map(f=>f.label+' '+data[f.key])].join('\n')
    }catch(e){error=(e as Error).message}
    return <section className="card parameters"><h3>{agent.name}</h3><FormFields form={agent.form} values={values} change={change}/>{error&&<p>{error}</p>}<button className="primary" disabled={!!error} onClick={()=>choose(agent, parameters)}>带入项目草稿</button></section>
  }
  return (
    <button className="sub" onClick={() => choose(agent)}>
      新建会话
    </button>
  )
}
export const projectModule: Module = {
  agents: projectAgents,
  registry: projectRegistry,
  skills: [projectSkill],
  workspaces: { 'workspace→report': { icon: FolderCode, panel: OpenProject } },
}
