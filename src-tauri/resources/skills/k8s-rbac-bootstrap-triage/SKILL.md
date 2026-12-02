---
name: k8s-rbac-bootstrap-triage
description: emgai enova-operator 算力集群 RBAC 漂移排障与一次性过渡方案。当算力集群报 statefulsets/pods forbidden、PreflightPermissions N 项缺失、rbac-dump pod 拉不起镜像、ClusterRole 鸡生蛋自提权失败时使用。
---

# enova-operator 算力集群 RBAC 过渡排障

## 背景链路（先读懂再动手）

- operator 启动时 `EnsureRBAC`（internal/crdbootstrap/rbacapply.go）SSA 下发内嵌集群级 RBAC 自愈；但旧集群 ClusterRole 没有 rbac 写权限 → 自愈 Forbidden（鸡生蛋），**首次必须人工过渡一次**，此后永久自愈。
- ClusterRole 是集群级对象：重打镜像 / rollout restart / set-image 都不会更新它。缺 list/watch → informer cache 同步超时 → manager 退出，日志只指向 kind，真因完全不在链路上。
- `PreflightPermissions` fail-fast 退出时会把缺失清单打到 stderr，这是权威的「缺什么」列表。

## 排障决策树（按序执行）

1. **operator CrashLoop + 权限缺失 N 项** → 先确认是哪批对象缺失。缺的是 `statefulsets` 等业务权限 = ClusterRole 停在旧版。
2. **优先走「仓库渲染直投」，不要走镜像内 dump**：
   ```bash
   cd enova-operator && ./bin/kustomize build config/rbac-only > /tmp/rbac.yaml
   # 只挑漂移对象（通常只有 ClusterRole enova-operator-manager-role）：
   # namePrefix=enova-operator-，Binding 引角色名不变 ⇒ 只 apply ClusterRole 即可
   kubectl apply --server-side --force-conflicts -f <渲染出的 ClusterRole>
   ```
   然后 `kubectl -n enova-operator-system delete pod -l control-plane=controller-manager` 提速恢复。
3. **只有仓库不可达时才用 rbac-dump pod**（`--image=$IMG -- --dump-rbac`，dump 模式先于配置加载输出内嵌 RBAC，不连集群）。已知陷阱：
   - `$IMG` 必须从在跑 deployment 反查：`kubectl -n enova-operator-system get deploy -o jsonpath='{.items[0].spec.template.spec.containers[0].image}'`
   - **kubectl run 裸 pod 无 imagePullSecrets**：私仓（SWR 等）必 401。manager deployment 带凭证拉得到 ≠ 裸 pod 拉得到。ErrImagePull 时先 `kubectl describe pod` 看 events 确认 401 / manifest unknown / 网络三类。
   - `imagePullPolicy: IfNotPresent` 只解决「有缓存」，私仓鉴权问题必须补 `imagePullSecrets` 或钉节点用缓存。
   - 同节点 ≠ 有缓存：先用 `kubectl get pods -o wide` 确认 manager 与 dump pod 是否同节点、manager 是否 CrashLoop（容器能起 = 镜像在本地）。
4. **过渡完成后验证**：operator 日志出现 `RBAC 自愈完成` + 权限自检通过 + `starting manager`。

## 踩坑记录

- kubectl run 创建的 pod 不继承 deployment 的 imagePullSecrets（SWR 私仓 401 的根因）。
- `kubectl wait --for=jsonpath='{.status.phase}'=Succeeded` 超时不一定是拉取失败：容器起了但退出非 0 → phase=Failed 同样超时，必须先看 `describe`/`logs`。
- grep 的 BRE `\|` 交替在某些工具包装下会静默失灵返回 0 匹配 → 排障时用 `grep -E`，关键结论必须二次核实（曾因误报 0 险些把新文件判成旧文件）。
- 自愈集刻意不含 Namespace（安装期对象不漂移，且旧 ClusterRole 必无 namespaces patch 权限，只会刷 WARN）。

## 关键文件

- enova-operator/internal/crdbootstrap/rbacapply.go（EnsureRBAC / INSTALL_RBAC 开关）
- enova-operator/internal/crdbootstrap/manifests/rbac/rbac.yaml（内嵌权威清单，build-rbac 同步）
- enova-operator/config/rbac/role.yaml（controller-gen 产物，kustomize 渲染源）
- enova-operator/config/rbac-only/（纯 RBAC overlay，namespace/namePrefix 必须与 default 一致）
