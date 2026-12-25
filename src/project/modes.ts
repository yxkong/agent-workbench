export const modes = {
  chat: { title: '仅用对话' },
  plan: { title: '规划', hint: '只读分析架构和实施步骤' },
  review: { title: '审查', hint: '只读检查缺陷与风险' },
  code: { title: '项目任务', hint: '按会话权限执行项目任务' },
}
export type Mode = keyof typeof modes
export type ProjectMode = Exclude<Mode, 'chat'>

export const policies = {
  read: { title: '只读', hint: '分析代码、给出建议，不写入或运行测试。' },
  batch: { title: '整批审批', hint: '整批修改、测试和命令分别确认。' },
  auto: { title: '会话内自动编辑', hint: '自动应用选段修改，测试和命令单独确认。' },
  full: { title: '完全访问', hint: '读写项目内外的文件，运行命令和访问网络。仅本会话。' },
  patch: { title: '自定义 · 整批审批', hint: '写入前检查差异，禁止测试。' },
  assist: { title: '自定义 · 自动编辑', hint: '自动应用选段修改，禁止测试。' },
}
export type Policy = keyof typeof policies
export const supportsTools = (engine?: string) =>
  !!engine && ['pi', 'codex', 'claude', 'dsh'].includes(engine)
export const needsGrant = (policy: string) => ['auto', 'full', 'assist'].includes(policy)
export const maxToolCalls = 64
export const commandsAllowed = (profile?: string) =>
  profile === 'batch' || profile === 'auto' || profile === 'full'
export const testsAllowed = (policy: Policy) => commandsAllowed(policy)
export const customPolicy = (policy: Policy) => policy === 'patch' || policy === 'assist'
export const permissionHint = (p: Policy) =>
  p === 'full'
    ? '可运行命令和联网 · 可访问项目外文件'
    : p === 'read'
      ? '只读'
      : (p === 'auto' || p === 'assist' ? '自动编辑' : '整批审批') +
        (testsAllowed(p) ? ' · 测试另批' : ' · 禁止测试')

// One contract for automatic discovery, hand-picked files, project agents and every executor.
// Chat has no project binding. A code suggestion cannot become an editable operation.
export function projectProfile(mode: ProjectMode, policy: Policy) {
  if (mode === 'plan' || mode === 'review') return mode
  if (mode !== 'code') throw Error('未知的项目模式')
  switch (policy) {
    case 'read':
      return 'suggest' as const
    case 'batch':
      return 'batch' as const
    case 'full':
    case 'patch':
    case 'assist':
    case 'auto':
      return policy
    default:
      throw Error('未知的编辑权限')
  }
}
export type ProjectProfile = ReturnType<typeof projectProfile>
export const profileTitles: Record<ProjectProfile, string> = {
  plan: '规划',
  review: '审查',
  suggest: '编码只读',
  batch: policies.batch.title,
  auto: '自动编辑',
  full: '完全访问',
  patch: policies.patch.title,
  assist: policies.assist.title,
}
export type ProjectBinding = { mode: ProjectProfile; token: string }
