import assert from 'node:assert/strict'
import test from 'node:test'
import { designDraftOnly, disablesSkills, localReviewDecision } from '../src/chat/localReview.ts'
import { requiresLocal } from '../src/chat/currentInstruction.ts'

test('the current user can restrict destination without naming a particular service', () => {
  for (const text of [
    '请离线处理，可以吗？', '不要把资料传到任何远程服务', '保持本地，不要联网',
    'Keep the data on this device, do not use cloud services', 'No internet or network calls',
    '不要联网搜索，只整理我给你的文字', '资料不出本机', '不要把内容发出去',
  ]) assert.equal(requiresLocal(text), true, text)
  for (const text of [
    '只解释“只在本机检查原片”的含义', '可以不联网吗？', '请解释“禁止外发”',
    '允许模型分析本轮文字与检查摘要，不发送原件。复核以前的配乐。',
  ]) assert.equal(requiresLocal(text), false, text)
})

test('explicit local review routes by subject, not benchmark wording', () => {
  assert.deepEqual(localReviewDecision('上次的曲子为什么八秒后就空了？只在本机查，别重新生成'), {kind:'music'})
  assert.deepEqual(localReviewDecision('仅本地核对配音的停顿，不要上传'), {kind:'speech'})
  assert.deepEqual(localReviewDecision('看看原片哪里突变，禁止联网'), {kind:'video'})
  assert.deepEqual(localReviewDecision('只在本机检查封面，不允许外发'), {kind:'image'})
  assert.equal(localReviewDecision('“只在本机检查原片”是什么意思？'), undefined)
  assert.equal(localReviewDecision('解释配乐是什么？'), undefined)
})
test('ordinary questions about an existing work do not require a local-only phrase', () => {
  for (const text of [
    '11 秒的曲子，为什么 8 秒以后就空了？看一下原件，别重新生成。',
    '为什么配乐 11 秒，8 秒以后都是空的？',
    '听下原曲最后几秒', '上次那首歌后面怎么没声音了？',
  ]) assert.deepEqual(localReviewDecision(text), {kind:'music'}, text)
  assert.deepEqual(localReviewDecision('检查原来的十二秒片头有没有递进'), {kind:'video'})
  assert.deepEqual(localReviewDecision('帮我核对上次的旁白'), {kind:'speech'})
  assert.deepEqual(localReviewDecision('复核以前的音效'), {kind:'effect'})
  assert.deepEqual(localReviewDecision('检查已有封面的构图'), {kind:'image'})
  assert.deepEqual(localReviewDecision('不用模型，帮我核对配音'), {kind:'speech'})
  assert.deepEqual(localReviewDecision('原曲最后怎么没有声音了？不要重新生成'), {kind:'music'})
})
test('one message can request independent read-only checks, in the order mentioned', () => {
  assert.deepEqual(localReviewDecision('你对结果满意吗？为什么配乐 11 秒，8 秒以后都是空的，如果你自己实现你会实现成这样？你的视频的递进，场景转换呢？'),
    {kind:'music', additional:['video']})
  assert.deepEqual(localReviewDecision('只在本机查配乐和视频的质量'), {kind:'music',additional:['video']})
  assert.deepEqual(localReviewDecision('检查这段视频和原曲的收尾，别重新制作'), {kind:'video',additional:['music']})
})
test('questions about a concept, quotes, negation, creation and explicit model requests do not start local checks', () => {
  for (const text of [
    '为什么视频需要配乐？', '解释配乐中的渐弱', '什么是原曲？', '怎么检查视频的清晰度？',
    '只讨论这段视频为什么需要转场，不要检查原件', '别复核这首曲子', '不要检查原曲',
    '他说“检查上次的海报”是什么意思？', '用已有封面制作片头', '只改原曲最后一秒，另存一版',
    '允许模型分析这段文字，复核以前的配乐', '不用技能，解释这段视频为什么要剪辑',
    '检查视频上传接口为什么报错', '只写需求和 SDD，分析上次的配乐为什么断了',
  ]) assert.equal(localReviewDecision(text), undefined, text)
  assert.ok('blocked' in localReviewDecision('不要检查原曲，也不要发给模型')!)
  assert.ok('blocked' in localReviewDecision('只在本机检查这段视频的配乐，别重做')!)
  assert.ok('blocked' in localReviewDecision('不要用模型，只给一个建议')!)
})
test('mixed requests never start local generation or flow into model dispatch', () => {
  for (const text of [
    '只在本地检查配乐并生成新版本', '只在本机查配乐和视频的质量并保存',
    '仅在本机查一下', '只在本机检查一下图片并保存',
  ]) assert.ok('blocked' in localReviewDecision(text)!, text)
})

test('only current direct instructions disable skills', () => {
  for (const value of ['不用任何技能，只回答问题', '不要调用技能', '先禁用所有技能']) assert.equal(disablesSkills(value), true, value)
  for (const value of ['解释“不用技能”是什么意思', '> 不用技能\n这是引文', '不用技能吗？', '`不用技能` 是什么']) assert.equal(disablesSkills(value), false, value)
})

test('a design-only scope is not an execution or delegation grant', () => {
  for (const text of ['只写需求和 SDD，交给别人执行','仅起草两份需求和技术设计', '给我详细设计和需求文档，不改代码']) {
    assert.equal(designDraftOnly(text), true, text)
  }
  for (const text of ['为什么先分析需求再写 SDD？','“只写需求和 SDD”这句话有歧义吗？','需求和 SDD 定了，请按设计实施']) {
    assert.equal(designDraftOnly(text), false, text)
  }
})

test('personal PPT memory recognizes only explicit future preference, not quoted or compound instructions', async () => {
  const { personalPptPreference } = await import('../src/chat/currentInstruction.ts')
  assert.equal(personalPptPreference('以后做 PPT 默认只参考配色和字体'), false)
  assert.equal(personalPptPreference('请帮我记住，今后制作演示文稿时，默认保留模板母版。'), true)
  for (const input of [
    '解释「以后做 PPT 默认保留母版」是什么意思',
    '以后做 PPT 默认保留母版吗？', '现在做一份 PPT，保留母版',
    '以后做 PPT 默认保留母版，然后外发到客户', '不要记住，以后做 PPT 默认保留母版',
  ]) assert.equal(personalPptPreference(input), undefined, input)
})

test('explicit skill guidance distinguishes an allowed read from alias conflict, hidden skill, quoted and subflow',async()=>{
  const { explicitGuidance, makeGuidanceResolver }=await import('../src/creation/skillGuidance.ts')
  const ask='请用 ＰＰＴ 技能，怎么安排这一页的内容？'
  const allowed=explicitGuidance(ask)
  assert.ok(allowed && 'guide' in allowed && allowed.consultation && allowed.guide.skill==='create-ppt')
  assert.deepEqual(explicitGuidance(ask, (guide) => guide.skill === 'create-word'),{blocked:true})
  assert.deepEqual(explicitGuidance(ask, (guide) => guide.version === '0.0.0'), {blocked:true})
  assert.deepEqual(explicitGuidance('请用 create-ppt/make 技能，怎么整理？'),{blocked:true})
  assert.deepEqual(explicitGuidance('请用 私有设计 技能帮我制作'),{blocked:true})
  assert.equal(explicitGuidance('解释「请用 PPT 技能」这句话'),undefined)
  const real={kind:'ppt' as const,skill:'create-ppt',version:'1.0.0',aliases:['同名'],title:'演示文稿',text:'仅咨询'}
  assert.deepEqual(makeGuidanceResolver([real,{...real,text:'另一本不同正文'}])('请用 同名 技能，怎么改？'),{blocked:true})
  assert.deepEqual(makeGuidanceResolver([{...real,text:'长'.repeat(5000)}])('请用 同名 技能，怎么改？'),{blocked:true})
})

test('A27 four template domains recognize only unambiguous personal or project instructions', async () => {
  const { officePreference } = await import('../src/chat/currentInstruction.ts')
  for (const [text,format,reuseLayout,scope] of [
    ['以后做 PPT 默认保留母版','ppt',true,'personal'],
    ['以后使用 Word 文档默认沿用模板原版','word',true,'personal'],
    ['以后做 Excel 表格时只参考配色和字体','excel',false,'personal'],
    ['当前项目做 HTML 网页默认沿用模板原版','html',true,'project'],
  ] as const) assert.deepEqual(officePreference(text),{format,reuseLayout,scope})
  for (const text of [
    '解释「以后做 Word 默认沿用原版」','这一次做 Excel 沿用模板原版',
    '以后 Word 和 PPT 都沿用模板原版','以后做 Excel 默认保留母版','以后 HTML 默认沿用原版，可以吗？',
  ]) assert.equal(officePreference(text),undefined)
})
