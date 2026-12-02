---
name: k8s-pod-unschedulable-and-status-stall-triage
description: 排障「部署的 pod 永久 Pending（node affinity/selector 不匹配）」与「前端状态卡片一直停在『已下发配置/CRD 已创建』不推进」。定位 nodeSelector 要求 vs 节点实际标签的差集、GFD 缺失、operator 未回填 Status 导致的同步盲区。用于 emgai（model-service / node-service / enova-operator），也适用于任何「调度器要求标签但无人打标」的 K8s 平台。
agent_created: true
---

# Pod 不调度 + 前端状态停滞排障

## 背景链路（先读懂再动手）

部署 pod 的 `nodeSelector` 不是凭空来的，是部署请求构造期算出来的：

- `model-service/internal/apiserver/service/utils/deploy/deploy.go` → `getClustersByClusterID`
- host_rent 分支（node_instance 表）**无条件**写入三项要求：
  1. `whaleflux.com/rent.organization=<orgID>`
  2. `nvidia.com/gpu.product=<GPUType>`（NVIDIA 前缀）或 `node.kubernetes.io/npu.chip.name`（Ascend，值剥离 `Ascend-` 前缀）
  3. 请求自带的 NodeLabels（卡池 `gpu-pool=<池名>` 等）

这些标签的**打标方**分散在两处，且历史上不完整：

| 标签 | 谁打 | 入口 |
| --- | --- | --- |
| `rent.organization` / `rent.flag` / `rent.owner` / `rent.instance` | node-service 租赁分配 | `node_instance.go` Allocate 内 Host.Patch |
| `gpu-pool=<池名>` | node-service 卡池保存 | `node_gpu_pool.go` SetNodeInstanceGpuPool |
| `nvidia.com/gpu.product` | **NVIDIA GFD**（平台从不打） | 外部组件，新纳管集群常缺 |

> 关键结论：只要集群没装 GFD 且平台没补打 `gpu.product`，host_rent 路径部署**必然** Pending。这不是偶发，是设计缺口。

## 排障决策树（按序执行）

1. **取差集**（不要猜）：
   ```bash
   kubectl -n <ns> get pod <pod> -o jsonpath='{.spec.nodeSelector}'; echo
   kubectl get node <节点> --show-labels | tr ',' '\n' | grep -E 'rent|gpu|whaleflux|nvidia|npu'
   ```
   pod 要求的每一项都必须能在节点标签里找到同值。差什么就是根因。
2. **补打解锁**（临时）：`kubectl label node <节点> <缺失键>=<pod 要求的值>`。
3. **永久修法**：让平台在纳管/打池时补齐，而不是依赖外部 GFD —— 见「修复要点」。
4. 若标签齐了仍 Pending：看 `kubectl describe pod` Events，转资源不足 / 污点 / PVC 方向（本 skill 不覆盖）。

## 状态卡片停滞（前端停在「已下发配置」）

「已下发配置」是部署瞬间写入的 `crd_created` 静态文案；后续推进靠同步 daemon。停住 ≠ 部署正常，通常是**同步器读不到 pod**。

1. **先确认日志看对了进程**：entrypoint 默认在同一容器里同时跑 `server` 与 `daemon` 两个进程（`model-service/entrypoint.sh`）。若部署覆盖了 command，可能只有 server。查 daemon 是否活着、日志是否被 tail 窗口挤掉（加大 `--tail`）。
2. **目标集群来源三级回退**（`mcesTargetClusterIDs`，pod_blocker.go）：
   - Status.ClustersResourceGroup（operator 回填，**operator 崩了就没了**）
   - Spec.BondClustersAndResourceGroup（split 模式写入，**single 模式为 nil**）
   - Spec.CandidateClusterSpec.ClusterIds（single 模式唯一来源）
   三级全空 → 扫描 0 集群 → `probed=false` → 不上报 → 用户完全无感。
3. **RBAC 崩溃的次生故障**：operator 缺权限 → cache 无法 sync → 不回填任何 Status → 上面第 1 级空 → 状态链整体失明。**先修 operator 权限，再判状态同步**。

## 踩坑记录

- `ErrImagePull` 不等于镜像不存在：裸 `kubectl run` 的 pod **不继承** deployment 的 `imagePullSecrets`，私仓（SWR 等）必 401；`imagePullPolicy: IfNotPresent` 救不了鉴权。排障时优先走「本地仓库渲染清单直接 apply」，不要用镜像内 dump pod。
- 同一节点上 manager pod 能起来（CrashLoop 说明镜像能拉）而 dump pod 拉不到 → 99% 是 imagePullSecrets 而非 registry 可达性。
- `wait --for=jsonpath=...=Succeeded` 超时不要立刻判「命令没实现」，先看 `kubectl get pod -o wide` 的 STATUS：ErrImagePull / ImagePullBackOff 才是真相。
- 状态停滞类问题**不要只看 API 进程日志**：同步逻辑在 daemon 进程里，两者 stdout 混在同一容器，tail 窗口容易漏。
- 容器报 `argument subparser: invalid choice: 'vllm'` 这类「命令名不认识」：十有八九是 **Command 与 Args 都带了命令名**，实际执行成 `vllm vllm serve`。命令只能由 `Command[]` 承载，参数列表首元素必须是子命令（如 `serve`）。改命令生成函数时要三个调用点一起核（补命令处、直投 args 处、兼容别名）。
- 修改 `ownedWorkloadPods` 这类函数时务必保留 `probed` 语义：**「没有 pod」与「读不到 pod」必须区分**，否则会把故障报成「一切正常」。

## 修复要点（已落地，可作同类参考）

- `node-service/.../node_gpu_pool.go`：卡池保存时按 `schedulingLabels(orgID, gpuType)` 一并补 `rent.organization` + `gpu.product`；GPU 型号取 `node_registered.gpu_type`（GFD 未装时的权威来源），取不到降级不动 `gpu.product`。纯函数 `schedulingLabels` 便于单测。
- `model-service/internal/handler/pod_blocker.go`：新增 `mcesTargetClusterIDs` 三级回退，single 模式在 operator 未就绪窗口内也能读到 pod 卡点。

## 关键文件

- `model-service/internal/apiserver/service/utils/deploy/deploy.go`（nodeSelector 生成）
- `model-service/internal/handler/pod_blocker.go`（pod 卡点探测 + 集群来源）
- `model-service/internal/handler/pod_progress.go`（进度/阶段文案）
- `model-service/entrypoint.sh`（server + daemon 双进程）
- `node-service/internal/apiserver/service/node/node_gpu_pool.go`（卡池 + 调度标签）
- `node-service/internal/apiserver/service/node/node_instance.go`（租赁分配打标）

## 验证纪律

- 改完跑：`go build ./...` + 对应包单测。
- 新测试先 RED 再 GREEN（临时注入缺陷确认能捕获），留痕后再还原。
