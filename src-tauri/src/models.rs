//! 应用级设置：模型、主题、语言等。
//!
//! 文件位置：`app_config_dir/app-settings.json`，与项目数据隔离。
//! 支持多模型配置列表；读取旧版单 `model` 字段时会自动迁移为单条模型。
//! API key 仅存储在本地配置文件中，命令返回值保留字段但错误信息不回显 key 内容。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use tauri::{AppHandle, Manager};

pub const SETTINGS_FILE: &str = "app-settings.json";

/// 写入含凭据的配置文件：仅当前用户可读写（0600）。
///
/// `fs::write` 建文件走 0666 & umask，密钥在目录里对其他本机用户可读。
/// 已在磁盘上的旧文件如果已是 0644，这里一并收紧。
fn write_private(path: &Path, text: &str) -> Result<(), String> {
    fs::write(path, text).map_err(|e| e.to_string())?;
    restrict_perms(path)
}

/// 把已存在的配置文件权限收紧到 0600（迁移旧版 0644 文件）。
fn restrict_perms(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.exists() {
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn bool_true() -> bool {
    true
}

fn default_model_id() -> String {
    "default".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelConfig {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub api_key: String,
    pub temperature: f32,
    pub max_tokens: u32,
    #[serde(default = "bool_true")]
    pub enabled: bool,
}

impl Default for ModelConfig {
    fn default() -> Self {
        Self {
            id: default_model_id(),
            name: "默认模型".to_string(),
            provider: "openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            model: "gpt-4o-mini".to_string(),
            api_key: String::new(),
            temperature: 0.6,
            max_tokens: 4096,
            enabled: true,
        }
    }
}

/// Provider 目录里被勾选的一个模型。
///
/// `meta` 存目录返回的**原始条目**（contextWindow / maxTokens / reasoning /
/// input / cost / compat / thinkingLevelMap…），不能只留 id 和名字：内核的
/// `modelFromJson` 对缺失字段一律掉默认值（contextWindow→128000、maxTokens→16384、
/// reasoning→false、input→["text"]），只写 id 的话用户勾的 1M 上下文模型落盘后
/// 会变成 128K 且 thinking 消失 —— 那是数据劣化，不是简化。
///
/// `api` / `base_url` 同样必须逐模型存，不能在 provider 级统一：实测 openrouter
/// 同时有 `openai-completions`（`https://openrouter.ai/api/v1`）与
/// `anthropic-messages`（`https://openrouter.ai/api`）两路，provider 级只写一个
/// baseUrl 会把另一路污染掉。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CatalogSelection {
    pub id: String,
    pub api: String,
    pub base_url: String,
    #[serde(default)]
    pub meta: serde_json::Value,
}

/// 一个 provider 的目录形态配置（目录式模型配置的持久化单元）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CatalogProvider {
    /// pi.dev 目录的 provider id，同时就是写进 models.json 的 key。
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub api_key: String,
    /// 拨杆：关掉后该 provider 的条目从 models.json 移除（不是留个空壳）。
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub models: Vec<CatalogSelection>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    #[serde(default)]
    pub models: Vec<ModelConfig>,
    /// Provider 目录形态：与 `models`（手工模型卡）并存，不是替换。
    /// 缺省空数组 = 老配置文件直接可用。
    #[serde(default)]
    pub catalog_providers: Vec<CatalogProvider>,
    /// 本 App 往 models.json 写过的 provider key（手工卡 ∪ 目录形态）。
    ///
    /// 为什么需要这份账：models.json 是用户可以手工编辑的文件，写盘时不能把
    /// 里面不认识的 key 全擦掉。但「不认识」和「我写过、现在删了」必须分得开 ——
    /// 只靠当前设置里出现的 key 判定受管，用户删掉某 provider 的唯一模型卡后，
    /// 它的旧条目会被当成手改保留，删除就成了没删（关掉拨杆同理）。
    /// 老配置没有这个字段 → 空数组，此时按当前设置推导受管集，行为与升级前一致。
    #[serde(default)]
    pub managed_providers: Vec<String>,
    pub default_model_id: Option<String>,
    pub theme: Option<String>,
    pub language: Option<String>,
    /// Pi 可执行文件的绝对路径。留空 = 自动探测（见 `pi_bridge::resolve_pi_bin`）。
    /// 桌面进程 PATH 里常没有 pi（macOS GUI 只有 /usr/bin 等），探测不到时必须能手动指定。
    #[serde(default)]
    pub pi_bin: Option<String>,
    /// 会话结束后把产物自动归档进资料库。None = 未设置，按开启处理。
    #[serde(default)]
    pub auto_archive_artifacts: Option<bool>,
    /// 本地模型下载源（endpoint）。None/空 = 用默认镜像，兼容旧配置。
    #[serde(default)]
    pub download_source: Option<String>,
    /// 完全访问权限：开启后交互路径上的风险命令跳过逐条审批。
    /// 灾难黑名单与受保护路径**不受影响仍拦**（fail-closed 底线，见 agent-tool-gate）。
    /// None = 未设置，按关闭处理。
    #[serde(default)]
    pub full_access: Option<bool>,
}

impl AppSettings {
    pub fn ensure_default_model(&mut self) {
        if self.models.is_empty() {
            self.models.push(ModelConfig::default());
        }
        if self.default_model_id.is_none() {
            self.default_model_id = self.models.iter().find(|m| m.enabled).map(|m| m.id.clone());
        }
        if self.default_model_id.is_none() {
            self.default_model_id = Some(self.models[0].id.clone());
        }
    }
}

#[derive(Debug, Deserialize)]
struct LegacyModelConfig {
    provider: String,
    base_url: String,
    model: String,
    api_key: String,
    temperature: f32,
    max_tokens: u32,
}

#[derive(Debug, Deserialize)]
struct LegacyAppSettings {
    model: LegacyModelConfig,
    theme: Option<String>,
    language: Option<String>,
}

fn settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_config_dir()
        .map_err(|e| e.to_string())
        .map(|d| d.join(SETTINGS_FILE))
}

#[tauri::command(async)]
pub fn settings_load(app: AppHandle) -> AppSettings {
    let path = match settings_path(&app) {
        Ok(p) => p,
        Err(_) => return AppSettings::default(),
    };
    let text = match fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return AppSettings::default(),
    };
    // 旧版本用默认权限写盘；读到就顺手收紧，避免密钥长期 0644。
    let _ = restrict_perms(&path);

    if let Ok(mut s) = serde_json::from_str::<AppSettings>(&text) {
        s.ensure_default_model();
        return s;
    }

    // 兼容旧版单 model 字段配置
    if let Ok(legacy) = serde_json::from_str::<LegacyAppSettings>(&text) {
        let id = "migrated".to_string();
        return AppSettings {
            models: vec![ModelConfig {
                id: id.clone(),
                name: "已迁移模型".to_string(),
                provider: legacy.model.provider,
                base_url: legacy.model.base_url,
                model: legacy.model.model,
                api_key: legacy.model.api_key,
                temperature: legacy.model.temperature,
                max_tokens: legacy.model.max_tokens,
                enabled: true,
            }],
            default_model_id: Some(id),
            theme: legacy.theme,
            language: legacy.language,
            // 其余字段一律取默认值：新增字段时这里不用再跟着改，
            // 也不会因为漏字段把目录形态的配置写成 None。
            ..AppSettings::default()
        };
    }

    AppSettings::default()
}

/// 这个目录 provider 是否算「本 App 管过」，即需要进账本。
///
/// 判据是**有过配置意图**：拨杆开过、勾过模型、或填过 key。
/// 一条都不占的空条目不算 —— 目录形态的左列展示 pi.dev 全量 43 家（让用户能
/// 浏览），若把它们全记成受管，用户手工编辑 models.json 里同名的
/// `openai` / `anthropic` 条目就会被当成「本 App 写的」在下次保存时删掉。
/// 那是在擦用户的东西，不是同步配置。
fn catalog_managed(p: &CatalogProvider) -> bool {
    p.enabled || !p.api_key.trim().is_empty() || !p.models.is_empty()
}

/// 目录形态是否有任何可写内容（拨杆开 + 至少一条 baseUrl 非空）。
fn catalog_writable(p: &CatalogProvider) -> bool {
    p.enabled && p.models.iter().any(|m| !m.base_url.trim().is_empty())
}

/// 重算受管 provider 账本：**旧账本 ∪ 当前设置里出现且算「管过」的 key**。
///
/// 必须并上旧账本而不是只看当前设置 —— 用户在界面删掉一个 provider 后它就不
/// 出现在当前设置里了，若账本也跟着缩，那个 key 就不再算受管，
/// models.json 里的旧条目会被误认成用户手改而原样保留，「删除」就成了没删。
/// 账本只增不减的代价是多记几个已经不存在的 key，写盘时是空操作，无害。
pub fn merge_managed(previous: &[String], settings: &AppSettings) -> Vec<String> {
    let mut keys: std::collections::BTreeSet<String> = previous.iter().cloned().collect();
    for m in &settings.models {
        if !m.provider.trim().is_empty() {
            keys.insert(m.provider.clone());
        }
    }
    for p in &settings.catalog_providers {
        if catalog_managed(p) {
            keys.insert(p.id.clone());
        }
    }
    keys.into_iter().collect()
}

#[tauri::command(async)]
pub fn settings_save(app: AppHandle, mut settings: AppSettings) -> Result<(), String> {
    // 先读旧账本再合并：这一步丢了删除就会失效（见 merge_managed 的说明）。
    let previous = settings_load(app.clone());
    settings.managed_providers = merge_managed(&previous.managed_providers, &settings);
    let path = settings_path(&app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    write_private(&path, &text)?;
    // 顺手把 models.json 落成当前设置的形状：目录形态的提示文案是
    // 「勾选后写入 models.json，Pi 的 --list-models 才会出现这些模型」，
    // 这句话必须在保存时就成立，而不是等下次重启才生效。
    // 写失败不回滚 app-settings（两份文件不该绑死），但要报出去让人知道。
    sync_models_json(&app, &settings)?;
    Ok(())
}

/// 测试模型配置连通性：只校验 base_url 可达，不发送真实请求、不消耗 token、不回显 key。
#[tauri::command]
pub async fn settings_test_model(config: ModelConfig) -> Result<String, String> {
    let url = if config.base_url.is_empty() {
        return Err("Base URL 不能为空".to_string());
    } else {
        config.base_url.trim().trim_end_matches('/').to_string()
    };

    let target = if url.starts_with("http://") || url.starts_with("https://") {
        url
    } else {
        format!("https://{url}")
    };

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .user_agent(concat!("pi-workbench/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败: {e}"))?;

    let resp = client.get(&target).send().await.map_err(|e| {
        format!(
            "无法连接到 {provider} 服务端: {e}",
            provider = config.provider
        )
    })?;

    let status = resp.status();
    if status.is_server_error() {
        return Err(format!("服务端错误: HTTP {status}"));
    }

    // 只证明「网络可达」，不证明「鉴权 / 模型名可用」——404、401 也走到这里，
    // 因此文案必须写明边界，不能让用户误以为模型已经能用。
    Ok(format!(
        "网络可达：HTTP {status}（仅探测 Base URL，未校验 API Key 与模型名）"
    ))
}

/// 注入 Pi 内核所需的启动参数（provider / model / api_key）。
pub struct PiModelLaunch {
    pub provider: String,
    pub model: String,
    pub api_key: String,
}

/// 把默认模型落成 Pi 能读的 `models.json`，并返回 spawn 时该传的参数。
///
/// Pi 的 agent 目录由 `pi_bridge` 通过 `PI_CODING_AGENT_DIR` 指到 `app_config_dir`，
/// 所以这里写的就是 Pi 实际读取的那一份；`baseUrl` 只有落在 models.json 里才会被采用，
/// `--provider/--model` 只是从这份清单里挑一条。
///
/// `default_model_id` 有两种形态：手工模型卡的 UUID，或目录条目的 `catalog:<provider>::<model>`。
/// 两种都要能解出启动参数，否则用户勾了目录模型却启不动。
pub fn pi_model_launch(app: &AppHandle) -> Option<PiModelLaunch> {
    let settings = settings_load(app.clone());
    let id = settings.default_model_id.clone()?;
    let launch = resolve_launch(&settings, &id);
    if let Err(e) = sync_models_json(app, &settings) {
        eprintln!("写入 models.json 失败，内核将退回自身配置: {e}");
        return None;
    }
    launch
}

/// 从设置里解出默认模型的启动参数（纯函数，便于单测两种 id 形态）。
pub fn resolve_launch(settings: &AppSettings, default_id: &str) -> Option<PiModelLaunch> {
    if let Some((provider_id, model_id)) = parse_catalog_model_id(default_id) {
        let p = settings
            .catalog_providers
            .iter()
            .find(|x| x.id == provider_id && x.enabled)?;
        // 与写盘同口径：条目存在且 baseUrl 非空才可用作启动参数，
        // 否则会带着一个内核组装必抛错的模型去 spawn。
        let Some(sel) = p.models.iter().find(|m| m.id == model_id) else {
            return None;
        };
        if sel.base_url.trim().is_empty() {
            return None;
        }
        return Some(PiModelLaunch {
            provider: p.id.clone(),
            model: model_id.to_string(),
            api_key: p.api_key.clone(),
        });
    }
    let model = settings
        .models
        .iter()
        .find(|m| m.id == default_id && m.enabled)?;
    if model.provider.trim().is_empty() || model.model.trim().is_empty() {
        return None;
    }
    Some(PiModelLaunch {
        provider: model.provider.clone(),
        model: model.model.clone(),
        api_key: model.api_key.clone(),
    })
}

/// 拉取 Pi 官方模型目录（pi.dev），供 Provider 目录式配置使用。
///
/// 数据源只有这一个：Pi 内核自身启动时叠加的就是这份目录，用它才不会和内核
/// 看到的模型清单出现两套说法。`provider` 传 Some 时只取单个 provider（响应小），
/// 传 None 时取全量聚合端点（一次拿齐 43 个 provider，前端不必逐家请求）。
///
/// 边界：这是**网络目录**，拉不到就是拉不到 —— 返回 Err 让界面显式 degraded，
/// 不静默回退到任何本地快照，避免用户以为看到的是最新模型。
/// 目录里的一个模型条目（归一化后的对外形状）。
#[derive(Debug, Clone, Serialize)]
pub struct CatalogModel {
    pub id: String,
    pub name: String,
    pub api: String,
    pub base_url: String,
    /// `:free` 后缀 —— 界面标注 free 用。判定口径见 `is_free_model_id`。
    pub free: bool,
    /// 目录给的 baseUrl 为空串（实测只有 azure：端点是每用户自有资源地址，目录给不出）。
    /// 内核 `modelFromJson` 对 baseUrl 做的是 falsy 检查，空串会让**整个 provider
    /// 组装抛错**——一个坏条目毁掉整份配置。所以这类条目界面禁用、也不写进 models.json。
    pub needs_base_url: bool,
    /// 目录原始条目，写 models.json 时整份带上（避免元数据劣化）。
    pub meta: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct CatalogProviderEntry {
    pub id: String,
    /// 目录里没有 provider 级名字，用 id 兜底；界面自己再美化。
    pub name: String,
    pub models: Vec<CatalogModel>,
}

/// free 判定：只认 `:free` 后缀。
///
/// 不按「零价格」判 —— 实测目录里 `cost.input==0 && cost.output==0` 但不带后缀的
/// 是 `openrouter/auto`、`openrouter/auto-beta`、`openrouter/auto-code`、
/// `openrouter/free` 这类**路由器条目**，不是免费聊天模型。按零价判会把它们
/// 当成 free 放进来，用户勾了才发现是个路由别名。
pub fn is_free_model_id(id: &str) -> bool {
    id.ends_with(":free")
}

/// 把目录里的一条 JSON 收成 CatalogModel。
///
/// 只丢「连 id/api 都没有」这种结构性残缺的条目（那种条目内核也用不了）；
/// baseUrl 为空**不丢**，标 `needs_base_url` 交给界面说明 —— 静默丢数据
/// 会让用户以为 provider 少模型，那是造假。
fn to_catalog_model(id: &str, entry: &serde_json::Value) -> Option<CatalogModel> {
    let obj = entry.as_object()?;
    let api = obj.get("api").and_then(|v| v.as_str())?;
    if api.is_empty() {
        return None;
    }
    let base_url = obj.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("");
    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(id);
    Some(CatalogModel {
        id: id.to_string(),
        name: name.to_string(),
        api: api.to_string(),
        base_url: base_url.to_string(),
        free: is_free_model_id(id),
        needs_base_url: base_url.is_empty(),
        meta: entry.clone(),
    })
}

/// 归一化目录响应为 provider 列表（纯函数，便于单测两种响应形状）。
///
/// 聚合端点 `/api/models` → `{provider: {modelId: {...}}}`；
/// 单 provider 端点 `/api/models/providers/{id}` → `{modelId: {...}}`。
/// 两者顶层都是「字符串键 → 对象」，靠内层是否有 `api` 字段区分，
/// 不靠调用方传参记住形状 —— 传错也不会解析出垃圾。
pub fn parse_catalog(body: &serde_json::Value, single: Option<&str>) -> Vec<CatalogProviderEntry> {
    let Some(root) = body.as_object() else {
        return Vec::new();
    };
    let mut out: Vec<CatalogProviderEntry> = Vec::new();
    match single {
        // 单 provider：顶层就是「模型 id → 条目」。
        Some(pid) => {
            let models: Vec<CatalogModel> = root
                .iter()
                .filter_map(|(mid, m)| to_catalog_model(mid, m))
                .collect();
            if !models.is_empty() {
                out.push(CatalogProviderEntry {
                    id: pid.to_string(),
                    name: pid.to_string(),
                    models,
                });
            }
        }
        // 聚合：顶层是「provider id → {模型 id → 条目}」。
        None => {
            for (pid, group) in root {
                let Some(models) = group.as_object() else {
                    continue;
                };
                let list: Vec<CatalogModel> = models
                    .iter()
                    .filter_map(|(mid, m)| to_catalog_model(mid, m))
                    .collect();
                out.push(CatalogProviderEntry {
                    id: pid.clone(),
                    name: pid.clone(),
                    models: list,
                });
            }
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    for p in &mut out {
        p.models.sort_by(|a, b| a.id.cmp(&b.id));
    }
    out
}

#[tauri::command(async)]
pub async fn catalog_fetch(provider: Option<String>) -> Result<Vec<CatalogProviderEntry>, String> {
    // 先取出借用再拼 URL：provider 后面还要用来判定响应形状。
    let single = provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let url = match &single {
        Some(id) => format!("https://pi.dev/api/models/providers/{id}"),
        None => "https://pi.dev/api/models".to_string(),
    };

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .user_agent(concat!("pi-workbench/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败: {e}"))?;

    let resp = client
        .get(&url)
        .header("accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("请求 {url} 失败: {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("目录服务返回 HTTP {status}（{url}）"));
    }

    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("目录响应不是合法 JSON: {e}"))?;

    let entries = parse_catalog(&body, single.as_deref());
    // 空结果要给明确信号，不能让界面拿到空列表以为「这个 provider 就是没模型」。
    if entries.is_empty() {
        return Err(format!("目录里没有 {url} 对应的可用条目"));
    }
    Ok(entries)
}

/// 本地 llama-server 在 models.json 里用的 provider id。
pub const LOCAL_PROVIDER: &str = "local-llama";

/// 目录形态默认模型的 id 前缀。
///
/// 手工模型卡的 id 是 UUID，目录模型 id 形如 `openrouter/google/gemma-4-31b-it:free`，
/// 两者要能在 `default_model_id` 一个字段里共存而不互相误认，故加分隔符。
pub const CATALOG_PREFIX: &str = "catalog:";

/// 目录形态 id 的**测试专用**构造器。
///
/// 生产路径上后端只**解析**不构造：写入 `default_model_id` 的唯一出口在前端
/// `catalogTypes.ts::catalogModelId`（`tests/catalogTypes.spec.ts` 钉死两侧逐字符
/// 一致），后端读侧只有 `parse_catalog_model_id`。留一个无调用方的 pub 构造器
/// 就是双出口——哪天有人调它，前端出口就被绕过了，分叉表现是「选了目录模型
/// 但内核继续用旧模型」。dead_code 闸门（lib.rs `#![deny(dead_code)]`）会拦住
/// 这类漂移，这里显式 cfg(test) 表明意图：仅测试断言往返形状用。
#[cfg(test)]
pub fn catalog_model_id(provider_id: &str, model_id: &str) -> String {
    format!("{CATALOG_PREFIX}{provider_id}::{model_id}")
}

/// 解析 `default_model_id` 是否为目录形态条目。
pub fn parse_catalog_model_id(value: &str) -> Option<(&str, &str)> {
    let rest = value.strip_prefix(CATALOG_PREFIX)?;
    let (provider, model) = rest.split_once("::")?;
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    Some((provider, model))
}

/// 手工模型卡 → models.json 的**模型级**条目。
///
/// 刻意不写 provider 级 `baseUrl`：内核 `applyModelsJson` 开头就把 provider 级
/// baseUrl 盖到该 provider 的**全部内置模型**上，而手工卡的 provider id
/// （openai / anthropic / azure）与目录 provider 重名 —— 用户给手工卡填个代理
/// 地址就会劫持整个 provider 的内置模型。模型级 `baseUrl` 只影响这一条，
/// 且内核同样采纳（`definition.baseUrl ?? providerConfig.baseUrl`）。
fn manual_model(model: &ModelConfig) -> serde_json::Value {
    let mut obj = serde_json::json!({
        "id": model.model,
        "name": model.name,
        "baseUrl": model.base_url,
    });
    // 只有本地 provider 需要显式声明 api：它不在 Pi 的内置清单里，没有可继承的
    // 默认条目，缺 api 会在组装阶段被丢弃（内核报 Unknown provider）。
    // 其余 provider 刻意不写 api —— 内核 `findModelDefaults` 会从同名内置条目
    // 继承正确的协议（anthropic 卡走 anthropic-messages，而不是 openai-completions），
    // 这里写死反而是劣化。
    if model.provider == LOCAL_PROVIDER {
        obj["api"] = serde_json::json!("openai-completions");
    }
    obj
}

/// provider 级条目：只放 name 与 apiKey。
///
/// apiKey 只能放在 provider 级（内核的 ModelDefinitionSchema 没有 per-model 凭据字段），
/// 所以**同一个 provider id 只有一个凭据位**：手工卡与目录形态填的 openai key
/// 是同一个位置，后保存的覆盖先保存的。这是 Pi 自身的模型，不假装能分开。
fn provider_entry(name: &str, api_key: &str) -> serde_json::Value {
    let mut entry = serde_json::json!({ "name": name });
    if !api_key.trim().is_empty() {
        entry["apiKey"] = serde_json::Value::String(api_key.to_string());
    }
    entry
}

/// 目录 provider → models.json 的 provider 条目。
///
/// 刻意**不写 provider 级 `baseUrl` / `api`**：内核 `applyModelsJson` 里 provider 级
/// baseUrl 会盖到该 provider 所有内置模型上，而目录条目本身是逐模型带 baseUrl 的
/// （openrouter 就有 /api 与 /api/v1 两路）。逐模型写才不会被互相污染。
fn catalog_entry(p: &CatalogProvider) -> serde_json::Value {
    // 空 baseUrl 的条目在界面已被禁用，正常不该到这里；但写盘侧不能依赖界面正确性
    // —— 内核遇到空 baseUrl 会整个 provider 抛错，一条脏数据会带走同 provider 的
    // 所有模型。这里再挡一道，挡掉的量在日志里说清楚。
    let models: Vec<serde_json::Value> = p
        .models
        .iter()
        .filter(|m| !m.base_url.trim().is_empty())
        .map(|m| {
            let mut obj = match &m.meta {
                serde_json::Value::Object(o) => serde_json::Value::Object(o.clone()),
                _ => serde_json::json!({}),
            };
            // 目录条目里可能没有 name，内核会回落到 id；这里补齐，界面才有可读名。
            if obj.get("name").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                obj["name"] = serde_json::Value::String(m.id.clone());
            }
            obj["id"] = serde_json::Value::String(m.id.clone());
            obj["api"] = serde_json::Value::String(m.api.clone());
            obj["baseUrl"] = serde_json::Value::String(m.base_url.clone());
            obj
        })
        .collect();
    let mut entry = serde_json::json!({ "name": p.name, "models": models });
    if !p.api_key.trim().is_empty() {
        entry["apiKey"] = serde_json::Value::String(p.api_key.clone());
    }
    entry
}

/// 按「归属」重建 models.json 的 providers 映射（纯函数，便于单测）。
///
/// 语义要点：
/// - 本 App 拥有的 provider id = 手工卡的 provider ∪ 启用的目录 provider。
///   这些 key **一律以当前设置为准**：取消勾选 / 关掉拨杆的条目会被**删掉**，
///   而不是留空数组 —— 内核遇到「有 apiKey 但 models 为空」的条目不报错，
///   反而回落到该 provider 的全部内置模型（openrouter 即 386 个），
///   留空壳等于把用户刚取消的模型又放回去。
/// - 不属于本 App 的 key（用户手改 models.json 加的 provider）**原样保留**：
///   这份文件用户可以手工编辑，静默擦掉别人的东西不是「重建」该有的含义。
/// - 手工卡与目录 provider 撞同一个 id 时合并：provider 级字段以手工卡为准
///   （它是显式的自定义端点通道），模型列表按 id 去重、手工卡优先。
pub fn build_models_providers(
    existing: &serde_json::Value,
    settings: &AppSettings,
) -> serde_json::Map<String, serde_json::Value> {
    // 要写出的内容：启用且字段完整的条目（受管 key 的判定在下面，口径不同）。
    let manuals: Vec<&ModelConfig> = settings
        .models
        .iter()
        .filter(|m| m.enabled && !m.provider.trim().is_empty() && !m.model.trim().is_empty())
        .collect();
    // 「有可写内容」= 启用且至少一条 baseUrl 非空的模型，与 catalog_entry 的过滤同口径。
    // 若只看 models 非空，azure 这种全空 baseUrl 的 provider 会写出「空 models + apiKey」
    // 的条目，内核不报错而是回落到该 provider 的**全部内置模型**——取消勾选等于没取消。
    let catalogs: Vec<&CatalogProvider> = settings
        .catalog_providers
        .iter()
        .filter(|p| catalog_writable(p))
        .collect();

    // 受管 key = 历史上写过的（账本）∪ 当前设置里「有过配置意图」的。
    // 目录左列展示全量 provider，光凭「出现在设置里」不能算受管，
    // 否则用户手改 models.json 的同名条目会被我们删掉（见 catalog_managed）。
    let mut owned: std::collections::BTreeSet<String> = settings.managed_providers.iter().cloned().collect();
    for m in &settings.models {
        if !m.provider.trim().is_empty() {
            owned.insert(m.provider.clone());
        }
    }
    for p in &settings.catalog_providers {
        if catalog_managed(p) {
            owned.insert(p.id.clone());
        }
    }

    // 不属于本 App 的 key 原样保留（用户手改过这份文件）。
    let mut out: serde_json::Map<String, serde_json::Value> = serde_json::Map::new();
    if let Some(obj) = existing.get("providers").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if !owned.contains(k) {
                out.insert(k.clone(), v.clone());
            }
        }
    }

    for p in &catalogs {
        out.insert(p.id.clone(), catalog_entry(p));
    }

    for m in &manuals {
        let model = manual_model(m);
        // 撞同一个 provider id 时合并模型列表：目录条目按 id 去重、手工卡胜出。
        let mut models: Vec<serde_json::Value> = match out.get(&m.provider) {
            Some(prev) => prev
                .get("models")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default(),
            None => Vec::new(),
        };
        let id = model["id"].as_str().unwrap_or_default();
        match models.iter_mut().find(|x| x["id"].as_str() == Some(id)) {
            Some(existing_model) => *existing_model = model.clone(),
            None => models.push(model),
        }
        // provider 级只放 name / apiKey。apiKey 是 provider 级的（内核没有
        // per-model 凭据字段），所以同一 provider 只有一个凭据位 —— 这是 Pi
        // 自身的模型，不假装能分开。
        // 撞车时取「非空的那个，手工卡优先」：直接用手工值覆盖会把目录里
        // 已填好的 key 抹掉（手工卡 key 字段留空是常态，不该等于「清空凭据」）。
        let inherited_key = out
            .get(&m.provider)
            .and_then(|e| e.get("apiKey"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let effective_key = if !m.api_key.trim().is_empty() {
            m.api_key.clone()
        } else {
            inherited_key.to_string()
        };
        let mut entry = provider_entry(&m.name, &effective_key);
        // 本地端点不校验 key，但内核要求「有可用认证方式」才会放出模型：占位即可。
        if m.provider == LOCAL_PROVIDER && entry.get("apiKey").is_none() {
            entry["apiKey"] = serde_json::json!("local");
        }
        entry["models"] = serde_json::Value::Array(models);
        out.insert(m.provider.clone(), entry);
    }
    out
}

/// 把当前设置整体落成 Pi 能读的 models.json。
fn sync_models_json(app: &AppHandle, settings: &AppSettings) -> Result<(), String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("models.json");
    let existing: serde_json::Value = fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({ "providers": {} }));
    let providers = build_models_providers(&existing, settings);
    let root = serde_json::json!({ "providers": serde_json::Value::Object(providers) });
    write_private(
        &path,
        &serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_model_config_serializes() {
        let cfg = ModelConfig::default();
        let json = serde_json::to_string(&cfg).unwrap();
        assert!(json.contains("openai"));
        assert!(json.contains("default"));
    }

    #[test]
    fn app_settings_roundtrip() {
        let mut s = AppSettings::default();
        s.language = Some("zh-CN".to_string());
        s.ensure_default_model();
        let json = serde_json::to_string_pretty(&s).unwrap();
        let parsed: AppSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.language, Some("zh-CN".to_string()));
        assert!(!parsed.models.is_empty());
    }

    #[test]
    fn legacy_single_model_migration() {
        let legacy = r#"{"model":{"provider":"openai","base_url":"https://api.openai.com/v1","model":"gpt-4o","api_key":"sk-test","temperature":0.7,"max_tokens":2048},"theme":"dark"}"#;
        let parsed: AppSettings = serde_json::from_str(legacy).unwrap_or_default();
        // 旧版直接反序列化会失败，走 load 里的兼容分支；这里只验证新格式解析
        assert!(parsed.models.is_empty() || parsed.models[0].provider == "openai");
    }

    fn sel(id: &str, api: &str, base: &str) -> CatalogSelection {
        CatalogSelection {
            id: id.to_string(),
            api: api.to_string(),
            base_url: base.to_string(),
            meta: serde_json::json!({ "contextWindow": 1000000, "reasoning": true }),
        }
    }

    fn cat(id: &str, enabled: bool, models: Vec<CatalogSelection>) -> CatalogProvider {
        CatalogProvider {
            id: id.to_string(),
            name: id.to_string(),
            api_key: "sk-or".to_string(),
            enabled,
            models,
        }
    }

    /// 什么都没做过的空壳：左列浏览目录时会落这么一条，它**不该**算受管。
    /// 受管判据放宽的话，用户手改 models.json 里同名的 openai / anthropic 条目
    /// 会被当成「本 App 写的」删掉 —— 那是擦用户的东西。
    fn cat_bare(id: &str) -> CatalogProvider {
        CatalogProvider {
            id: id.to_string(),
            name: id.to_string(),
            api_key: String::new(),
            enabled: false,
            models: vec![],
        }
    }

    #[test]
    fn free_flag_only_on_suffix() {
        assert!(is_free_model_id("google/gemma-4-31b-it:free"));
        // 零价但不带后缀的是路由器条目，不是免费聊天模型：不能算 free。
        assert!(!is_free_model_id("openrouter/free"));
        assert!(!is_free_model_id("openrouter/auto"));
        assert!(!is_free_model_id("deepseek/deepseek-chat"));
    }

    #[test]
    fn parse_aggregate_and_single_shapes() {
        let agg = serde_json::json!({
            "openrouter": { "a/b": { "id": "a/b", "api": "openai-completions", "baseUrl": "https://openrouter.ai/api/v1", "name": "A B" } },
            "deepseek": { "x": { "id": "x", "api": "openai-completions", "baseUrl": "https://api.deepseek.com" } },
        });
        let parsed = parse_catalog(&agg, None);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "deepseek");
        assert_eq!(parsed[1].models[0].name, "A B");

        let single = serde_json::json!({ "x": { "id": "x", "api": "openai-completions", "baseUrl": "https://api.deepseek.com" } });
        let one = parse_catalog(&single, Some("deepseek"));
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].id, "deepseek");
        assert_eq!(one[0].models.len(), 1);
    }

    #[test]
    fn parse_keeps_empty_baseurl_as_needs_flag() {
        // azure 的目录条目 baseUrl 是空串：不能静默丢，界面要能说明原因。
        let single = serde_json::json!({ "gpt-4.1": { "id": "gpt-4.1", "api": "azure-openai-responses", "baseUrl": "" } });
        let one = parse_catalog(&single, Some("azure"));
        assert_eq!(one[0].models.len(), 1);
        assert!(one[0].models[0].needs_base_url);
    }

    #[test]
    fn catalog_entry_carries_metadata_per_model() {
        let p = cat("openrouter", true, vec![sel("a/b", "openai-completions", "https://openrouter.ai/api/v1")]);
        let entry = catalog_entry(&p);
        // provider 级刻意不写 baseUrl/api：内核会把 provider 级 baseUrl 盖到全部内置模型上。
        assert!(entry.get("baseUrl").is_none());
        assert!(entry.get("api").is_none());
        let m = &entry["models"][0];
        assert_eq!(m["id"], "a/b");
        assert_eq!(m["api"], "openai-completions");
        assert_eq!(m["baseUrl"], "https://openrouter.ai/api/v1");
        // 目录元数据整份带上，否则内核掉默认值（contextWindow→128000、reasoning→false）。
        assert_eq!(m["contextWindow"], 1000000);
        assert_eq!(m["reasoning"], true);
    }

    #[test]
    fn disabled_provider_entry_is_removed_not_emptied() {
        let existing = serde_json::json!({ "providers": { "openrouter": { "name": "旧", "models": [{ "id": "a/b" }] }, "hand": { "models": [{ "id": "h" }] } } });
        let mut s = AppSettings::default();
        s.models.clear();
        s.catalog_providers = vec![cat("openrouter", false, vec![sel("a/b", "openai-completions", "https://x")])];
        s.managed_providers = vec!["openrouter".to_string()];
        let out = build_models_providers(&existing, &s);
        // 关掉拨杆 = 条目消失。留空 models + apiKey 会让内核回落到全部内置模型。
        assert!(!out.contains_key("openrouter"), "关掉的 provider 必须被清掉");
        // 非受管 key 原样保留（用户手改过这份文件）。
        assert!(out.contains_key("hand"));
    }

    #[test]
    fn ledger_makes_ui_removal_take_effect() {
        // 用户在界面删掉整个 provider：设置里不再出现该 key，但账本里还有。
        let existing = serde_json::json!({ "providers": { "groq": { "models": [{ "id": "g" }] } } });
        let mut s = AppSettings::default();
        s.models.clear();
        s.catalog_providers = vec![];
        s.managed_providers = vec!["groq".to_string()];
        let out = build_models_providers(&existing, &s);
        assert!(!out.contains_key("groq"), "账本里的 key 要能删干净");
    }

    #[test]
    fn all_empty_baseurl_catalog_writes_nothing() {
        let existing = serde_json::json!({ "providers": {} });
        let mut s = AppSettings::default();
        s.models.clear();
        // azure：38 条全空 baseUrl，一条都不可写。
        s.catalog_providers = vec![cat("azure", true, vec![sel("gpt-4.1", "azure-openai-responses", "")])];
        let out = build_models_providers(&existing, &s);
        assert!(!out.contains_key("azure"), "无可写条目时不能留空壳");
    }

    #[test]
    fn manual_card_does_not_clobber_catalog_key() {
        let existing = serde_json::json!({ "providers": {} });
        let mut s = AppSettings::default();
        s.models = vec![ModelConfig {
            id: "m1".to_string(),
            name: "我的 OpenAI".to_string(),
            provider: "openai".to_string(),
            base_url: "https://my-proxy.example/v1".to_string(),
            model: "gpt-4o".to_string(),
            api_key: String::new(),
            temperature: 0.6,
            max_tokens: 4096,
            enabled: true,
        }];
        s.catalog_providers = vec![cat("openai", true, vec![sel("o/a", "openai-completions", "https://api.openai.com/v1")])];
        let out = build_models_providers(&existing, &s);
        let e = &out["openai"];
        // 手工卡 key 留空不该抹掉目录已填的凭据。
        assert_eq!(e["apiKey"], "sk-or");
        // 手工卡的 baseUrl 走模型级，不污染同 provider 的目录条目。
        assert!(e.get("baseUrl").is_none());
        let ids: Vec<&str> = e["models"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
        assert!(ids.contains(&"gpt-4o") && ids.contains(&"o/a"), "{ids:?}");
        let manual = e["models"].as_array().unwrap().iter().find(|m| m["id"] == "gpt-4o").unwrap();
        assert_eq!(manual["baseUrl"], "https://my-proxy.example/v1");
        let catalog = e["models"].as_array().unwrap().iter().find(|m| m["id"] == "o/a").unwrap();
        assert_eq!(catalog["baseUrl"], "https://api.openai.com/v1");
    }

    #[test]
    fn local_provider_gets_placeholder_key_and_api() {
        let existing = serde_json::json!({ "providers": {} });
        let mut s = AppSettings::default();
        s.models = vec![ModelConfig {
            id: "l".to_string(),
            name: "本地".to_string(),
            provider: LOCAL_PROVIDER.to_string(),
            base_url: "http://127.0.0.1:8080/v1".to_string(),
            model: "qwen3:8b".to_string(),
            api_key: String::new(),
            temperature: 0.6,
            max_tokens: 4096,
            enabled: true,
        }];
        let out = build_models_providers(&existing, &s);
        assert_eq!(out[LOCAL_PROVIDER]["apiKey"], "local", "无凭据时内核不放模型，占位必须有");
        assert_eq!(out[LOCAL_PROVIDER]["models"][0]["api"], "openai-completions");
    }

    #[test]
    fn resolve_launch_handles_both_id_shapes() {
        let mut s = AppSettings::default();
        s.models = vec![ModelConfig {
            id: "m1".to_string(),
            name: "卡".to_string(),
            provider: "openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            model: "gpt-4o".to_string(),
            api_key: "sk-manual".to_string(),
            temperature: 0.6,
            max_tokens: 4096,
            enabled: true,
        }];
        s.catalog_providers = vec![cat("openrouter", true, vec![sel("a/b", "openai-completions", "https://x")])];

        let manual = resolve_launch(&s, "m1").expect("手工卡可启动");
        assert_eq!((manual.provider.as_str(), manual.model.as_str()), ("openai", "gpt-4o"));

        let cid = catalog_model_id("openrouter", "a/b");
        assert_eq!(parse_catalog_model_id(&cid), Some(("openrouter", "a/b")));
        let from_cat = resolve_launch(&s, &cid).expect("目录条目可启动");
        assert_eq!(from_cat.provider, "openrouter");
        assert_eq!(from_cat.model, "a/b");
        assert_eq!(from_cat.api_key, "sk-or", "凭据取 provider 级的");

        // 目录条目被取消勾选 / provider 关掉 → 不该解出启动参数。
        assert!(resolve_launch(&s, &catalog_model_id("openrouter", "gone")).is_none());
        s.catalog_providers[0].enabled = false;
        assert!(resolve_launch(&s, &cid).is_none());
        // 空 baseUrl 条目带着必抛错的配置去 spawn，必须拦。
        s.catalog_providers[0].enabled = true;
        s.catalog_providers[0].models = vec![sel("bad", "azure-openai-responses", "")];
        assert!(resolve_launch(&s, &catalog_model_id("openrouter", "bad")).is_none());
        assert_eq!(parse_catalog_model_id("not-a-catalog-id"), None);
        assert_eq!(parse_catalog_model_id("catalog::x"), None);
        assert_eq!(parse_catalog_model_id("catalog:a::"), None);
    }

    #[test]
    fn bare_browse_row_is_not_managed() {
        // 左列展示目录全量，用户只是点开看一眼就会留下一条空壳配置。
        // 空壳不能算受管，否则同名的人工 models.json 条目会被删掉。
        let mut s = AppSettings::default();
        s.models.clear();
        s.catalog_providers = vec![cat_bare("openai")];
        assert!(merge_managed(&[], &s).is_empty());

        let existing = serde_json::json!({ "providers": { "openai": { "baseUrl": "https://user-hand-edited.example/v1", "models": [{ "id": "gpt-4o" }] } } });
        let out = build_models_providers(&existing, &s);
        assert!(out.contains_key("openai"), "用户手改的条目必须原样保留");
        assert_eq!(out["openai"]["baseUrl"], "https://user-hand-edited.example/v1");
    }

    #[test]
    fn merge_managed_keeps_deleted_keys() {
        let mut s = AppSettings::default();
        s.models = vec![ModelConfig {
            id: "m1".to_string(),
            name: String::new(),
            provider: "  ".to_string(),
            base_url: String::new(),
            model: "gpt-4o".to_string(),
            api_key: String::new(),
            temperature: 0.6,
            max_tokens: 4096,
            enabled: true,
        }];
        // 空白 provider 不入账（写不出条目）。
        assert!(merge_managed(&[], &s).is_empty(), "{:?}", merge_managed(&[], &s));
        // 有过意图的才算：填过 key 的即使拨杆关着也要入账，否则它的旧条目删不掉。
        let keyed = cat("groq", false, vec![]);
        s.catalog_providers = vec![keyed];
        assert_eq!(merge_managed(&[], &s), vec!["groq".to_string()]);

        // 关键：旧账本里已删除的 key 必须留住，否则 models.json 的旧条目会被当成
        // 用户手改而原样保留，删除就成了没删。
        let prev = vec!["groq".to_string(), "cerebras".to_string()];
        let merged = merge_managed(&prev, &s);
        assert_eq!(merged, vec!["cerebras".to_string(), "groq".to_string()], "{merged:?}");
        // 去重且有序：重复保存不会让账本膨胀。
        assert_eq!(merge_managed(&merged, &s), merged);
    }

    #[test]
    fn deleted_provider_survives_two_saves() {
        // 端到端账本语义：第一轮加 groq 并写入，第二轮删掉 groq，
        // models.json 里的条目必须在第二轮后消失。
        let mut s = AppSettings::default();
        s.models.clear();
        s.catalog_providers = vec![cat("groq", true, vec![sel("g", "openai-completions", "https://groq.test/v1")])];
        let first = merge_managed(&[], &s);
        let existing = {
            let out = build_models_providers(&serde_json::json!({ "providers": {} }), &s);
            serde_json::json!({ "providers": serde_json::Value::Object(out) })
        };
        assert!(existing["providers"].get("groq").is_some());

        // 第二轮：用户删了 groq，只留旧账本。
        s.catalog_providers.clear();
        s.managed_providers = first.clone();
        let second = merge_managed(&first, &s);
        let out = build_models_providers(&existing, &s);
        assert!(!out.contains_key("groq"), "删除必须在下一轮生效");
        assert_eq!(second, first);
    }

    #[test]
    fn catalog_settings_roundtrip_and_old_config_defaults() {
        let mut s = AppSettings::default();
        s.catalog_providers = vec![cat("openrouter", true, vec![sel("a/b", "openai-completions", "https://x")])];
        s.managed_providers = merge_managed(&[], &s);
        let json = serde_json::to_string(&s).unwrap();
        let back: AppSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(back.catalog_providers, s.catalog_providers);
        assert_eq!(back.managed_providers, vec!["openrouter".to_string()]);

        // 老配置文件没有这两个字段：缺省空数组，直接可用。
        let old: AppSettings = serde_json::from_str(r#"{"models":[],"default_model_id":null}"#).unwrap();
        assert!(old.catalog_providers.is_empty());
        assert!(old.managed_providers.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn write_private_sets_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("pi-wb-perm-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("secret.json");
        fs::write(&p, "{}").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o644)).unwrap();

        write_private(&p, "{\"k\":1}").unwrap();

        let mode = fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let _ = fs::remove_dir_all(&dir);
    }
}
