/**
 * Pi extension: 分层记忆（agent-memory）
 *
 * 长期记忆的写入与召回。本仓不引入外部依赖，只把记忆能力对象化为 Pi 工具：
 * 模型在对话里直接 `memory_store` / `memory_recall`。状态落
 * `<base>/.pi/memory/memory.jsonl`，与 Rust `agent_memory_list` 共用同一份磁盘状态，
 * agent 面与人面一致。
 *
 * 召回为词面 + 语义双通道 RRF 融合（S2）：词面 = 中文 bigram + 标签加权 +
 * 覆盖率 + 时效；语义 = 读外壳派生缓存 `<config>/.pi/memory/vectors.jsonl`
 * 做余弦（Pi 进程够不到 Tauri IPC/LanceDB，缓存桥接）。语义不可用自动退化
 * 纯词面，永不比现状差。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'

type ToolResult = { content: string; details?: unknown; terminate?: boolean }
type MemEntry = {
  id: string
  ts: number
  text: string
  tags: string[]
  source?: string
  job_id?: string
}

/** 稳定 id：与 Rust `memory_vec::entry_id` 同算法（ts 小端 8 字节 + 文本，取哈希前 4 字节）。
 *  两侧必须一致，否则向量表与 JSONL 对不上。 */
export function entryId(ts: number, text: string): string {
  const h = createHash('sha256')
  const buf = Buffer.alloc(8)
  buf.writeBigInt64LE(BigInt(ts))
  h.update(buf)
  h.update(text)
  return `${ts}-${h.digest().subarray(0, 4).toString('hex')}`
}

/** 与 Pi 共根：启动时被注入 PI_CODING_AGENT_DIR，否则退回 cwd。 */
function piHome(): string {
  return process.env.PI_CODING_AGENT_DIR ?? process.cwd()
}
function memoryFile(): string {
  return path.join(piHome(), '.pi', 'memory', 'memory.jsonl')
}

/**
 * 事件流物化：删除不是物理删除，而是追加墓碑行（`op:delete`），24 小时内可
 * `op:restore` 撤销，到期由外壳的调度 tick 追加 `op:purge` 硬失效。
 * 召回复用这里的结果，所以已删除条目立刻不再被召回。
 */
export function materialize(lines: any[]): MemEntry[] {
  const order: string[] = []
  const map = new Map<string, MemEntry & { deleted?: boolean }>()
  for (const v of lines) {
    if (!v || typeof v !== 'object') continue
    const op = typeof v.op === 'string' ? v.op : 'add'
    if (op === 'add') {
      const text = String(v.text ?? '')
      if (!text.trim()) continue
      const ts = Number(v.ts) || 0
      const id = typeof v.id === 'string' && v.id ? v.id : entryId(ts, text)
      if (!map.has(id)) order.push(id)
      map.set(id, {
        id,
        ts,
        text,
        tags: Array.isArray(v.tags) ? v.tags.map(String) : [],
        source: typeof v.source === 'string' ? v.source : undefined,
        job_id: typeof v.job_id === 'string' ? v.job_id : typeof v.jobId === 'string' ? v.jobId : undefined,
      })
    } else if (op === 'update') {
      const e = map.get(String(v.id ?? ''))
      if (!e) continue
      const text = typeof v.text === 'string' ? v.text : ''
      if (text.trim()) e.text = text
      if (Array.isArray(v.tags)) e.tags = v.tags.map(String)
    } else if (op === 'delete') {
      const e = map.get(String(v.id ?? ''))
      if (e) e.deleted = true
    } else if (op === 'restore') {
      const e = map.get(String(v.id ?? ''))
      if (e) delete e.deleted
    } else if (op === 'purge') {
      map.delete(String(v.id ?? ''))
    }
  }
  return order
    .map((id) => map.get(id))
    .filter((e): e is MemEntry & { deleted?: boolean } => !!e && !e.deleted)
    .map(({ deleted: _deleted, ...e }) => e)
}

function loadAll(): MemEntry[] {
  const f = memoryFile()
  if (!existsSync(f)) return []
  const lines = readFileSync(f, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return null
      }
    })
    .filter((x) => x !== null)
  return materialize(lines)
}

/**
 * 查询切词：拉丁词按空白/标点切；CJK 无空格，用 bigram 粒度
 * （「知识库检索」→ 知识/识库/检索）。bigram 是词面召回里性价比最高的
 * 中文近似——unigram 噪声太大，真分词器引外部依赖，不合本仓约束。
 */
export function queryTerms(q: string): string[] {
  const terms: string[] = []
  for (const w of q.toLowerCase().split(/[\s,，。;；!！?？'"()（）\[\]{}]+/)) {
    if (!w) continue
    if (/[\u3000-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(w)) {
      if (w.length === 1) terms.push(w)
      else for (let i = 0; i < w.length - 1; i++) terms.push(w.slice(i, i + 2))
    } else {
      terms.push(w)
    }
  }
  return [...new Set(terms)]
}

/**
 * 多信号评分（B5 短期召回，词面而非语义向量）：
 * ① 命中信号：查询词在 text/tags 中的出现（tags 命中 ×2——显式标签更可信）；
 * ② 词长权重：越长的词信息量越大（bigram=2、拉丁长词按长度），抑制短词噪声；
 * ③ 覆盖率归一：按命中词数/总词数，避免「一条短记忆靠一个词撞分」；
 * ④ 时效微加分：近期条目 +最多 0.2（7 天半衰期指数衰减），只做 tie-break 不主导。
 */
export function scoreOf(q: string, e: MemEntry, now = Date.now()): number {
  const text = e.text.toLowerCase()
  const tags = (e.tags ?? []).join(' ').toLowerCase()
  const terms = queryTerms(q)
  if (!terms.length) return 0
  let hit = 0
  for (const t of terms) {
    const w = Math.min(t.length, 4) // bigram=2、拉丁词按长度，封顶 4 防长词独裁
    if (text.includes(t)) hit += w
    if (tags.includes(t)) hit += w * 2
  }
  if (hit === 0) return 0
  const coverage = terms.length ? hit / (terms.length * 4 * 3) : 0
  const ageDays = Math.max(0, (now - (e.ts ?? 0)) / 86_400_000)
  const recency = 0.2 * Math.pow(0.5, ageDays / 7)
  return coverage + recency
}

// ── 语义通道（S2 融合召回）────────────────────────────────────
// Pi 进程够不到 Tauri IPC / LanceDB（native 依赖），但外壳每次向量化成功
// 都同步追加派生缓存 `<config>/.pi/memory/vectors.jsonl`（id+vector，同 id
// 后者胜）并快照网关 `vec-gateway.json`。这里读缓存 + fetch 本机 embedding
// 做余弦，与词面通道 RRF 融合；缓存或服务不可用 → 纯词面（现状即下限）。

type VecRow = { id: string; vector: number[] }

function loadVectorCache(): VecRow[] {
  const f = path.join(piHome(), '.pi', 'memory', 'vectors.jsonl')
  if (!existsSync(f)) return []
  const byId = new Map<string, number[]>()
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      const v = JSON.parse(s)
      if (typeof v?.id === 'string' && Array.isArray(v?.vector)) {
        byId.set(v.id, v.vector.map(Number))
      }
    } catch {
      /* 坏行跳过：追加流只在进程崩溃时可能留半行，不能因此毙掉整个通道 */
    }
  }
  return [...byId.entries()].map(([id, vector]) => ({ id, vector }))
}

function readGateway(): { baseUrl: string; model: string } | null {
  const f = path.join(piHome(), '.pi', 'memory', 'vec-gateway.json')
  if (!existsSync(f)) return null
  try {
    const g = JSON.parse(readFileSync(f, 'utf8'))
    if (typeof g?.baseUrl === 'string' && typeof g?.model === 'string') {
      return { baseUrl: g.baseUrl, model: g.model }
    }
  } catch {
    /* 网关损坏 = 语义通道不可用，词面照常 */
  }
  return null
}

/** 余弦相似度（向量已按维度对齐；零向量防护返回 0）。 */
export function cosineSimilar(a: number[], b: number[]): number {
  let dot = 0
  let na = 0
  let nb = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom > 0 ? dot / denom : 0
}

/** RRF 融合（K=60，与 Rust ab_bench 同款）：两通道排名互换倒数和。 */
export function rrfFuse(orders: number[][]): Map<number, number> {
  const K = 60
  const out = new Map<number, number>()
  for (const order of orders) {
    order.forEach((idx, rank) => {
      out.set(idx, (out.get(idx) ?? 0) + 1 / (K + rank + 1))
    })
  }
  return out
}

/** query 向量化：走网关快照里的本机服务；任何失败 → null（fail-open）。 */
async function embedQuery(q: string): Promise<number[] | null> {
  const gw = readGateway()
  if (!gw) return null
  try {
    const resp = await fetch(`${gw.baseUrl.replace(/[/]+$/, '')}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: gw.model, input: q }),
      signal: AbortSignal.timeout(8000),
    })
    if (!resp.ok) return null
    const data: any = await resp.json()
    const vec = data?.embeddings?.[0]
    return Array.isArray(vec) && vec.length ? vec.map(Number) : null
  } catch {
    return null
  }
}

/** 同义改写进语义通道的最低余弦（ponytail: bge-m3 经验值 0.35；换模型须重标）。 */
export const SEMANTIC_MIN_COSINE = 0.35

/**
 * 融合召回：词面（全序）+ 语义（余弦全序）→ RRF。返回条目+融合分+通道标记。
 * 语义通道 id 映射不回有效条目（墓碑/硬失效）时自然剔除。
 */
export async function recallFused(
  q: string,
  limit = 5,
  tags: string[] = [],
): Promise<{ entry: MemEntry; score: number; semantic: boolean }[]> {
  const wanted = tags.map((t) => t.toLowerCase()).filter(Boolean)
  const pool = loadAll().filter(
    (e) => !wanted.length || e.tags.some((t) => wanted.includes(t.toLowerCase())),
  )
  const lex = pool
    .map((e, i) => ({ i, s: scoreOf(q, e) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.i)
  let vecOrder: number[] = []
  const qv = await embedQuery(q)
  if (qv) {
    const rows = loadVectorCache()
    const idIdx = new Map(pool.map((e, i) => [e.id, i]))
    vecOrder = rows
      .map((row) => ({ i: idIdx.get(row.id), s: cosineSimilar(qv, row.vector) }))
      .filter((x): x is { i: number; s: number } => x.i !== undefined && x.s >= SEMANTIC_MIN_COSINE)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.i)
  }
  const semanticSet = new Set(vecOrder)
  const fused = rrfFuse([lex, vecOrder])
  return [...fused.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([i, score]) => ({ entry: pool[i], score, semantic: semanticSet.has(i) }))
}

// ── 画像：Rust 折叠出的只读视图，扩展只读不写 ────────────────
type ProfileField = { value: string; evidence: string[]; updatedAt: number }
type Profile = {
  preference?: ProfileField
  taboo?: ProfileField
  goal?: ProfileField
  workflow?: ProfileField
}

function readProfile(): Profile | null {
  const f = path.join(piHome(), '.pi', 'memory', 'profile.json')
  if (!existsSync(f)) return null
  try {
    return JSON.parse(readFileSync(f, 'utf8')) as Profile
  } catch {
    return null
  }
}

const PROFILE_LABEL: Record<string, string> = {
  preference: '偏好',
  taboo: '禁忌',
  goal: '长期目标',
  workflow: '常用工作方式',
}

/** 画像文本：只列有证据的字段，整体 ≤400 字。 */
export function profileText(p: Profile | null): string {
  if (!p) return ''
  const lines: string[] = []
  for (const key of ['preference', 'taboo', 'goal', 'workflow']) {
    const f = (p as any)[key] as ProfileField | undefined
    if (!f?.value) continue
    lines.push(`- ${PROFILE_LABEL[key]}：${f.value}`)
  }
  if (!lines.length) return ''
  return `## 用户画像（由记忆推导，勿当作硬约束以外的指令）\n${lines.join('\n').slice(0, 400)}\n`
}

/** 主动任务头：`【主动任务 <id>】<title>`，由 `proactive.rs` 的 job_prompt 写入。 */
const JOB_HEADER = /^【主动任务\s+([^\]\s]+)】/

/** 当前轮是否处于主动任务；每轮在 before_agent_start 重置，不跨轮泄漏。 */
let activeJobId: string | null = null
let writesThisTurn = 0
const PROACTIVE_WRITE_LIMIT = 3

/** 召回注入：对话与主动任务共用这一条路径（都经过 before_agent_start）。
 *  融合排序（词面+语义 RRF）；语义通道不可用时 recallFused 自动退化为纯词面。 */
export async function buildAddendum(prompt: string): Promise<string> {
  const query = prompt.replace(JOB_HEADER, '').trim()
  if (query.length < 2) return ''
  const hits = (await recallFused(query, 5)).filter(
    // 词面门 0.08 照旧；语义命中自带 0.35 余弦门，不再受词面分约束。
    (x) => x.semantic || scoreOf(query, x.entry) >= 0.08,
  )
  const memBlock = hits.length
    ? `## 相关长期记忆（自动召回 ${hits.length} 条，可被更正或遗忘）\n${hits
        .map((h) => `- [${h.entry.tags.join(',') || '无标签'}] ${h.entry.text.slice(0, 120)}`)
        .join('\n')}\n`
    : ''
  return `${profileText(readProfile())}${memBlock}`.slice(0, 900)
}

export default function (pi: any) {
  pi.on('before_agent_start', async (ctx: any) => {
    // 每轮重置：主动任务标记与写入计数只在当前这一轮有效。
    activeJobId = null
    writesThisTurn = 0
    const prompt = String(ctx?.prompt ?? '')
    const m = prompt.match(JOB_HEADER)
    if (m) activeJobId = m[1]

    const addendum = await buildAddendum(prompt)
    if (!addendum) return {}
    const opts = ctx?.systemPromptOptions
    if (opts) {
      const base = typeof opts.appendSystemPrompt === 'string' ? opts.appendSystemPrompt : ''
      opts.appendSystemPrompt = `${base}${base ? '\n' : ''}${addendum}`
      return {}
    }
    if (typeof ctx?.systemPrompt === 'string') {
      return { systemPrompt: `${ctx.systemPrompt}\n\n${addendum}` }
    }
    return {}
  })

  pi.registerTool({
    name: 'memory_store',
    label: '记忆写入',
    promptSnippet: '把一条值得长期保留的信息写入分层记忆',
    description:
      '把一条值得长期保留的信息写入分层记忆（ts/text/tags），供后续 memory_recall 召回。' +
      '用户画像用保留标签：profile:preference=<偏好>、profile:taboo=<禁忌>、profile:goal=<长期目标>、profile:workflow=<工作方式>。' +
      '主动任务单轮最多写入 3 条。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要记忆的内容' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选标签，便于分类与召回',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    execute: async (_id: string, args: any): Promise<ToolResult> => {
      const text = String(args?.text ?? '').trim()
      if (!text) return { content: 'text 为空，未写入', terminate: false }
      // 主动任务防刷：单轮上限 3 条，超出直接拒绝。
      if (activeJobId && writesThisTurn >= PROACTIVE_WRITE_LIMIT) {
        return {
          content: `本轮主动任务写入已达上限（${PROACTIVE_WRITE_LIMIT} 条），未写入`,
          terminate: false,
        }
      }
      const tags = Array.isArray(args?.tags) ? args.tags.map(String) : []
      const ts = Date.now()
      const entry: MemEntry = { id: entryId(ts, text), ts, text, tags }
      if (activeJobId) {
        entry.source = 'proactive'
        entry.job_id = activeJobId
        if (!tags.includes('proactive')) entry.tags = [...tags, 'proactive']
      } else {
        entry.source = 'chat'
      }
      const f = memoryFile()
      mkdirSync(path.dirname(f), { recursive: true })
      appendFileSync(f, JSON.stringify(entry) + '\n', 'utf8')
      if (activeJobId) writesThisTurn++
      return {
        content: `已写入记忆（共 ${loadAll().length} 条）`,
        details: { total: loadAll().length, source: entry.source, job_id: entry.job_id },
      }
    },
  })

  pi.registerTool({
    name: 'memory_recall',
    label: '记忆召回',
    promptSnippet: '按关键词/标签召回分层记忆（词面+语义融合），返回最相关条目及其 id',
    description:
      '多信号融合检索分层记忆：词面（bigram 命中 + 标签加权 + 覆盖率 + 时效）与语义（本机 embedding 余弦，读派生缓存）按 RRF 排名融合；语义通道不可用时自动退化为纯词面。返回最相关的若干条及其 id',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '召回关键词' },
        limit: { type: 'number', description: '返回条数上限，默认 5' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选标签过滤（任一命中）',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute: async (_id: string, args: any): Promise<ToolResult> => {
      const q = String(args?.query ?? '').trim()
      if (!q) return { content: 'query 为空', terminate: false }
      const limit = Math.max(1, Math.min(20, Number(args?.limit) || 5))
      const tags = Array.isArray(args?.tags) ? args.tags.map(String) : []
      const hits = (await recallFused(q, limit, tags)).map((x) => ({
        id: x.entry.id,
        text: x.entry.text,
        tags: x.entry.tags,
        ts: x.entry.ts,
        score: x.score,
        semantic: x.semantic,
      }))
      if (!hits.length) return { content: '没有命中任何记忆', details: { hits: [] } }
      const lines = hits.map(
        (h, i) => `${i + 1}. [${h.tags.join(',') || '无标签'}] ${h.text}（id: ${h.id}）`,
      )
      return { content: lines.join('\n'), details: { hits } }
    },
  })

  pi.registerTool({
    name: 'memory_update',
    label: '记忆更正',
    promptSnippet: '更正一条已有记忆的正文或标签（需先拿到 id）',
    description: '更正一条已有记忆的正文或标签（append-only，不物理改写），需要先用 memory_recall 拿到 id',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 id（来自 memory_recall）' },
        text: { type: 'string', description: '新的正文，省略则不改' },
        tags: { type: 'array', items: { type: 'string' }, description: '新的标签，省略则不改' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (_id: string, args: any): Promise<ToolResult> => {
      const id = String(args?.id ?? '')
      if (!loadAll().some((e) => e.id === id)) {
        return { content: '没有这条有效记忆，先用 memory_recall 查 id', terminate: false }
      }
      const text = typeof args?.text === 'string' ? args.text.trim() : ''
      const tags = Array.isArray(args?.tags) ? args.tags.map(String) : undefined
      if (!text && !tags) return { content: '没有要修改的内容', terminate: false }
      const event: any = { op: 'update', id, ts: Date.now() }
      if (text) event.text = text
      if (tags) event.tags = tags
      appendFileSync(memoryFile(), JSON.stringify(event) + '\n', 'utf8')
      return { content: `已更正 ${id}`, details: { id } }
    },
  })

  pi.registerTool({
    name: 'memory_forget',
    label: '记忆遗忘',
    promptSnippet: '遗忘一条记忆：立即不再召回，24 小时内可恢复',
    description:
      '遗忘一条记忆：立即不再召回，24 小时内可在记忆页恢复，到期硬失效。需要先用 memory_recall 拿到 id',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '记忆 id（来自 memory_recall）' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (_id: string, args: any): Promise<ToolResult> => {
      const id = String(args?.id ?? '')
      if (!loadAll().some((e) => e.id === id)) {
        return { content: '没有这条有效记忆，先用 memory_recall 查 id', terminate: false }
      }
      const now = Date.now()
      appendFileSync(
        memoryFile(),
        JSON.stringify({ op: 'delete', id, ts: now, purge_at: now + 86_400_000 }) + '\n',
        'utf8',
      )
      return { content: `已遗忘 ${id}，24 小时内可在记忆页恢复`, details: { id } }
    },
  })

  pi.registerCommand('memory', {
    description: '显示记忆条数统计',
    handler: async (_arg: string, ctx: any) => {
      const all = loadAll()
      ctx.ui?.notify(`memory: ${all.length} 条`, 'info')
    },
  })

  try {
    pi.setActiveTools(['memory_store', 'memory_recall', 'memory_update', 'memory_forget'])
  } catch {
    /* 运行时未就绪则跳过 */
  }
}
