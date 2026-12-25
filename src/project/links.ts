// Lightweight suggestions only. Never resolve a model-provided path or read an unlisted file.
import type { Section } from './tasks.ts'

export function neighbors(sections: Section[], paths: string[]) {
  const files = new Set(paths)
  const seen = new Set(sections.map((s) => s.path))
  const next = new Set<string>()
  for (const { text, path } of sections) {
    const dir = path.split('/').slice(0, -1)
    const add = (relative: string, extensions: string[]) => {
      const parts = [...dir]
      for (const part of relative.split('/')) {
        if (!part || part === '.') continue
        if (part === '..') {
          if (!parts.length) return
          parts.pop()
        } else parts.push(part)
      }
      const key = parts.join('/')
      const hit = extensions.map((ext) => key + ext).find((p) => files.has(p))
      if (hit && !seen.has(hit)) next.add(hit)
    }
    if (/\.[cm]?[jt]sx?$|\.vue$|\.svelte$/.test(path)) {
      for (const [, dep] of text.matchAll(
        /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"](\.\.?\/[^'"\n]{1,250})['"]/g,
      ))
        add(dep, ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js'])
    } else if (path.endsWith('.rs')) {
      for (const [, dep] of text.matchAll(/\bmod\s+(\w+)\s*;/g)) add(dep, ['.rs', '/mod.rs'])
    } else if (path.endsWith('.py')) {
      for (const [, dep] of text.matchAll(/^\s*from\s+\.([\w.]+)\s+import/gm))
        add(dep.replaceAll('.', '/'), ['.py', '/__init__.py'])
    }
  }
  return [...next].slice(0, Math.max(0, 12 - seen.size))
}
