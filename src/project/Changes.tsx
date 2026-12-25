import { invoke } from '@tauri-apps/api/core'
import { useLayoutEffect, useRef } from 'react'
import { FileDiff, FlaskConical, RotateCcw } from 'lucide-react'
import { sensitiveTestOutput, testFeedback, testOutputTail, type Change } from './tasks'
import { message } from '../run'

import {
  emptyTestRun,
  testCommandLabel,
  type TestResult as Result,
  type VerificationPoint,
} from './verification'
export type Operations = {
  point?: VerificationPoint
  resumed?: { count: number; location: string }
  testing?: boolean
  profile?: import('./modes').ProjectProfile
  token: string
  changes: Change[]
  applied: boolean
  undone?: boolean
  tests: string[]
  root: string
  running?: boolean
  note?: string
  result?: Result
}
export function operationReceipt(op: Operations): import('../chat/state').Receipt {
  return {
    edit: op.applied ? 'applied' : op.undone ? 'undone' : op.changes.length ? 'proposed' : 'none',
    count: op.resumed?.count ?? op.changes.length,
    test:
      op.testing || emptyTestRun(op.result)
        ? 'unknown'
        : op.result
          ? op.result.ok
            ? 'passed'
            : 'failed'
          : 'idle',
    ...(op.point && op.applied && !op.running && !op.result && !op.testing ? { point: op.point } : {}),
  }
}

export function failedOperation(op: Operations, test: boolean, error: unknown): Operations {
  const note = message(error)
  const unknown = test && note !== '已取消，未执行操作'
  return {
    ...op,
    running: false,
    note,
    testing: unknown || op.testing,
    result: unknown ? undefined : op.result,
    point: undefined,
  }
}

export async function applyBatch(value: Operations, automatic?: string): Promise<Operations> {
  const patches = value.changes.map(({ path, offset, find, replace }) =>
    value.applied ? { path, offset, find: replace, replace: find } : { path, offset, find, replace },
  )
  await invoke('project_write', { token: value.token, patches, automatic: automatic ?? null })
  const note =
    (value.applied ? '已撤销' : automatic ? '已自动编辑' : '已写入') +
    ' ' +
    patches.length +
    ' 个文件 · 待验证'
  return {
    ...value,
    applied: !value.applied,
    undone: value.applied,
    note,
    running: false,
    testing: false,
    result: undefined,
  }
}
export function Changes({
  canTest,
  value,
  update,
  disabled,
  recover,
}: {
  canTest: boolean
  value: Operations
  update: (v: Operations, receipt?: string) => void
  disabled: boolean
  recover: (prompt: string) => void
}) {
  const inactive = value.running || disabled
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (value.resumed) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [value.resumed])
  const failure = value.result && !value.result.ok ? value.result : undefined
  async function execute(command?: string) {
    if (inactive) return
    update({ ...value, note: '等待批准…', running: true, testing: !!command })
    try {
      if (command) {
        const result = await invoke<Result>('project_test', { token: value.token, command })
        const note = testFeedback(result, false).text + ' · ' + (result.exit ?? '中断')
        update(
          { ...value, note, result, running: false, testing: false },
          note + ' · ' + testCommandLabel(command),
        )
      } else {
        const next = await applyBatch(value)
        update(next, next.note)
      }
    } catch (e) {
      update(failedOperation(value, !!command, e), message(e))
    }
  }
  return (
    <div className="change-set" ref={panel}>
      {value.resumed && (
        <p role="status">已核对 {value.resumed.count} 个文件。仅恢复测试入口，未重放写入或授权。</p>
      )}
      {failure && (
        <>
          <div className="test-row">
            <b>{failure.exit === null ? '测试中断' : '退出码 ' + failure.exit}</b>
            {sensitiveTestOutput(failure.output) ? (
              <span>输出可能含有密钥，请先脱敏再加入草稿。</span>
            ) : (
              <button
                className="sub"
                disabled={inactive}
                onClick={() =>
                  recover(
                    '上轮测试失败。请结合最新源码检查原因，给出修复建议和验证步骤。' +
                      (failure.output
                        ? '以下为测试失败摘要，可能不完整。\n' +
                          testOutputTail(failure.output, value.root)
                        : '测试命令没有返回输出。'),
                  )
                }
              >
                {failure.output ? '将失败输出加入草稿' : '起草排查请求'}
              </button>
            )}
          </div>
          {failure.output && <pre className="test-output">{failure.output}</pre>}
        </>
      )}
      {value.changes.length > 0 && (
        <>
          {value.changes.map((edit) => (
            <details key={edit.path + ':' + edit.offset} open={!value.applied || !value.result}>
              <summary className="change-tabs">
                <FileDiff />
                {edit.path} · L{edit.line}
              </summary>
              <pre className="minus">
                {edit.find
                  .split('\n')
                  .map((x) => '− ' + x)
                  .join('\n')}
              </pre>
              <pre className="plus">
                {edit.replace
                  .split('\n')
                  .map((x) => '+ ' + x)
                  .join('\n')}
              </pre>
            </details>
          ))}
          <div className="test-row">
            <b>
              {value.applied ? '已应用' : '建议修改'} · {value.changes.length} 个文件
            </b>
            <button
              className={value.applied ? 'sub' : 'sub apply-all'}
              disabled={inactive}
              onClick={() => void execute()}
            >
              {value.applied ? (
                <>
                  <RotateCcw />
                  撤销全部
                </>
              ) : (
                '应用全部修改'
              )}
            </button>
          </div>
        </>
      )}
      {canTest && (
        <div className="test-row tests">
          <b>
            {value.profile === 'full'
              ? '运行测试'
              : value.profile === 'patch' || value.profile === 'assist'
                ? '已禁用测试'
                : '测试需单独批准'}
          </b>
          {value.tests.map((t) => (
            <button
              className="sub"
              title={t}
              disabled={inactive}
              key={t}
              onClick={() => void execute(t)}
            >
              <FlaskConical />
              {testCommandLabel(t)}
            </button>
          ))}
          {!value.tests.length && value.profile !== 'patch' && value.profile !== 'assist' && (
            <span>未检测到支持的测试命令</span>
          )}
        </div>
      )}
      {canTest && value.tests.length > 0 && <p>测试以当前用户权限运行，请仅批准可信项目。</p>}
      {value.note && <p role="status">{value.note}</p>}
      {value.result?.ok && <pre className="test-output">{value.result.output}</pre>}
    </div>
  )
}
