---
name: tauri-command-threading
description: "排查 Tauri 桌面应用「点一下整个窗口卡死 / 点不动」类故障：非 async 的 #[tauri::command] 跑在主线程，函数体里只要阻塞等待（等内核/子进程响应、recv_timeout、child.wait、慢 IO）就会冻结整个 UI——连原生对话框都弹不出来。当用户说「换目录卡死」「切模型后点不动」「打开某面板就卡住」「弹窗出不来」，或你要新增会等待外部响应的 Tauri 命令时使用。"
agent_created: true
---

# Tauri 命令线程模型：为什么「点一下整个窗口卡死」

## 触发症状

- 用户描述「点某个按钮后整个界面点不动 / 卡死 / 假死」，刷新或等一会儿又自己好了。
- 卡顿时长很「整」：5s / 10s / 20s / 120s —— 基本等于某个 `recv_timeout` 的配置值。
- 原生对话框（文件/目录选择器）点了没反应，或者弹不出来。
- 伴随动作是「重启内核 / 重新连接 / 打开需要探测的面板 / 切换工作目录」这类**要等外部响应**的操作。

**关键判据**：如果是「只有这个按钮没反应」，那多半是业务 bug；如果是**整个窗口**（输入框、滚动、
其他按钮）一起失去响应，那几乎必然是**主线程被占住**。

## 根因（官方文档原文）

> Commands without the *async* keyword are executed on the **main thread** unless defined with `#[tauri::command(async)]`.

也就是说：

```rust
#[tauri::command]                     // ← 跑在主线程
pub fn pi_call(...) -> Result<Value, String> {
    ...
    match rx.recv_timeout(Duration::from_secs(120)) {   // ← 主线程被按住最长 120 秒
```

主线程被占住期间，**整个 webview 的事件循环停摆**：渲染不更新、点击不派发、
`run_on_main_thread` 的原生对话框也起不来。用户看到的就是「卡死」。

## 排查步骤

1. 找出所有**非 async** 的命令：
   ```bash
   rg -n -B2 '^pub fn ' src-tauri/src | rg -A2 '#\[tauri::command\]'
   ```
2. 在它们的函数体里找**阻塞等待**（按危险度排序）：
   ```bash
   rg -n 'recv_timeout|\.recv\(\)|\.wait\(\)|thread::sleep|\.join\(\)' src-tauri/src
   ```
3. 逐个判断「阻塞点是否落在非 async 命令体内」——注意**间接调用**：
   `#[tauri::command] fn a()` → 调 `fn helper()` → helper 里 `recv_timeout`，一样冻结主线程。
   （这类地方按「命令 → 直接 helper」逐层往下看，别只看命令体本身。）
4. 交叉验证症状时长：卡顿 ≈ 某个 timeout 值，基本可以定案。

## 修法

| 场景 | 改法 |
|---|---|
| 命令体内有阻塞等待 | 加 `#[tauri::command(async)]`（**保留同步函数体即可**，Tauri 会把它放到异步运行时执行） |
| 阻塞通道可以换 | 更好：把 `std::sync::mpsc` 换成 `tokio::sync::oneshot`，命令声明成 `async fn` 后 `tokio::time::timeout(...).await` —— 真正不占线程 |
| 超时值明显过大 | 顺手核对：控制面 RPC 与长任务应走**不同通道**。别让「控制面命令」继承「长任务」的 2 分钟超时 |
| 纯内存读写的短命令 | **不用改**。加 `async` 反而多一次调度；只在确实会阻塞时才加 |

> 判断标准：函数体内**有没有可能阻塞超过几十毫秒**。有 → async；没有 → 保持原样。

## 前端侧同源问题：等待外部弹窗返回

原生对话框 / 外部进程回调这类「等外部返回」的交互，必须自带两个出口，否则同样是永久卡死：

1. **超时复位**：`Promise.race([open(), timeout(120s)])`，超时后复位 UI 状态并提示；
2. **手动取消**：给一个「取消」按钮，并用**代际计数**丢弃迟到结果
   （否则用户取消后，系统对话框姗姗返回的结果会反过来覆盖用户已改的状态）。

参考实现：`pi-workbench/src/composables/useDirPicker.ts` 的 `pickDirectoryGuarded()`（含单测）。

## 回归守卫（必做）

这类 bug **类型检查 / 构建 / 渲染回归全都抓不到**（代码完全合法，只是跑错线程）。
用**源码级单测**兜住：

```rust
#[test]
fn blocking_commands_must_be_declared_async() {
    const WATCHED: [&str; 3] = ["pi_call", "mcp_call", "skills_list"];
    // 扫描 include_str! 进来的源码：命中 fn <name>( 就回溯最近的 #[tauri::command ...]，
    // 断言它含 "async"。新增阻塞式命令时把名字加进 WATCHED。
}
```

完整实现见 `pi-workbench/src-tauri/src/pi_bridge.rs`。

## 边界 / 注意事项

- `#[tauri::command(async)]` 用在**同步函数**上是合法的（文档明确支持），不需要把函数改写成 `async fn`。
- async 命令里带 `State<'_, T>` 需要包成 `Result<_, _>`（Tauri 的借用类型限制）；
  **同步函数 + `(async)` 属性则完全不受这个限制**——这也是它比改 `async fn` 更省事的原因。
- 不要把「界面卡顿」和「业务逻辑慢」混为一谈：慢业务应该显示 loading，**但不能冻结其他交互**。
- 确认修复要真机验证一次：桌面 App 里点那条路径，全程应可点击、可滚动。
