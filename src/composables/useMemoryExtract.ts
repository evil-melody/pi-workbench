/**
 * 从用户对话里筛选值得长期记住的事实（Hindsight retain 的轻量本地版）。
 * 设计取舍：Hindsight（vectorize-io/hindsight, MIT, arXiv 2512.12818）用 LLM
 * 做 retain 抽取 + observation 合并；本仓不引入 Python/Postgres/新 LLM 通道，
 * 改为「明确信号词规则抽取」，落到既有 memory.jsonl。
 * 产出必须带 Rust 侧 `memory_store::profile_key` 认得的保留标签
 * （profile:preference/taboo/goal/workflow=<值>），否则抽出来也进不了画像折叠。
 * 宁缺毋滥：只认显式信号词，不做泛化总结。抽不到就不写——空记忆比错记忆好。
 */

export interface MemoryCandidate {
  text: string
  tags: string[]
}

type ProfileKey = 'preference' | 'taboo' | 'goal' | 'workflow'

/** 信号 → 归属。顺序即优先级，命中即停；key 为 null = world 客观事实（不入画像折叠）。 */
const SIGNALS: { re: RegExp; strip: RegExp; key: ProfileKey | null }[] = [
  // 禁忌先判：一句里既有「喜欢」又有「不要」时，禁的那半才是长期约束。
  {
    re: /(不要用|别再|不要|别用|不许|禁止|我讨厌|我不喜欢|我反感)/, // i18n-ignore: 中文触发词正则，非 UI 文案
    strip: /^(不要用|别再|不要|别用|不许|禁止|我讨厌|我不喜欢|我反感)[：:，,\s]*/, // i18n-ignore: 同上
    key: 'taboo',
  },
  {
    re: /(我的目标是|目标是|我想要.{0,8}长期)/, // i18n-ignore: 同上
    strip: /^(我的目标是|目标是)[：:，,\s]*/, // i18n-ignore: 同上
    key: 'goal',
  },
  // 行为习惯显式句 → workflow，直接喂画像（用户点名要捕获的习惯通道）。
  {
    re: /(我习惯|我通常|我一贯|每次都|我的流程是|我的原则是)/, // i18n-ignore: 同上
    strip: /^(我习惯|我通常|我一贯|每次都|我的流程是|我的原则是)[：:，,\s]*/, // i18n-ignore: 同上
    key: 'workflow',
  },
  {
    re: /(我偏好|我喜欢|我要求|必须)/, // i18n-ignore: 同上
    strip: /^(我偏好|我喜欢|我要求|必须)[：:，,\s]*/, // i18n-ignore: 同上
    key: 'preference',
  },
  {
    re: /(记住|请记|别忘了|以后都|下次.{0,4}记得)/, // i18n-ignore: 同上
    strip: /^(请|帮我)?(记住|请记|别忘了|以后都)[：:\s]*/, // i18n-ignore: 同上
    key: null,
  },
]

/** 明显是一次性任务、不该进长期记忆的噪音。 */
const TRANSIENT = /(这次|现在|刚才|今天|临时|先这样|帮我|能不能|怎么|为什么)/ // i18n-ignore: 中文噪音词正则

/** 从一段用户消息里抽候选记忆；纯函数，便于单测。 */
export function extractMemoryCandidates(userText: string): MemoryCandidate[] {
  const clean = userText
    .replace(/\[(?:项目上下文|附件|图片|文件)[^\]]*\]/g, '') // i18n-ignore: 剥内核注入的中文前缀
    .replace(/【主动任务[^\】]*】/, '') // i18n-ignore: 同上
    .trim()
  if (clean.length < 6 || clean.length > 400) return []

  const out: MemoryCandidate[] = []
  // 逗号也切：一句里混着偏好和禁忌（「我喜欢简洁，不要长段落」）时各归各的类型。 // i18n-ignore: 括号示例非 UI 文案
  for (const part of clean.split(/[。！？\n；;，,]+/)) {
    const line = part.trim()
    if (line.length < 6 || line.length > 200 || TRANSIENT.test(line)) continue
    const hit = SIGNALS.find((s) => s.re.test(line)) // i18n-ignore: 中文触发词正则
    if (!hit) continue
    const text = line.replace(hit.strip, '').trim()
    if (text.length < 4) continue
    const tags = hit.key
      ? [`profile:${hit.key}=${text}`, 'dialogue-extract']
      : ['world', 'dialogue-extract']
    out.push({ text, tags })
  }
  return out.slice(0, 3)
}

/** 与已有效记忆去重：文本相同（忽略首尾空白）即跳过。 */
export function dedupeCandidates(
  candidates: MemoryCandidate[],
  existingTexts: string[],
): MemoryCandidate[] {
  const seen = new Set(existingTexts.map((t) => t.trim()))
  return candidates.filter((c) => {
    const key = c.text.trim()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
