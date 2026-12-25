import { createContext, useContext } from 'react'
import type { Project } from '../chat/state'
export const ActiveProject = createContext<{
  thread: string
  engine?: import('../chat/state').Engine
  engineReason?: string
  current?: Project
  projects: Project[]
  add?: () => void
}>({ thread: '', projects: [] })
export function ProjectSelect({
  value,
  onChange,
  disabled,
}: {
  value: string
  onChange: (v: string) => void
  disabled: boolean
}) {
  const { projects, add } = useContext(ActiveProject)
  return (
    <>
      <label>
        本地项目
        <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
          <option value="">不读取代码</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {projects.some((q) => q.id !== p.id && q.name === p.name) ? ' · ' + p.path : ''}
            </option>
          ))}
        </select>
      </label>
      {!projects.length && (
        <button className="link" disabled={disabled} onClick={add}>
          添加本地项目
        </button>
      )}
    </>
  )
}
