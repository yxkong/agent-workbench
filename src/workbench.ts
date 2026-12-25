import { projectModule } from './project'
import { compose, type Module } from './compose'
import type { Profile } from './core/profile'
import { textModule } from './models/panel'
import { media } from './creation/catalog'
export type ManagedModels = {
  items: import('./models/services').Service[]
  panel: import('react').ReactNode
}
export type ConversationSkill = {
  id: string
  budget?: string
  matches: (text: string) => boolean
  engineIssue?: (engine: import('./chat/state').Engine, reason?: string) => string
  label: string
  example: string
  run: (task: {
    service: import('./models/services').Service
    engine: import('./chat/state').Engine
    project?: import('./chat/state').Project
    thread: string
    task: import('./core/tasks').TaskRef
    generation?: string
    restoreReadOnly?: boolean
    job: import('./core/runtime').Job
    signal: AbortSignal
    progress: (label: string) => void
    manager: import('./models/transport').ModelManager
    onUsage: NonNullable<import('./models/transport').TextTask['onUsage']>
    prompt: string
  }) => Promise<import('react').ReactNode>
}
type Extensions = {
  conversation?: ConversationSkill
  createAsset?: (kind: import('./creation/catalog').Creation['id'], handoff?: { prompt?: string; images?: { name: string; mime: string; data: string }[] }) => void | Promise<void>
  useManaged?: () => ManagedModels | undefined
  LinkedPanel?: import('react').ComponentType<{ panel: 'agents' | 'skills' | 'official-skills' }>
  Frame?: import('react').ComponentType<import('./chat/Workbench').FrameProps>
  modules?: Module[]
  useModulesEnabled?: () => boolean
}
export function workbench(
  profile: Profile,
  mark: string,
  {
    createAsset,
    conversation,
    modules = [],
    useModulesEnabled = () => true,
    Frame,
    LinkedPanel,
    useManaged = () => undefined,
  }: Extensions = {},
) {
  const shared = [textModule, projectModule]
  const catalog = compose(profile, mark, [...shared, ...modules])
  const standardCatalog = modules.length ? compose(profile, mark, shared) : catalog
  return {
    Frame,
    LinkedPanel,
    conversation,
    createAsset,
    media,
    useManaged,
    ...catalog,
    useCatalog() {
      return useModulesEnabled() ? catalog : standardCatalog
    },
  }
}
