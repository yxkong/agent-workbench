import { PRESETS } from '../../shared/theme.mjs'

// Shared authoring guidance. Transport, attachment access and saving belong to the caller.
export const presentationGuide = [
  '先定一个贯穿全稿的视觉方向。工作汇报按结果、证据、偏差、行动展开，方案按问题、对比、决策展开。每页只回答一个读者问题。优先短句，省略与标题重复的副标题。',
  '按主题选一种配色，避免只用默认色。对比页突出变化，指标页用少量大数字，过程用时间线，表格只放需要逐项查证的数据。页间有疏密和明暗变化。不要用列表模拟图表。',
  '先确定读者要做的决定，再按每页的结论、证据和视觉形式组织大纲。标题用读者熟悉的词，控制在 18 字内。只看标题和图表就能跟上论证。核对口径、单位和来源，不凑页、不编造数字。讲稿放 notes。',
  '整份演示文稿用一个 JSON 对象，包含 title（总标题）、preset（配色标识）和 slides（页面数组）。preset 可选 ' +
    Object.entries(PRESETS)
      .map(([id, t]) => id + '（' + t.label + '）')
      .join('、') +
    '。',
  '每页必填 layout、title，可选 kicker（短栏目名）、subtitle、notes。仅使用对应字段。每个数字在单页只展示一次，标题写判断，正文给证据，重复的内容直接省略。不同页按内容变化版式。',
  '不写超过证据支撑的断言。观察到同时发生的现象不能推断因果，未经逐项核实不能声称全部同因。未验证的范围明确标出，避免扩写。',
  '两个方案或前后对照用 comparison，groups 是两组 {title,subtitle,bullets:[1至3个短句]}。阶段用 timeline，steps 为 2 至 6 个 {phase,title,text}。',
  '核心数字用 kpi，kpis 为 1 至 4 个 {value,label,note}，用 insight 解释意义。明细用 table，table 为含表头的等宽二维数组，每页最多 7 行数据。',
  '可比的量化关系用原生 chart，chart 为 {type:"bar"或"line"或"pie",categories:[分类名],series:[{name,values:[等长的数字]}]}。图上自动标数，分类只写名称，突出变化或差异。页级 insight 用一句话讲清图的含义，可选 source。不同口径不混算。',
  '封面用 cover，单一主张用 statement，收尾用 ending。并列措施才用 bullets，bullets 为短句或 {title,text} 数组，每页最多 6 条。',
].join('\n')
