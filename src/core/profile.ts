export type Profile = {
  name: string
  identifier: string
  theme: Record<string, string>
  mediaAdapters?: { mode: 'custom' | 'builtin'; ids: string[] }
}
export function allowsCustomMediaAdapters(profile: Pick<Profile, 'mediaAdapters'>) {
  return profile.mediaAdapters?.mode !== 'builtin'
}
const tokens = new Set(['accent', 'pressed', 'soft', 'ink', 'edge'])
export function validateProfile(p: Profile): Profile {
  if (
    !p ||
    typeof p.name !== 'string' ||
    !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(p.name) ||
    p.name.trim() !== p.name ||
    typeof p.identifier !== 'string' ||
    !/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(p.identifier)
  )
    throw Error('产品名称或安装标识无效')
  if (!p.theme || typeof p.theme !== 'object' || Array.isArray(p.theme)) throw Error('产品主题无效')
  for (const [k, v] of Object.entries(p.theme)) {
    if (!tokens.has(k) || typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v))
      throw Error('无效的主题颜色 · ' + k)
  }
  if (p.mediaAdapters !== undefined) {
    if (
      !p.mediaAdapters ||
      !['custom', 'builtin'].includes(p.mediaAdapters.mode) ||
      !Array.isArray(p.mediaAdapters.ids) ||
      !p.mediaAdapters.ids.length ||
      new Set(p.mediaAdapters.ids).size !== p.mediaAdapters.ids.length ||
      p.mediaAdapters.ids.some((id) => !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id))
    )
      throw Error('产品媒体适配器装配无效')
  }
  return p
}
