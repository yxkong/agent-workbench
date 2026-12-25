import type { Change, Selection } from './tasks.ts'

const bytes = (text: string) => new TextEncoder().encode(text).length
function position(file: string, change: Change) {
  const at = file.indexOf(change.find)
  if (at < 0 || file.lastIndexOf(change.find) !== at || bytes(file.slice(0, at)) !== change.offset)
    throw Error('修改依据已变化')
  return at
}

// Mirror only the confirmed replacements. A fresh project_read would discard the host undo snapshot.
export function editedSelection(selection: Selection, changes: Change[]): Selection {
  const files = { ...selection.files }
  const sections = changes.map((change) => {
    const file = files[change.path]
    const at = position(file, change)
    const section = selection.sections.find((s) => s.path === change.path)
    if (!section?.text.includes(change.find)) throw Error('修正超出原选段')
    files[change.path] = file.slice(0, at) + change.replace + file.slice(at + change.find.length)
    const text = section.text.replace(change.find, () => change.replace)
    return { ...section, text, end: section.start + text.split('\n').length - 1 }
  })
  return { ...selection, files, sections }
}

// Write just the second delta, but display and reverse the entire change as one batch.
export function combinedChanges(original: Selection, first: Change[], correction: Change[]) {
  const merged = first.map((initial) => {
    const next = correction.find((change) => change.path === initial.path)
    if (!next) return initial
    const file = original.files[initial.path]
    const a = position(file, initial)
    const current = file.slice(0, a) + initial.replace + file.slice(a + initial.find.length)
    const b = position(current, next)
    const left = Math.min(a, b)
    const right = Math.max(a + initial.replace.length, b + next.find.length)
    const find = file.slice(left, right - initial.replace.length + initial.find.length)
    const replace = current.slice(left, b) + next.replace + current.slice(b + next.find.length, right)
    if (find === replace || bytes(find + replace) > 16384) throw Error('修正无法保留整批撤销')
    return {
      path: initial.path,
      offset: bytes(file.slice(0, left)),
      line: file.slice(0, left).split('\n').length,
      find,
      replace,
    }
  })
  if (correction.some((c) => !first.some((p) => p.path === c.path))) throw Error('修正超出原文件')
  return merged
}

export type TestResult = { ok: boolean; exit: number | null; output: string }

// Node can exit successfully even if a test glob matches nothing.
export function emptyTestRun(result?: TestResult) {
  return (
    result?.ok &&
    result.exit === 0 &&
    /^(?:1\.\.0\r?\n# tests 0\r?\n# suites |ℹ tests 0\r?\nℹ suites )/m.test(result.output)
  )
}

// Strip the executable directory only. Arguments can themselves contain slashes.
export function testCommandLabel(command: string) {
  const parts = command.match(
    /(?:^|[\\/])([^\\/\s]+ (?:--test|--experimental-strip-types|-I|test)(?: .*)?)$/,
  )
  return parts?.[1] ?? command.split(/[\\/]/).at(-1)!
}

export type VerificationPoint = { paths: string[]; digest: string }

export async function verificationPoint(
  root: string,
  files: Selection['files'],
  paths: string[],
  tests: string[],
): Promise<VerificationPoint | undefined> {
  if (!paths.length || !tests.length || !crypto.subtle || paths.some((p) => !Object.hasOwn(files, p)))
    return
  const snapshot = JSON.stringify([root, tests, paths.map((p) => [p, files[p]])])
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot))
  return {
    paths,
    digest: Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join(''),
  }
}
