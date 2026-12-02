//! `pi://event` 记录增强：给消费端补出它拿不到的信息。
//!
//! 桥对 Pi 内核协议只做「响应 / 事件」二分转发，原样透传。这里只做两件
//! **确定没人在做**的事，其余一概不碰：
//!
//! 1. **补元信息**：`pi_ts`（桥接收时刻）、`pi_seq`（跨连接单调序号）。
//!    内核事件的到达顺序在长跑会话里不可靠，前端排序需要稳定锚点。
//! 2. **结构化过程标量**：子进程退出时桥 emit 的是裸字符串 `"process_exit"`，
//!    改成对象后与其余事件同构，消费端不必再为两种形状各写一套分支。
//!
//! ~~3. 工具事件合成~~（已删除，回归实证）：本模块最初从 `message_update`
//! 的内层块合成 `tool_call`/`tool_result`，前提是「内核不发工具细粒度事件」。
//! Pi 0.87.1 实证推翻了这个前提——`tool_execution_start/end` 原生就有且带全
//! `toolCallId/toolName/args/result`，内层块（`toolcall_start` 顶层带 id+名、
//! `toolcall_end` 带 `toolCall.name`）再合成一遍就是**每次调用折 3 行**
//! （真实 journal：bash 22 次调用 → 44 条合成 + 22 条原生）。步骤条的
//! 「team_dispatch ×3」即此缺陷。消费端 `classifyEvent` 的形状推断分支
//! 本来就能识别原生事件（有 args → tool_call，有 result → tool_result），
//! 合成通道整体废除。

use serde_json::{json, Value};

/// 附加到每条事件上的元信息。
pub struct EventMeta {
    /// 本次内核连接内单调序号，用于前端稳定排序。
    pub seq: u64,
    /// 桥接收该事件的 Unix 毫秒时间戳。
    pub ts_ms: u64,
}

/// 事件名归一：小写去分隔符，让 `turn/start` 与 `turn_start` 等价。
fn norm_type(raw: &str) -> String {
    let mut s = raw.trim().to_lowercase();
    for sep in [' ', '-', '/', '_'] {
        s = s.replace(sep, "");
    }
    s
}

/// 取事件的 `type` 字段（只接受字符串）。测试断言专用——生产路径不再按类型分流。
#[cfg(test)]
fn event_type(v: &Value) -> Option<String> {
    v.get("type")
        .and_then(|t| t.as_str())
        .map(|t| t.to_string())
}

/// 给事件打上元信息（对象事件）。非对象原样返回。
fn with_meta(mut v: Value, meta: &EventMeta) -> Value {
    if let Some(obj) = v.as_object_mut() {
        obj.insert("pi_ts".into(), Value::Number(meta.ts_ms.into()));
        obj.insert("pi_seq".into(), Value::Number(meta.seq.into()));
    }
    v
}

/// 对一条原始事件做增强，结果追加进 `out`。
///
/// 返回新增条数。`out` 在入口处即已有原始事件，调用方按序消费即可。
/// 不认得的形状一律原样透传——**绝不丢事件**。
pub fn enrich(raw: &Value, meta: &EventMeta, out: &mut Vec<Value>) {
    // 过程标量：子进程退出信号。结构化后与其余事件同构。
    if let Value::String(s) = raw {
        if norm_type(s) == "processexit" {
            out.push(with_meta(
                json!({ "type": "process_exit", "success": true }),
                meta,
            ));
        } else {
            out.push(raw.clone());
        }
        return;
    }

    out.push(with_meta(raw.clone(), meta));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta() -> EventMeta {
        EventMeta {
            seq: 7,
            ts_ms: 1_700_000_000_000,
        }
    }

    fn msg_update(inner: Value) -> Value {
        json!({ "type": "message_update", "assistantMessageEvent": inner })
    }

    #[test]
    fn bare_process_exit_is_structured() {
        let m = meta();
        let mut out = Vec::new();
        enrich(&Value::String("process_exit".into()), &m, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(event_type(&out[0]).as_deref(), Some("process_exit"));
        assert_eq!(out[0].get("pi_seq").unwrap(), &json!(7));
        assert_eq!(out[0].get("pi_ts").unwrap(), &json!(1_700_000_000_000u64));
    }

    #[test]
    fn bare_other_scalar_passes_through() {
        let m = meta();
        let mut out = Vec::new();
        enrich(&Value::String("agent_settled".into()), &m, &mut out);
        assert_eq!(out.len(), 1);
        assert!(out[0].is_string());
    }

    #[test]
    fn non_object_passes_through() {
        let m = meta();
        let mut out = Vec::new();
        enrich(&Value::Null, &m, &mut out);
        enrich(&Value::Number(42.into()), &m, &mut out);
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn object_gets_meta_without_losing_payload() {
        let m = meta();
        let raw = json!({ "type": "agent_settled" });
        let mut out = Vec::new();
        enrich(&raw, &m, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(event_type(&out[0]).as_deref(), Some("agent_settled"));
        assert!(out[0].get("pi_seq").is_some());
        assert!(out[0].get("pi_ts").is_some());
    }

    #[test]
    fn message_update_passes_through_without_synthesis() {
        // 0.87.1 实证：内核原生 tool_execution_start/end 带全字段，
        // 内层块再合成就是每次调用折 3 行。合成通道已整体废除——
        // 任何 message_update（无论内层块什么形状）都只透传一条。
        let m = meta();
        let mut out = Vec::new();
        for inner in [
            json!({ "type": "tool_use", "name": "Read", "args": { "path": "/tmp/a.rs" } }),
            json!({ "type": "tool_result", "toolName": "Read", "output": "fn main() {}" }),
            json!({ "type": "toolcall_start", "id": "t1", "toolName": "bash" }),
            json!({ "type": "toolcall_delta", "delta": "{\"a\"" }),
            json!({ "type": "toolcall_end", "toolCall": { "id": "t1", "name": "read", "arguments": {} } }),
            json!({ "type": "text_delta", "delta": "hi" }),
        ] {
            let label = inner["type"].to_string();
            let raw = msg_update(inner);
            let before = out.len();
            enrich(&raw, &m, &mut out);
            assert_eq!(out.len() - before, 1, "内层块不再合成：{label}");
        }
        assert!(out
            .iter()
            .all(|v| v.get("type").and_then(|t| t.as_str()) == Some("message_update")));
    }

    #[test]
    fn independent_tool_event_still_classifies_by_shape() {
        // 原生 tool_execution_* 不再经过桥合成，但必须原样透传给消费端——
        // classifyEvent 的形状分支（有 args → 调用行、有 result → 返回行）吃的就是它们。
        let m = meta();
        let start = json!({ "type": "tool_execution_start", "toolCallId": "c1", "toolName": "bash", "args": { "command": "ls" } });
        let end = json!({ "type": "tool_execution_end", "toolCallId": "c1", "toolName": "bash", "result": { "content": [] } });
        let mut out = Vec::new();
        enrich(&start, &m, &mut out);
        enrich(&end, &m, &mut out);
        assert_eq!(out.len(), 2);
        assert!(out[0].get("toolCallId").is_some());
        assert!(out[1].get("result").is_some());
        assert!(out.iter().all(|v| v.get("pi_seq").is_some()));
    }

    #[test]
    fn meta_seq_stays_unique_across_events() {
        let m = meta();
        let a = json!({ "type": "agent_settled" });
        let b = json!({ "type": "agent_settled" });
        let mut out = Vec::new();
        enrich(&a, &m, &mut out);
        enrich(&b, &EventMeta { seq: 8, ..m }, &mut out);
        let seqs: Vec<u64> = out
            .iter()
            .filter_map(|v| v.get("pi_seq").and_then(|s| s.as_u64()))
            .collect();
        assert_eq!(seqs, vec![7, 8]);
    }
}
