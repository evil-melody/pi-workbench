/**
 * @name 工具结果归一化
 * @description 把 JS 扩展返回的字符串 content 转成 Pi 要求的 content block
 *
 * Pi 0.87.1 的 AgentToolResult.content 必须是 (TextContent | ImageContent)[]。
 * 本机扩展长期使用 `{ content: '文本' }` 简写；工具一旦进入会话历史，
 * 压缩/摘要路径就会对字符串调用 `.some()`，报 `content.some is not a function`，
 * 整轮就此停住（2026-11-25 team_dispatch 截图实证）。
 *
 * 用 tool_result 钩子在「执行完成 → 生成 toolResult 消息」之间统一改写，
 * 一个文件覆盖全部扩展，不必逐个改 80 多处返回点，也不依赖扩展加载顺序。
 */

type ContentBlock = { type: string; text?: string; [key: string]: unknown }

export function normalizeToolResult(raw: unknown): ContentBlock[] {
  if (Array.isArray(raw)) return raw as ContentBlock[]
  if (raw == null) return []
  return [{ type: 'text', text: String(raw) }]
}

export default function (pi: any) {
  pi.on('tool_result', (event: { content?: unknown }) => {
    if (Array.isArray(event.content)) return undefined
    return { content: normalizeToolResult(event.content) }
  })
}
