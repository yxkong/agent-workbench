import type { TaskArtifact } from './tasks.ts'

export type Check = TaskArtifact['checks'][number] & {
  id?: string
  evidence: string
  next?: string
  position?: number
  reasonCode?: string
}
export type Assessment = { checks: Check[]; outcome: 'failed' | 'review' | 'passed' }
export function assess(checks: Check[], required: readonly string[] = []): Assessment {
  const reported = new Set(checks.flatMap(check => check.id ? [check.id] : []))
  checks = [...checks, ...required.filter(id => !reported.has(id)).map(id => ({
    id, name: '必检缺失 · ' + id, status: 'unverified' as const, evidence: '必检未返回可核实的证据。',
  }))]
  if (
    !checks.length ||
    checks.some(
      (c) =>
        !c.name.trim() || !c.evidence.trim() || (c.id !== undefined && !/^[a-z][a-z0-9_.-]{1,63}$/.test(c.id)) || !['passed', 'failed', 'unverified'].includes(c.status) ||
        (c.reasonCode !== undefined && (c.status !== 'failed' || !/^[a-z][a-z0-9_.-]{1,63}$/.test(c.reasonCode))),
    ) ||
    new Set(checks.map((c) => c.name)).size !== checks.length ||
    new Set(checks.flatMap(c => c.id ? [c.id] : [])).size !== checks.filter(c => c.id).length
  )
    throw Error('技能未返回完整的检查依据。')
  return {
    checks,
    outcome: checks.some((c) => c.status === 'failed')
      ? 'failed'
      : checks.some((c) => c.status === 'unverified')
        ? 'review'
        : 'passed',
  }
}

export function failure(report: Assessment) {
  return report.checks
    .filter((c) => c.status === 'failed')
    .map((c) => [c.name, c.evidence, c.next].filter(Boolean).join(' · '))
    .join('。')
}
