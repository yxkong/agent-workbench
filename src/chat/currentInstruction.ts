export function currentInstruction(text: string) {
  return text.normalize('NFKC').replace(/```[\s\S]*?```|`[^`\n]+`|「[^」]*」|“[^”]*”|"[^"\n]*"|^[ \t]*>.*$/gmu, ' ').trim()
}

/** Consultation can load guidance, but grants no tool, submission or creation. */
export function guidanceOnly(text: string) {
  const instruction = currentInstruction(text)
  const deny = /(?:不要|别|禁止|不用|无需|不必|不需要|不想|暂不|不)(?:\s*(?:再|重新|自动|替我|帮我|要))?\s*(?:制作|生成|创建|导出|编辑|修改|改|另存|交付|出(?:个|一[份张]|文件)|做(?:成|[一二两三四五六七八九十0-9]|\s*(?:Excel|PPT|Word)))|\b(?:do not|don't|never)\s+(?:make|generate|edit|create|export)\b/iu
  const only = /(?:只|仅)(?:需|要)?\s*(?:解释|讨论|分析|点评|评价|讲解|说说|给(?:个|一份)?(?:建议|方案))|(?:只要|仅需)\s*(?:(?:制作|生成|编辑|修改)\s*)?(?:思路|方案|建议)|\b(?:just|only)\s+(?:explain|discuss|propose)\b/iu
  if (deny.test(instruction) || only.test(instruction)) return true
  const query = /(?:什么|哪些|哪几|为何|为什么|多少|够不够|合不合适|怎么|如何|怎样|需要的[列项]|需要[哪什么]|要准备|区别|是否)|\b(?:what|which|how|why)\b/iu
  const execute = /(?:制作|生成|创建|导出|编辑|修改|交付|做(?:成|[一二两三四五六七八九十0-9]|\s*(?:Excel|PPT|Word))|\b(?:make|create|generate|edit|export)\b)/iu
  if (/[，,]\s*(?:然后|再|接着|最后)\s*(?:请|给我|帮我)?\s*(?:制作|生成|创建|导出|编辑|修改|交付|做(?:成|[一二两三四五六七八九十0-9]))/u.test(instruction)) return false
  const clauses = instruction.split(/[。.!！?？;；\n]+/u).map((clause) => clause.trim()).filter(Boolean)
  return clauses.some((clause) => query.test(clause)) &&
    !clauses.some((clause) => execute.test(clause) && !query.test(clause))
}

/** Destination constraints attach to the current user's instruction, not quoted material. */
export function requiresLocal(text: string) {
  const instruction = currentInstruction(text)
  const local = /(?:只|仅|限|留|保持)\s*[在用于]?\s*(?:本机|本地)|(?:离线|断网)\s*(?:处理|执行|运行|整理|完成|分析|检查|制作)|(?:不出|不得离开|不能离开)\s*(?:本机|本地)|\b(?:local[- ]only|offline only|(?:keep|process|run)\b[^.!?;\n]{0,42}\b(?:offline|on (?:this|the) device))\b/iu
  const prohibited = /(?:不(?:要|得|许|能|可(?:以)?|允许|必|用)?|严禁|禁止|别|无需)\s*(?:将|把)?\s*[^。；;，,?!\n]{0,18}?(?:外发|联网|上传|发出去|(?:使|调)?用模型|(?:发送?|传输?)\s*(?:[^。；;，,?!\n]{0,18}?)\s*(?:给|到|至|向|往)\s*(?:任何|任意)?\s*(?:模型|云端|外部|网络|远程服务))/u
  const english = /\b(?:(?:never|do not|don't|must not|cannot|can't|may not)\s+(?:upload|share|transmit|send|(?:call|use)\s+(?:any\s+|a\s+|the\s+)?(?:remote\s+)?(?:model|api|cloud services?)|connect\s+to)|no\s+(?:internet|network\s+(?:access|calls?)|cloud services?))\b/iu
  return instruction.split(/[。；;，,!?\n]/u).some((clause) => {
    if (/(?:是什么(?:意思)?|是什么意思)\s*$/u.test(clause.trim())) return false
    if (!/请|务必|一定|(?:帮|替)我/u.test(clause) && /(?:吗|么)\s*$/u.test(clause.trim()) && /能否|可以|是否/u.test(clause)) return false
    return local.test(clause) || prohibited.test(clause) || english.test(clause)
  })
}

/** Exact supported choices only; never infer consent from a quote or a one-off request. */
export function officePreference(text: string): { format:'ppt'|'word'|'excel'|'html'; reuseLayout:boolean; scope:'personal'|'project' } | undefined {
  const direct=currentInstruction(text)
  if (/[?？]/u.test(direct)) return
  const project = /^(?:请\s*)?(?:帮我\s*)?(?:记住[,， ]*)?(?:此|本|当前|这个)项目\s*/u
  const scope=project.test(direct) ? 'project' as const : 'personal' as const
  const simple=(scope==='project' ? direct.replace(project,'以后 ') : direct)
    .replace(/[，,。！!]\s*$/u,'').replace(/[,，]/gu,' ').trim()
  const command=/^(?:请\s*)?(?:帮我\s*)?(?:记住\s*)?(?:以后|今后|往后)\s*(?:做|制作|使用)?\s*(PPT|演示文稿|Word(?:\s*文档)?|DOCX|Excel(?:\s*(?:工作簿|表格))?|XLSX|HTML(?:\s*网页)?|网页)\s*(?:时)?\s*(?:默认)?\s*(保留(?:模板)?母版|沿用(?:模板)?原版|只参考(?:配色(?:和|与)?字体)|不保留(?:模板)?母版)$/iu.exec(simple)
  if (!command) return
  const [,label,choice]=command
  const format=/PPT|演示文稿/iu.test(label) ? 'ppt' : /WORD|DOCX/iu.test(label) ? 'word' :
    /EXCEL|XLSX/iu.test(label) ? 'excel' : 'html'
  if (format!=='ppt' && /母版/u.test(choice)) return
  return {format,reuseLayout:/^(?:保留|沿用)/u.test(choice),scope}
}

export function personalPptPreference(text: string): boolean | undefined {
  const preference=officePreference(text)
  if (preference?.format==='ppt' && preference.scope==='personal') return preference.reuseLayout
}
export function projectPptPreference(text: string): boolean | undefined {
  const preference=officePreference(text)
  if (preference?.format==='ppt' && preference.scope==='project') return preference.reuseLayout
}
