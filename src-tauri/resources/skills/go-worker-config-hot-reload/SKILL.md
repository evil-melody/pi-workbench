# go-worker-config-hot-reload

让 Go 服务里「按配置开关/频率运行的后台 Worker」支持**改配置即时生效、无需重启 Pod**。适用于 emgai 各 Go 服务（memory-service 已落地：8 个 Worker）。

## 适用症状 / 触发词

- 用户抱怨「这块实现要热更的」「改完配置还得重启 Pod 才生效」
- 配置项改了但行为不变，重启后正常
- 关掉某功能后再打开，必须重启（而不是重新生效）

## 根因（先确认是不是这两种）

1. **Worker 启动时把配置拷贝进闭包**：`go w.loop(cfg)` / `struct{ cfg PipelineConfig }` ⇒ 之后 `ReloadPipelineConfig` 改了全局配置也读不到。
2. **disabled 时直接退出**：`if !cfg.Enabled { return nil }` —— 连 goroutine 都不启动，重新启用必须重启进程。

## 落地骨架

新增 `worker_loop.go`（一个壳，所有 Worker 复用）：

```go
type hotWorkerSpec struct {
    name          string
    leaseKey      string
    enabled       func() bool                    // 每轮现读
    period        func(cfg PipelineConfig) time.Duration
    run           func(ctx context.Context, cfg PipelineConfig) // 每轮现读 batch 等
    immediate     bool
    onStateChange func(running bool, next time.Time) // 供 /status 面板
}

var (
    hotWorkerIdlePoll = 5 * time.Second // 测试可覆写（别写死）
    hotWorkerMinPeriod = time.Second
)

func startHotWorker(ctx context.Context, wc workerContext, spec hotWorkerSpec) *hotWorker
func (w *hotWorker) loop()  // enabled=false → idle 轮询 continue（不 return）
func (w *hotWorker) tick()  // defer recover()，单轮 panic 不带崩进程
func (w *hotWorker) Stop()  // 幂等
```

调用方（每个 Worker）只保留 `hw *hotWorker` 字段 + 一个 `xxxPeriod(cfg) time.Duration` 函数（**函数值直接传给 `period`，别用匿名闭包**——多行闭包会引入 gofmt 缩进漂移）。

## 必做的四件收口

1. **收窄重启提示**：`DetectRestartWarnings` 只保留**构造期参数**（进程启动时构造的连接/集合/维度，例：`qdrant_url/qdrant_api_key/qdrant_collection/embedding_dim`）。环境/运行期键从此不再提示重启，前端直接渲染后端 warnings，不自己维护白名单。
2. **加手动重载端点**：`POST /settings/reload` → `ReloadFromDisk()`，用于 ConfigMap 挂载更新/运维手改文件的场景；返回值里带 `frontend_visible_keys []string`（后端当前能力集），方便排查「前端有、后端没有」的版本偏斜。
3. **热重载实现别漏归一化**：`ReloadPipelineConfig` 必须把 `applySettings + applyEnv + LoadSettingsFromDB` 全套跑一遍（含 `NormalizeQquadrantURL` 这类后处理），只跑一半会出现「文件生效、DB 覆盖丢失」。
4. **注释写清契约**：Worker 循环头注释写明「enabled/period/batch 每轮现读；disabled 转 idle 不退出」。

## 验证（RED → GREEN）

```
go build ./... && go vet ./... && go test ./internal/... -count=1
```

守卫测试（行为断言，别只断言字符串）：
- `TestHotWorkerEnableWithoutRestart`：跑起来 → 置 enabled=false → 再置 true → 断言 `run` 又被调用。**RED 手法：把 idle 分支改成 `return`**，该用例必须失败。
- `TestHotWorkerPeriodChangeTakesEffect`：改 period 后断言下一轮间隔变化（覆写 `hotWorkerIdlePoll`/`hotWorkerMinPeriod` 缩短测试时间）。
- `TestHotWorkerSurvivesTickPanic`：`run` 里 panic，断言循环继续。
- `TestConstructTimeKeysStillWarnRestart`：只对 4 个构造期键产出 warning。

## 坑

- **别把 `period` 传成函数调用结果**（`period: workerIntervalMs()`）——编译期类型不符才暴露；统一用 `xxxPeriod` 函数值。
- **gofmt 漂移基线**：改完与 `git show HEAD:<file> | gofmt -d` 比对，区分「既有漂移」和「自己引入的」；struct 字段对齐最容易引新漂移。
- **前端不要硬编码「需重启」文案**：让后端 warnings 说话，否则收窄重启清单后前端会继续骗用户。
- **配置项元数据编译进二进制**：热更新解决的是「改值生效」，不能解决「新增配置项」——新增键仍需重发镜像。
- 轮询间隔（idle poll）设 5s 级别即可；leader lease 语义保持原样，不要在热循环里改动抢占逻辑。
