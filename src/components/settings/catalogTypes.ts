/**
 * Provider 目录式配置的共享类型。
 * 单独成文件是因为 `<script setup>` 不允许命名导出：面板与 SettingsView 都要引用
 * 同一组类型，写在任一 .vue 里另一边就拿不到。字段名与 Rust 侧
 * `src-tauri/src/models.rs` 的 serde 蛇形命名一一对应，改一边必须改另一边。
 */

/** 目录里的一个模型（Rust `CatalogModel`）。 */
export interface CatalogModel {
  id: string
  name: string
  api: string
  base_url: string
  /** `:free` 后缀 —— 与内核同口径，零价无后缀的路由条目不算 free。 */
  free: boolean
  /** 目录给的 baseUrl 为空（实测只有 azure）：内核遇空串整 provider 抛错，界面禁用并说明。 */
  needs_base_url: boolean
  /**
   * 目录原始条目（contextWindow / reasoning / cost / compat…），写 models.json 时整份带上。
   * 声明成 unknown 而不是 Record：前端只读它的 name 做显示名，其余字段是「原样搬运」的
   * 负载，给它一个具体类型只会诱导在这里做字段解释 —— 那会与内核的 schema 分叉。
   */
  meta: unknown
}

/** 目录里的一个 provider（Rust `CatalogProviderEntry`）。 */
export interface CatalogProviderEntry {
  id: string
  name: string
  models: CatalogModel[]
}

/** 持久化的勾选结果（Rust `CatalogSelection`）。 */
export interface CatalogSelection {
  id: string
  api: string
  base_url: string
  meta: unknown
}

/** 持久化的 provider 配置（Rust `CatalogProvider`）。 */
export interface CatalogProvider {
  id: string
  name: string
  api_key: string
  enabled: boolean
  models: CatalogSelection[]
}

/**
 * 目录形态默认模型的 id 拼法。
 * 必须与 Rust `src-tauri/src/models.rs` 的 `catalog_model_id` 完全一致：
 * 这个字符串会进 `default_model_id`，后端靠它判定该用手工卡还是目录条目。
 * 两边各写一遍字面量迟早分叉（分叉的表现是「选了目录模型但内核用旧模型」），
 * 所以前端只有这一个出口。
 */
export const CATALOG_ID_PREFIX = 'catalog:'
export const CATALOG_ID_SEP = '::'

export function catalogModelId(providerId: string, modelId: string): string {
  return `${CATALOG_ID_PREFIX}${providerId}${CATALOG_ID_SEP}${modelId}`
}

/**
 * 从目录条目的 meta 里取显示名。
 * meta 声明成 unknown（见 CatalogModel），这里集中做一次性收窄：调用方不该各自
 * 写 `(m.meta as any).name` —— 那等于绕过类型检查去信任一个网络目录的字段，
 * 目录哪天改了结构就变成运行时 undefined 拼进界面。取不到名字返回 ''，由调用方
 * 回落到模型 id（id 一定存在且唯一，比猜字段可靠）。
 */
export function catalogMetaName(meta: unknown): string {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return ''
  const name = (meta as { name?: unknown }).name
  return typeof name === 'string' ? name : ''
}

/** 解析目录形态 id；不是这个形态（手工卡 UUID 等）返回 null。 */
export function parseCatalogModelId(value: string): { providerId: string; modelId: string } | null {
  if (!value.startsWith(CATALOG_ID_PREFIX)) return null
  const rest = value.slice(CATALOG_ID_PREFIX.length)
  const at = rest.indexOf(CATALOG_ID_SEP)
  if (at <= 0 || at + CATALOG_ID_SEP.length >= rest.length) return null
  return { providerId: rest.slice(0, at), modelId: rest.slice(at + CATALOG_ID_SEP.length) }
}
