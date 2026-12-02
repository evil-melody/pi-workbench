import { describe, expect, it } from 'vitest'
import { extractMemoryCandidates, dedupeCandidates } from '@/composables/useMemoryExtract'

/**
 * 记忆抽取守的是「宁缺毋滥」：只认显式信号词，绝不给用户塞一堆错误记忆。
 * 对齐 Hindsight 的 retain 思想但不引入 LLM：规则抽取 + profile 保留标签，
 * 标签形态必须与 Rust `memory_store::profile_key` 一致，否则画像折叠收不到。
 */
describe('对话记忆抽取', () => {
  it('偏好句产 profile:preference 保留标签', () => {
    const out = extractMemoryCandidates('我偏好电报体汇报')
    expect(out).toEqual([
      { text: '电报体汇报', tags: ['profile:preference=电报体汇报', 'dialogue-extract'] },
    ])
  })

  it('禁忌句产 profile:taboo；混合句禁的那半优先', () => {
    const out = extractMemoryCandidates('不要用大段废话。')
    expect(out[0].tags[0]).toBe('profile:taboo=大段废话')
    const mixed = extractMemoryCandidates('我喜欢简洁的汇报，不要带表情符号')
    expect(mixed.map((c) => c.tags[0])).toEqual(['profile:preference=简洁的汇报', 'profile:taboo=带表情符号'])
  })

  it('习惯句产 profile:workflow（用户点名的行为习惯通道）', () => {
    const out = extractMemoryCandidates('我习惯先看测试再读实现')
    expect(out).toEqual([
      { text: '先看测试再读实现', tags: ['profile:workflow=先看测试再读实现', 'dialogue-extract'] },
    ])
  })

  it('目标句产 profile:goal', () => {
    const out = extractMemoryCandidates('我的目标是把工作台做到能日用')
    expect(out[0].tags[0]).toBe('profile:goal=把工作台做到能日用')
  })

  it('「记住」抽成 world 事实并去掉前缀', () => {
    const out = extractMemoryCandidates('记住：所有 API 都用 v2 版本')
    expect(out).toEqual([{ text: '所有 API 都用 v2 版本', tags: ['world', 'dialogue-extract'] }])
  })

  it('一次性任务、询问、短句一律不抽', () => {
    expect(extractMemoryCandidates('这次先帮我改一下按钮')).toEqual([])
    expect(extractMemoryCandidates('为什么构建失败？')).toEqual([])
    expect(extractMemoryCandidates('记住')).toEqual([])
  })

  it('与已有记忆重复的文本不再写入', () => {
    const candidates = extractMemoryCandidates('我偏好电报体汇报。')
    expect(dedupeCandidates(candidates, ['电报体汇报'])).toEqual([])
  })

  it('同批候选之间也去重', () => {
    const candidates = [
      { text: '同样的话', tags: ['world'] },
      { text: '同样的话', tags: ['preference'] },
    ]
    expect(dedupeCandidates(candidates, []).length).toBe(1)
  })
})
