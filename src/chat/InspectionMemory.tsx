import { useEffect, useRef, useState } from 'react'
import { mediaSkills, readMediaOriginal, recheck, type MediaKind, type Review } from '../creation/media'
import type { Turn } from './state'
type Example = { id:string; label:string; digest:string }
type Lead = { key:string; rule:string; reasonCode:string; sources: Example[] }

/** Follow an explicit, same-chat reference; check original bytes each time. */
export function InspectionMemory({ origin, kind, related }: { origin?: Turn; kind: MediaKind; related: Turn[] }) {
  const [result, setResult] = useState<{ id: string; source: string; review: Review }>()
  const [issue, setIssue] = useState('')
  const [query, setQuery] = useState('')
  const [cases, setCases] = useState<Lead[]>()
  const [baseline, setBaseline] = useState<{ key:string; reasons:{label:string; outcome:string}[]; reviewed:boolean }>()
  const retest = useRef<AbortController | undefined>(undefined)
  async function replayBaseline(lead: Lead) {
    if (!origin || retest.current) return
    const control = new AbortController()
    retest.current = control
    setBaseline(undefined)
    setWorking(true)
    const reasons: {label:string;outcome:string}[] = []
    try {
      for (const example of lead.sources) {
        const row=related.find((turn)=>turn.id===example.id && turn.scope===origin.scope && turn.mediaDigest===example.digest)
        if (!row?.mediaId || control.signal.aborted) continue
        try {
          const source=await readMediaOriginal(kind,row.mediaId,example.digest)
          const isolated=await recheck(source,control.signal,{request:'baseline-'+crypto.randomUUID(),temporary:true})
          const latest=isolated.reviews?.at(-1)
          const same=latest?.version===mediaSkills[kind].version && latest.checks.some(
            (check)=>check.reasonCode===lead.reasonCode && check.name===lead.rule && check.status==='failed',
          )
          reasons.push({label:example.label,outcome:same?'复现同一失败':'本次未复现该失败'})
        } catch {
          if (!control.signal.aborted) reasons.push({label:example.label,outcome:'原件无法重新核对'})
        }
      }
      if (!control.signal.aborted) setBaseline({key:lead.key,reasons,reviewed:false})
    } finally {
      retest.current=undefined
      if (!control.signal.aborted) setWorking(false)
    }
  }
  const [working, setWorking] = useState(false)
  async function compareFailures() {
    if (!origin || working) return
    setWorking(true)
    const rules = new Map<string, { label:string; reasonCode:string; sources:Map<string, Example> }>()
    try {
      for (const row of related.slice(-8).reverse()) {
        if (!row.localMediaReview || row.scope !== origin.scope || !row.mediaDigest || !row.mediaId) continue
        try {
          const original = await readMediaOriginal(kind, row.mediaId, row.mediaDigest)
          const review = original.reviews?.find((report) => report.request === row.id && report.version === mediaSkills[kind].version)
          if (!review || original.skill !== mediaSkills[kind].id) continue
          for (const check of review.checks.filter((item) => item.status === 'failed' && item.reasonCode)) {
            const key = [review.version,original.input.action,check.name,check.reasonCode].join(':')
            const group = rules.get(key) ?? { label: check.name, reasonCode:check.reasonCode!, sources:new Map() }
            group.sources.set(row.mediaDigest, { id:row.id, label:original.fileName ?? mediaSkills[kind].title, digest:row.mediaDigest })
            rules.set(key, group)
          }
        } catch {
          // A source removed or changed in the meantime ceases to be evidence.
        }
      }
      setBaseline(undefined)
      setCases([...rules.entries()].flatMap(([key,{label,reasonCode,sources}])=>sources.size >= 2 ? [{key,rule:label,reasonCode,sources:[...sources.values()]}] : []))
    } finally {
      setWorking(false)
    }
  }
  useEffect(() => {
    let epoch = 0
    const read = async () => {
      const check = ++epoch
      setResult(undefined)
      setIssue('')
      if (!origin?.id || !origin.mediaId || !origin.mediaDigest || !origin.localMediaReview)
        return setIssue('找不到本会话内已核验的原件，无法沿用旧结论。')
      try {
        const original = await readMediaOriginal(kind, origin.mediaId, origin.mediaDigest)
        const review = original.reviews?.find((item) => item.request === origin.id && item.version === mediaSkills[kind].version)
        if (!review || original.skill !== mediaSkills[kind].id) throw Error()
        if (check !== epoch) return
        setResult({ id: origin.id, source: original.fileName ?? mediaSkills[kind].title, review })
      } catch {
        if (check === epoch) setIssue('原件已不可读、记录已撤回或复核依据已变更。请从原记录重新核对，不沿用结论。')
      }
    }
    void read()
    window.addEventListener('focus', read)
    return () => {
      epoch++
      window.removeEventListener('focus', read)
      retest.current?.abort()
    }
  }, [origin, kind])
  if (issue) return <p role="status">{issue}</p>
  if (!result) return <p role="status">正在回读本机原件及对应复核记录…</p>
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const checks = result.review.checks.filter((row) =>
    terms.every((term) => (row.name + ' ' + row.evidence).toLowerCase().includes(term)))
  return <div className="local-review-report">
    <p>依据同一版原件「{result.source}」的本机复核记录。没有重新制作或发送给模型。</p>
    <label>搜索本次复核依据<input value={query} maxLength={60} onChange={(event)=>setQuery(event.currentTarget.value)} /></label>
    {checks.length ? <ul>{checks.map((row) => <li key={row.name}>{row.name}：{row.evidence}</li>)}</ul> :
      <p role="status">当前原件记录没有匹配的检查项。</p>}
    <button className="sub" disabled={working} onClick={() => void compareFailures()}>查看同会话的重复检查失败</button>
    {cases && (cases.length ?
      <details open>
        <summary>待复核的改进线索（未启用）</summary>
        <ul>{cases.map((lead)=><li key={lead.key}>
          {lead.rule}：{lead.sources.length} 份独立原件，{lead.sources.map((item)=>item.label).join('、')}
          <button className="sub" disabled={working} onClick={()=> void replayBaseline(lead)}>隔离重测当前基线</button>
          {baseline?.key===lead.key && <div>
            <p role="status">重测已结束，未修改原件或既有记录。</p>
            <ul>{baseline.reasons.map((item,index)=><li key={index}>{item.label}：{item.outcome}</li>)}</ul>
            <button className="sub" disabled={baseline.reviewed} onClick={()=>setBaseline({...baseline,reviewed:true})}>确认已复核基线</button>
            {baseline.reviewed && <p role="status">已确认查看本轮依据，不等于批准候选。</p>}
          </div>}
        </li>)}</ul>
        <p>当前安装只包含一个可识别版本（{mediaSkills[kind].version}）。没有经过审核并随包发布的候选版本可启用，也没有已启用的候选需要回退。</p>
      </details> : <p role="status">没有找到两份独立且仍可核对的同类失败原件。</p>)}
    <button className="sub" onClick={() => {
      const target = [...document.querySelectorAll<HTMLElement>('[data-turn]')].find((node) => node.dataset.turn === result.id)
      if (!target) return
      target.scrollIntoView({ block: 'center' })
      target.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
    }}>回到原复核记录</button>
  </div>
}
