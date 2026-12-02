---
name: crd-async-task-migration
description: Move a blocking, in-request I/O task (skopeo copy, image pull, large file sync, OCR batch, remote build) into a Kubernetes CRD + operator async chain, and reuse an EXISTING operator task contract instead of inventing a parallel goroutine worker. Covers the full migration loop — FIRST decide whether any middle/topology layer (e.g. a MultiCluster dispatcher CRD) is needed at all: if the new task needs no cluster selection and its credentials/callback/storage all live in one cluster, submit the innermost single-cluster CRD directly to the ALREADY-DEPLOYED operator ("不要增加 operator，部署很麻烦") and reuse only the async CONTRACT (placeholder record + job_id + status poll + callback), not the topology; then mirror the contract by adding only a new mode/init-chain; add spec/status fields as a typed passthrough struct and regenerate BOTH CRDs (sync/embed step must run LAST — controller-gen output order is nondeterministic); when swapping the upstream CRD type, re-check GVR + spec shape + flat-vs-nested status path and update every read AND write accessor; make every failure branch callback with the container's termination-log reason; normalize the status vocabulary at one choke point; stop hardcoding cross-service facts (registry host, callback DNS, credentials) inside the operator; express boolean flags by name instead of double negation; and guard against repo_type/business-label clobbering in a shared callback. Use when a request "hangs / blocks / 一直卡住" on registry or storage I/O, when someone says "改成异步的构建任务 / 放到构建任务那边 / 真正进 CRD operator 链路", when what they really want is "直接在当前集群拉个 job 跑 / 不要增加 operator", when a submitted job stays pending forever, when a task succeeded but the UI never updates, when an operator task fails with only "init container X failed" and no reason, or when an image is pushed to one address while the DB records another. Also covers replacing the bare execution Pod with a one-shot k8s Job (backoffLimit 0 + ttlSecondsAfterFinished + resources/nodeSelector defaults) so finished runs self-clean, with recycling split by outcome (success → delete the CR and cascade; failure → keep the CR for triage), and correcting the common false assumption that the business service needs ServiceAccount RBAC when it actually talks to the cluster through a Rancher API token proxy.
agent_created: true
---

# 把阻塞任务迁进 CRD / Operator 异步链路

## 触发场景

- 某个 HTTP 接口在请求内跑 `skopeo copy` / `docker pull` / 大文件同步，Harbor/S3 不可达时**阻塞到超时**。
- 有人已经用 `go func()` 草草异步化过一轮 —— 不用 k8s，看不到任务、不能重试、与平台的构建/部署链路是两套。
- 用户原话：「改成异步的构建任务」「放到构建任务那边」「真正进 CRD/operator 链路」。

## 第 -1 步（先做这一步）：确认这一层中间件**是否必要**

在扒契约之前先问一句：**把中间那一层删掉，哪个字段会没人填？** 答案是"没有"就删掉它。

真实教训：导镜像复用了构建链路自带的 `MultiClusterXxxJob`（多集群选点层），理由只是"和构建保持一致"。但该任务的 pushSecret、回调 DNS、目标 Harbor **全在中心集群** —— 多集群层做的事情只是「挑一个集群 → 在目标集群再建一个同样的 Job」。零收益，却换来：多部署一套 operator、多登记一份 CRD、`main.go` 与 `kustomization` 必须成对开关（一次疏忽就是"提交成功但界面永远不动"），以及一次上线要重建**两个** operator。用户的原话是「不要增加 operator，部署很麻烦」。

正确做法：**只复用异步契约（占位记录 + job_id + 轮询 + 回调），不复用调度拓扑** —— 直接创建最内层的单集群 CRD，由**已部署**的 operator 消费。

```
✗ 业务服务 → MultiClusterXxxJob → mc-operator 选集群 → XxxJob → operator → Pod
✓ 业务服务 → XxxJob（中心集群，spec 平铺） → operator（已部署） → Pod
```

判定清单：

| 问题 | 若"否" |
|---|---|
| 任务真的需要选集群/选地域吗？ | 删掉中间层 |
| 凭据 Secret、回调地址、目标存储都在中心集群吗？ | 删掉中间层 |
| 中间层会改写 spec，而不只是透传吗？ | 保留（它确实在做转换） |

**换掉上游对象类型后必须重新确认的三件事**（漏一处就是"任务提交成功但状态永远不动"）：

1. **GVR**（`Resource` 从 `multiclusterxxx` 变 `xxx`）；
2. **spec 形状**（原来嵌在 `spec.imageBuildJobSpec` 里，现在是顶层的 `spec`）；
3. **status 路径**（原来嵌套 `status.buildJobStatus.phase`，现在平铺 `status.phase`）——**读状态、patch 重试、查实时 phase 通常分散在三个函数里，必须 grep 出全部存取点（读 + 写）一起改。**

### 决定删掉中间层之后：把注册注释掉 ≠ 移除（别停在半路）

只把 `main.go` 里的 Reconciler 注册注释掉、CRD 不登记，会留下两处**持续注入假 diff** 的半死引用：

1. **类型引用**：中间层的 `spec`/`status` 常是对内层 CRD 类型的 **Go 类型引用**（跨模块 import），`controller-gen` 会**内联展开**进中间层的 CRD schema —— 内层每加一个字段，中间层的 `bases/*.yaml` 与 `zz_generated.deepcopy.go` 就跟着长（实测：+50 行 / +92 行）。看 diff 像"有人在改这条已废弃的链路"。
2. **RBAC marker**：死控制器文件里的 `+kubebuilder:rbac:...resources=<废弃资源>` 仍在，会一直往 `config/rbac/role.yaml`、`dist/rbac.yaml`、启动权限自检的内嵌清单里塞谁都用不到的权限。

**收尾要一起做**：删 types + 控制器 + `config/crd/bases/<废弃>.yaml`，去掉 `register.go` 的 scheme 注册与 `kustomization.yaml` 的注释条目，重生成全部产物，用 `grep -c <废弃资源名>` 在**每一份**产物上核到 0。

副作用核验：删 RBAC 权限**不影响**启动时的 `CHECK_RBAC` 自检（自检是拿内嵌清单逐条问 `SelfSubjectAccessReview`「我有没有这条」，清单变短只是少问几条）；线上 ClusterRole 里多留的规则是惰性的，不重建也不报错。

## 第 0 步：确认目标链路是活的

**「代码存在」≠「控制器在跑」。** 复用前必须检查：

```bash
grep -n "Reconciler{" <operator>/cmd/main.go            # 是否整段被注释
cat <operator>/config/crd/kustomization.yaml            # CRD 是否被注释掉
```

被注释掉时表现为「提交成功但永远 pending」。**注意：不要因为"它被注释掉了"就立刻去打开它 —— 先回到第 -1 步判断你是否真的需要它。** 若确实需要，启用它属于本次改造的一部分（改 `main.go` 注册 + kustomization 登记 + 重建镜像），两者必须成对。相关排障见 skill `kubebuilder-crd-registration-guard`。

## 第 1 步：扒出现有契约，逐字复用

典型契约（以镜像构建为例）：

```
业务服务  提交 MultiClusterXxxJob（ns = operator 命名空间）+ 写业务占位记录（status=doing + job_id）+ 立即返回 task_id
多集群层  选集群 → 在目标集群创建 XxxJob
operator  建 Pod（init 链）→ 轮询 Pod → 写 status.phase/message/产物 + POST callback
业务服务  HandleCallback 回写业务记录终态
前端      轮询 GET /xxx/status/:taskID 直到终态
```

复制这四条边界（CRD 名/命名空间/GVR、callback URL 与 payload 字段、status 字段名、job_id = CRD 名 = 业务记录的外键），**不要新造一套**。差别只应落在「承载体」上：

| 原任务 | 新任务 | 差别 |
|---|---|---|
| kaniko 编译 Dockerfile | skopeo copy 搬已有镜像 | Pod init 链 |
| docker pull | S3→NFS 同步 | Pod init 链 |

## 第 2 步：新增一个 mode，而不是新增一个 CRD

在 spec 里加 `buildMode: "<new_mode>"`（或等价判别字段），operator 侧只有一个分发点：

```go
func (r *XxxReconciler) buildJobPod(job *Xxx) (*corev1.Pod, error) {
    if isImportMode(&job.Spec) { return r.buildImportPod(job) }
    return r.buildKanikoPod(job)
}
```

新增模式的 init 链放在**独立文件**（如 `xxx_pod_import.go`），与原链并列 —— 两条链的容器名、脚本、开关都不同，混在一个函数里必然失配。

## 第 3 步：spec/status 加字段 —— typed 透传的两个后果

若中间层是 `type MCJobSpec struct { JobSpec apiv1.JobSpec }`（**typed，非 RawExtension**），同一份字段结构会被**内联展开**进第二份 CRD yaml。因此：

1. 只改 `api/v1/*_types.go` 不够 —— 必须重新生成，且**两份** CRD 都要：
   ```bash
   make manifests        # controller-gen → config/crd/bases（两个仓各跑）
   make build-crds       # dist/crds.yaml + go:embed 自举副本
   make build-installer  # dist/install.yaml
   ```
2. **禁手改生成的 yaml**，否则与下一次生成失配。
3. 若仓库有 `internal/crdcheck` 类的守卫测试，务必先跑它 —— 它会抓出 `dist/*.yaml` 与内嵌副本未同步。
4. **`hack/sync-crd-manifests.sh`（把 base 搬进 `go:embed` 内嵌目录）必须固定为流水线的最后一步。** `controller-gen` 对 `map[string]...` 型属性（如一组限流字段 `request1m/5m/10m/1h`）**输出顺序不确定** —— 同一秒跑两次即可得到不同顺序，**字节数完全相同**。若在 `make build-crds` 之后又跑了会重新生成 bases 的目标（如 `build-installer`），就会出现「base 被重写、内嵌副本还是上一版顺序」→ 守卫红，而且肉眼几乎看不出来（大小一致、只差顺序）。
5. **守卫红了先别急着改代码 —— 先确认是不是本次引入的**：
   ```bash
   git show HEAD:./<base>.yaml | wc -c    # 与内嵌副本对比字节数/内容
   ```
   真实案例：某仓内嵌副本在 HEAD 上就少了一整块（129170 vs 130457 字节），即守卫本来就是红的，属于历史漂移 —— 重跑 sync 即可，不要去找"自己改坏了什么"。

**设计字段时连带检查**：目标地址、凭据 Secret、开关默认值是否都显式传递（见第 5 步）。

## 第 4 步：产物与失败原因都要主动写 termination-log

容器与 operator 之间默认只有一条通道：`/dev/termination-log` → `status.initContainerStatuses[*].state.terminated.message`。

- **产物**（digest/构建结果）：`--digestfile=/dev/termination-log`（kaniko 是 `--digest-file`，**skopeo 无连字符**，容易照抄错）。
- **错误**：把命令用 shell 包一层，失败时把 stderr 尾部写进同一文件：
  ```sh
  set +e
  OUT=$(cmd 2>&1); RC=$?
  [ $RC -ne 0 ] && printf '%s' "$OUT" | tail -c 900 > /dev/termination-log
  exit $RC
  ```
- **一个容器只有一个 termination-log** → 需要两个产物（digest + 架构）就拆两个 init 容器。
- 读取侧必须跟着写入方一起改容器名：`extractDigestFromPod` 只认 `kaniko`，换成 `skopeo-copy` 后会**静默返回空**。

## 第 5 步：不要在被复用的链路里硬编码跨服务事实

这是最容易踩的一类。逐个检查：

| 事实 | 反例 | 正确做法 |
|---|---|---|
| 目标 registry | operator 内 `const harborRegistry = "harbor.emgai.local"`（无端口），而业务侧用配置里的 `192.168.0.135:9097` | spec 加 `harborRegistry` 由业务侧透传；operator 侧 `spec > env > 常量` 兜底 |
| callback 地址 | 默认 `http://svc.中心ns.svc`，但子 Job 被下发到**目标集群** → 域名解析不到 → 回调静默丢失 | 候选集群为空时**默认中心集群**；跨集群必须显式配 `MODEL_SERVICE_CALLBACK_HOST` |
| 凭据 Secret | Secret 只在中心集群建，子 Job 在目标集群跑 → Pod `CreateContainerConfigError` | 同上（落在同一集群）；真要多集群就随任务复制 Secret |
| 开关默认值 | `enableSecurityScan/enableSign/enableNydus` 在提交侧默认 `true`；新任务照抄 → 去跑 trivy(等 10min)/cosign(缺 key)/nydusify(缺镜像) | 新任务**显式置 false** |
| 凭据内容 | `fmt.Sprintf` 手拼 docker config.json → 密码含 `"`/`\` 就产出非法 JSON | `json.Marshal` |

### 布尔标志：禁止"再取一次反"表达语义

```go
// ✗ 双重否定：调用处 !tlsVerifyDisabled(v)。语义翻过来了 —— 传 false（本意"不校验"）反而开启校验，
//    内网 http registry 直接报 "server gave HTTP response to HTTPS client"
fmt.Sprintf("--src-tls-verify=%t", !tlsVerifyDisabled(job.Spec.SourceTLSVerify))

// ✓ 命名直表最终语义（true = 校验），nil 的默认值写在函数里 + 注释说明为什么
func sourceTLSVerifyEnabled(v *bool) bool { return v != nil && *v }
fmt.Sprintf("--src-tls-verify=%t", sourceTLSVerifyEnabled(job.Spec.SourceTLSVerify))
```

**教训：布尔语义必须靠命名表达，不要靠取反表达。** 这类 bug 写单测时第一次就会红（断言脚本里必须出现 `'--src-tls-verify=false'`），**红的时候先怀疑是真 bug，而不是测试写错了**。

## 第 6 步：失败必须回调，且带原因

**终态写库与通知是两个动作，必须成对出现。** 只写终态不回调 → 上层永远停在 `running`，前端表现为「一直转圈到超时」而不是「报错」。

```go
// ✓ 终态收尾唯一出口：同步回调（调用方必须知道结果，才能决定「删对象还是重试」），
//   是否已送达记进 annotation，避免 watch 每次事件都重发；未送达就 requeue 重试。
func (r *Rec) finalizeTerminal(ctx context.Context, job *Xxx) (ctrl.Result, error) {
    if job.Annotations[callbackSentAnnotation] != "true" {
        if err := r.postCallback(job); err != nil {
            return ctrl.Result{RequeueAfter: 30 * time.Second}, nil // 必须重试
        }
        if err := r.markCallbackSent(ctx, job); err != nil {       // metadata patch，别用 Update
            return ctrl.Result{RequeueAfter: 30 * time.Second}, nil
        }
    }
    if job.Status.Phase == "succeeded" {
        return ctrl.Result{}, r.Delete(ctx, job) // 成功：删 CR 级联回收执行链
    }
    return ctrl.Result{}, nil                    // 失败：留 CR 供排查（见第 9 步）
}

func (r *Rec) markFailedAndCallback(ctx context.Context, job *Xxx, msg string) (ctrl.Result, error) {
    _ = r.updateJobStatus(ctx, job, "failed", msg, job.Status.PodName)
    return r.finalizeTerminal(ctx, job)
}
```

⚠️ `go r.callback(job)` 式的 fire-and-forget 有两宗罪：① 调用方无从知道是否送达，因此无法决定"删对象还是重试"；② 进程退出时在途 HTTP 请求被直接掐掉，上层永远停在「进行中」，而日志里看起来一切正常。**凡是要驱动状态机的通知，都要同步发并带返回值。**

清点**所有**失败出口：Pod/Job 失败、执行体消失、超时、创建执行体失败、建 spec 失败。每个出口都要走它。

同时把失败容器的 termination-log 内容拼进 `status.message`，并让 callback body 带上 `message` —— 否则前端只能显示 `failed`，用户还是不知道原因。

## 第 7 步：状态词表只能有一处归一化

operator 的 phase 是 `pending/running/succeeded/failed`，前端词表是 `building/importing/available/failed`。**原样透传 = 列表里出现裸英文 `succeeded`。**

```go
func jobPhaseNormalize(phase, runningLabel string) string {
    switch phase {
    case "succeeded", "success", "available": return "available"
    case "failed", "error":                 return "failed"
    case "running", "pending", "building", "importing", "": return runningLabel
    }
    return phase
}
```

提交侧写 `runningLabel`，回调侧按业务类型选 `importing`/`building`，查询侧也过一遍 —— 三处共用同一个函数。

## 第 8 步：共用回调禁写死业务标签

构建与导入共用 `/build/callback` 时，`updateMap["repo_type"] = "built"` 这类硬编码会让导入的镜像被标成"构建产物"，**按 repo_type 过滤时凭空消失**（DB 里看起来完全正常）。

改法：沿用业务记录里已有的值，空值才兜底；并据此决定状态动词。

## 第 9 步：执行载体用一次性 Job，不要用裸 Pod

裸 Pod 只有 `restartPolicy: Never`，**没有 TTL** —— "用完即走"于是变成必须由 operator 恰好在线才能满足的条件：成功路径删了、失败路径忘了删、operator 崩溃窗口内跑完的 Pod 永远没人删。更隐蔽的是"Pod 消失"常被当成失败信号，一次正常回收反而误报失败。

```go
kjob := &batchv1.Job{
    ObjectMeta: metav1.ObjectMeta{Name: jobName, Namespace: job.Namespace, Labels: labels},
    Spec: batchv1.JobSpec{
        BackoffLimit:            int32Ptr(0),              // 一次性：不自动重试（重试只重复推坏镜像并掩盖首次报错）
        TTLSecondsAfterFinished: fallbackTTL(spec, 86400), // 兜底，不是清理策略（见下）
        ActiveDeadlineSeconds:   deadline,                 // operator 掉线时不会无限期占着节点
        Template: corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Labels: labels}, Spec: podSpec},
    },
}
```

要点：

1. **包一层即可，不要重写 Pod 构造**：用 `pod.Name` 当 Job 名（可预测、便于按名排查），`pod.OwnerReferences = nil`（Pod template 里带 ownerReference 无意义且会被 Job 控制器覆盖），init 链 / 卷 / `restartPolicy` 原样进 `template`。
2. **Pod 名不可预测**（Job 会加随机后缀）→ 定位 Pod 必须靠 label（如 `imagebuildjob-name=<CR 名>` = template labels），不能拼名字。
3. **终态一律以 Job 判定**，Pod 只用于读 termination-log。判定顺序反了就会出现「TTL 正常回收 → 误报失败」。**并且产物缺失只能降级、不能翻转结论**：`Job.Status.Succeeded` 是不可变信号，Pod 被回收时 `image_digest` 留空 + `status.message` 写清原因、phase 仍是 `succeeded` —— 任务确实成功了（产物已在目标 registry），报 failed 会让调用方白重做一遍。**"读产物"和"下结论"绑在同一个对象上，任何外部清理都会变成业务误判。**
4. `Owns(&batchv1.Job{})` 要一起加，否则只能等轮询周期，TTL 的保留窗口会被轮询白白吃掉。
5. **回收策略按"是否还需要现场"分叉，且两条生命周期不得互相等待**：
   - 成功 = **① 读到产物后同一轮 reconcile 里直接删执行载体 Job**（前景级联 Pod）→ ② 回调送达后再删 CR。业务 DB 已有终态记录，前端查询不依赖 CR。
     ⛔ 不要把 ① 挂在 ② 后面（"回调送达 → 删 CR 级联回收"），那会让**回调重试**成为整个回收链的阻塞条件：回调重试是必须的（否则上层永远停在"进行中"），于是对端不可达期间，一个**已经跑完的一次性 Job** 会一直挂在集群里，直到 24h 兜底 TTL 才消失（用户看到的就是 Rancher 上一个 `Active` / `Succeeded 1` 的任务）。载体删除只依赖"产物是否已读走"，不依赖任何网络投递；删不掉时再把它的 TTL 收紧成一个短窗口兜底。
   - 失败 = 留 CR（`status.message` 带原因）+ 主动收紧 Job 的 TTL，留出人工排查窗口。
6. **删除必须显式指定传播策略**：非托管 Job 的默认删除策略是 `orphanDependents`（k8s 文档明示），删了 Job 可能留下 Pod。抽一个 `foregroundDeleteOptions() = client.PropagationPolicy(metav1.DeletePropagationForeground)`，所有删 CR / 删 Job 的地方都带上，与 k8s 自己的 TTL 控制器保持同一语义。
7. **给执行体默认资源限额与落点**：构建/搬运是突发型重负载，不设限会与同节点业务抢 CPU/内存，而故障会被归因为「平台偶尔变慢」。默认值只放 operator 一处，上层只透传 nodeSelector，别在两处各写一份默认值。
8. 单测断言：`backoffLimit == 0`、TTL 默认/覆盖/负数归零、ownerRef 指向 CR、template 无 ownerRef、label 可反查、以及 Job condition `JobFailed`（ActiveDeadline 超时只置 condition，`status.failed` 可能仍为 0）也要判失败。

### 回收权不在你手里：TTL 到底该写多少

**先问"谁在回收"，再问"该留多久"。** 删 Job 的是 kube-controller-manager 里的 TTL-after-finished 控制器，**与你的 operator 无关**：计时从 Job 的 status condition 变 `Complete`/`Failed` 起算，到期用 `DeletePropagationForeground` 级联删 Job + Pod（源码 `pkg/controller/ttlafterfinished/ttlafterfinished_controller.go`）。**operator 掉线期间它照常到期。** 所以：

- **TTL 值必须显著长于 operator 的最大可信离线窗口（小时级）**。按「watch 触发的 reconcile 是秒级」推算出来的 600s，恰好等于一次 operator 滚动升级 —— 于是 operator 回到岗位时执行载体已经不存在，任何"读产物"的逻辑都会掉进空对象分支。
- **"成功后马上回收"不能靠 `ttlSecondsAfterFinished: 0`**：Job 一 Complete 就被 k8s 删，而 operator 是异步的，下一轮就会看到「Job 不存在」→ 保守判失败。**回收权交给外部控制器，就等于放弃"先读产物、再下结论"的顺序保证。** 正确做法是 **operator 自己删**，且删除发生在「本轮已读到产物」之后（顺序由自己保证）；删不动时再 patch TTL 收紧成短窗口（如 `succeededTTLSeconds = 300`）兜底。
- **分治三个值**，别用一个数同时服务三种诉求：
  | 用途 | 取值量级 | 谁来设 |
  |---|---|---|
  | operator 读到产物 | 秒 ~ 分钟 | 由"operator 自己删"保证，不靠 TTL |
  | 人排查失败现场 | 小时 ~ 天 | 失败时 operator 主动 patch 收紧（k8s 允许 Job 结束后改该字段） |
  | operator 彻底失能的兜底 | 天级 | 创建时写入，**这只是保险，不是清理策略** |
- 完成态 Pod 仍在占节点磁盘（`emptyDir` 没有 `sizeLimit` 时尤其明显）→ 长 TTL 不是免费的，"留现场"和"省资源"要分开算账。

## 提交侧的同步段应该只剩「毫秒级操作」

```
规范化引用 → EnsureProject(REST，快速失败) → 建 Robot/Secret → 提交 CRD → 写占位记录 → 返回 task_id
```

真正耗时的搬运/构建全部在 pod 里。`EnsureProject` 这类 REST 调用是必须保留的同步前置（否则 pod push 必失败），它与「会阻塞几十分钟的 skopeo copy」性质不同 —— 靠客户端超时兜底即可。

### 同步段里的第三方 REST 调用，失败必须分层（否则第一次上生产就误导人）

这段代码往往是**首次在真实环境被执行**的（旧同步实现里根本没跑到），所以它的错误文案要按最坏情况写。真实案例：`EnsureProject` 返回
`status=401 UNAUTHORIZED`，用户看到的却是「create project failed」——因为「查询就被拒」和「项目不存在」走了同一条路，于是继续 POST，真实原因（**凭据**）被后来那一步的错掩盖，排查方向直接偏到「权限/接口」。

规则：

1. **上游错误别丢**。`if err == nil && len(list) > 0` 这种写法把「查询失败」当成「查不到」——查询阶段的**认证类**失败要直接返回，不要再往下走。
2. **在客户端出口一处贴分类标签**，不是各调用点各判一次（否则新增一个 API 就漏一次）：`errors.As(*APIError)` → 401 = 凭据、403 = 权限，用 `%w` 包成哨兵，调用方才能 `errors.Is` 分支。
3. **401 与 403 是两个完全不同的动作**：认证类 → 改配置；权限类 → 换账号/预建资源。混成一句「unauthorized」等于没给信息。
4. 消息里放**定位事实**（host / 资源名 / **用了哪个账号**）+ **该动哪个开关**（env 变量名），但**绝不放口令** —— 它会回到前端用户眼前。
5. 无法归类的失败（5xx/超时）**原样带出底层原因**，不硬塞进上面两类。

## 第 10 步：把"卡在哪一步"做成结构化契约（进度不是装饰）

异步任务的中间态天生是黑盒：`creating` 可能只持续 20 秒，也可能永远不动。**只给一个状态词，等于把"慢"和"死"都留给用户肉眼区分** —— 他们只能去 `describe pod`。

契约（与 `status.message` 并行，不是替代）：

```json
{"stage":"creating","status":"in_progress","detail":"operator_status=Creating, pods=2; pod issues -> …",
 "progress":{"phase":"init_container","step_index":1,"step_total":4,"step_name":"拉取镜像 / 初始化容器（1/2 skopeo-copy）","blocked":false,"detail":"pod es-x container skopeo-copy: ContainerCreating (image=harbor…/vllm-openai:v1)"}}
```

要点：

1. **人读文本与机读进度分开**：`detail` 是自由文本（含 k8s 原文），`progress` 只放 UI 能直接用的字段。两者**同源、同一次观测产出**，避免"文案说第 3 步、进度条画第 1 步"。
2. **步骤数固定，别随对象变化**。分母随 pod 里的 init 容器个数变，会出现「1/2 → 1/3」这种看起来像**倒退**的画面。固定 4 步（等待调度 → 拉取镜像/初始化容器 → 拉起业务容器 → 等待就绪检查）对用户稳定。
3. **正常中间态也要报**，不能只报错误。只报错误 = 正常的慢也变成"看不出来"。
4. **无法判定时给 `nil`，不要编造步骤号或百分比**。查不到工作负载（集群 client 失败 / 没绑集群）就整块不填 —— 前端据此渲染不确定态动画。编一个"第 2 步"会让用户去排查一个不存在的问题。
5. **`blocked` 与步骤号并存**：被硬错误卡住时步骤号仍代表"卡在第几步"（如 `ImagePullBackOff` 就卡在"拉起业务容器"），但必须把 `blocked=true` + 原文一起给出。
6. **detail 里必带定位事实**：容器名 + **镜像名** + k8s 原文。用户问的"是不是拉错仓库了"必须能在卡片上直接读到答案，而不是再让他们去 describe。
7. **阶段转移时清空上一阶段的 progress**（否则 `running` 行还挂着 `creating` 的 2/4，看起来像没跑完）。
8. 前端：折叠态只显示"现在哪一步"（`step_name`）+ 定值进度条；**详情/原文/错误一律放展开态**。`progress` 缺失 → 不确定态滑动条，**不画假百分比**。
9. 单测（纯函数，喂 `[]corev1.Pod` 即可覆盖）：未调度 → 第 0 步且 `blocked`；`PodInitializing` → 命中当前 init 容器并带 `n/N 容器名`；`ImagePullBackOff` → `blocked` + 镜像名；多副本时**必须按未就绪的那个报**（head 就绪不代表 worker 没卡）；`probed=false` → `nil`。
   ⛔ 断言要落在**产出串**上（`message` JSON 里有 `progress`），而不是只断言推导函数 —— 否则会出现"函数对、链路没接"的假绿。

## 验证清单

| 项 | 命令/断言 |
|---|---|
| 编译 | `go build ./...`（业务服务 + 改动过的每个 operator） |
| 单测 | registry 优先级、源引用组装、**init 链组成**（新任务不得出现 kaniko/init-dockerfile）、脚本关键参数（含 TLS 开关的**正向**断言）、digest/arch 提取 |
| 上游对象类型 | 断言 GVR 指向目标 CRD + spec **平铺**（不得再出现 `xxxJobSpec` / 中间层的包装字段）——防止有人"顺手"改回多层链路 |
| 进度契约 | 单元测试喂构造 pod：未调度 / init n/N / `ImagePullBackOff` / 未就绪 / 多副本有一个卡住 / `probed=false`；并断言**产出 JSON 带 progress**（不是只测推导函数） |
| 回收时序 | 用 fake client 跑真 `Reconcile`（有 status 子资源时记得 `WithStatusSubresource`，否则 `Status().Update` 报 `not found`、探针静默无效）：成功 ⇒ Job 与 CR 都消失；`Active` ⇒ Job 不得被删 |
| RED 检查 | 临时删掉「新容器名分支」/「spec 优先」/「把布尔语义还原成双重否定」→ 单测必须失败，还原后通过（证明守卫有效） |
| CRD 守卫 | `go test ./internal/crdcheck/`（抓 dist/embed 未同步；红了先 `git show HEAD:` 确认是否历史漂移） |
| 前端 | `vue-tsc --noEmit` + `vite build` + 相关 vitest（状态标签映射要覆盖新动词） |
| 格式化 | `gofmt -l <改动文件>` 必须无输出 |

## 别忘的部署动作

**原则：能少部署一个组件就少部署一个。** 上线成本是这次改造最容易被忽略的"功能需求"。

1. 重建部署**改动过的每个 operator**（含刚启用的 controller）。若按第 -1 步删掉了中间层，那就**只有最内层那一个**需要重建，另一套保持原样。
2. CRD 更新：operator 自举（重启即生效）或 `kubectl apply --server-side --force-conflicts -f dist/crds.yaml`。
3. 重建部署业务服务。
4. env 核对：目标地址、可选 registry 覆盖、callback host —— **以及第三方（Harbor / 对象存储 / 私有 registry）的账号与口令**。只配 URL 不配账号时，客户端会静默回落到配置文件/镜像内的默认账号，表现为接口 `401`（本例 `EnsureProject` 就是被这一步拦住的）。核对方式不要读 Secret：业务服务启动时通常会打印一份**打码**配置，从日志里看生效的 `url`/`username` 即可。
5. **RBAC 最容易漏，但先确认业务服务到底有没有 ServiceAccount**：
   - 业务服务用 **in-cluster SA** → 需要 `create secrets` + `create <crds>`；换了 CRD 资源名（`multiclusterxxx` → `xxx`）后必须补权限，否则"提交就 403"。
   - 业务服务走 **Rancher API Token 代理**（`Host = <rancher>/k8s/clusters/<id>` + `BearerToken`，本项目的 model-service 就是这样）→ **根本不存在 SA / ClusterRole 对象**，权限来自 token 所属的 Rancher 账号 —— 此时"补 RBAC"是伪任务，别去 patch 一个不存在的 ClusterRole。核实方式：
     ```bash
     kubectl -n <ns> get deploy <svc> -o jsonpath='{.spec.template.spec.serviceAccountName}{"\n"}'
     kubectl get clusterrolebinding -o json | jq -r '.items[] | select(.subjects[]?.name | test("<svc>|default")) | .metadata.name'
     ```
   - operator 侧：**只有 Role 内容真的变了才需要覆盖**。`batch/jobs` 这类权限很可能早已被其它 controller 的 marker 覆盖 —— 重新生成后看 `git status`：`config/rbac/role.yaml` 没出现就说明无需 apply（有 `internal/crdcheck` 之类的守卫更好，它会把漂移直接判红）。

## 交付时要一并产出的东西

- 一份「坑点教训」文档：每条含 **现象 / 根因 / 证据(file:line) / 修法 / 教训**（表格化），加改动清单 + 部署清单 + 验证证据表。
- 一张端到端时序图（用 `archify` skill 的 `sequence` 模式）：提交段 / 异步段 / 回调轮询段三段着色，卡片里写清"为什么不再阻塞""为什么复用契约""失败如何可见"。
- 已知的**既有失败**要明确标注为"与本次改动无关"并给出证明（`git diff --stat` 未触碰相关文件），不要含糊掩盖。
- **新增测试文件要立刻留痕（提交或备份）**：这类文件通常还是未跟踪状态，工作区一旦被外部清理就无 git 记录可恢复，"改了 11 例测试全绿"的结论会当场失效。另：**同一个文件的多处修改必须串行提交**——并行发起的多个 Edit 打同一文件时，其中一个会被静默覆盖（工具仍报 success），改完务必 grep 复核落点。
