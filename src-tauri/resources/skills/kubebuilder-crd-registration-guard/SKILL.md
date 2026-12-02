---
name: kubebuilder-crd-registration-guard
description: Diagnose and prevent the silent "no matches for kind ... it should be installed before calling Start" failure in kubebuilder/controller-runtime operators, where a Reconciler is enabled in cmd/main.go but its CRD is never registered in config/crd/kustomization.yaml and therefore never reaches the cluster. Also covers the permanent fix — in-process CRD self-bootstrap (go:embed + Server-Side Apply + wait for Established) so new clusters/businesses need no manual `kubectl apply` — plus the RBAC trap where dist/install.yaml's ClusterRole lacks apiextensions.k8s.io/customresourcedefinitions so bootstrap silently degrades to 403, the controller-gen marker placement gotcha, the non-deterministic `kubectl kustomize` output for CRD map fields, and an envtest integration test that proves RESTMapper can resolve the kinds. Additionally covers the **hard boundary that ClusterRole can NOT self-bootstrap** (API-server privilege-escalation prevention ⇒ needs `escalate` ⇒ equivalent to self-granting cluster-admin), the replacement mechanism — a **startup permission preflight using SelfSubjectAccessReview** driven by an embedded RBAC manifest (split severity: missing list/watch ⇒ refuse to start; other verbs ⇒ ERROR only; preflight failure itself ⇒ WARN) — and the deployment-side rules that CRD/ClusterRole are cluster-scoped so only `make deploy` updates them, that a `require-img` guard must **reject the placeholder value** (not just test for empty, because `IMG ?= controller:latest` makes an emptiness check vacuously true), and that guard tests must be **behaviour assertions** (actually exec `make`, check exit code) rather than string matches. Finally covers the image-tag workflow: swapping a tag must NOT go through the full `make deploy` (a Deployment is not cluster-scoped ⇒ it needs a lightweight `make set-image` that does `kubectl set image` and falls back to `rollout restart` when the image string is unchanged — i.e. a re-pushed same tag, where `set image` is a silent no-op), and the companion guard asserting that target never touches the regeneration chain (`build-installer` / `manifests` / `controller-gen` / `$(KUSTOMIZE)`) in either its recipe OR its prerequisites. Use when an operator logs that ERROR every 10s while the process stays alive, when a controller's CRD is missing from dist manifests, when CRDs/ClusterRole are still stale after redeploying the operator image, when adding a new controller to an operator repo, when someone asks "do I really have to apply the CRD/RBAC yaml by hand every time?", when asking "can the operator just fix its own RBAC at startup?", when someone asks "do I really have to run `make` just to change the image tag?", when `kubectl apply -f dist/rbac.yaml` reports `the path does not exist` on the deploy host, when a repo-root `.gitignore` `dist/` rule silently blocks adding newly built manifests, or when a CLI subcommand of the operator binary emits log noise on stdout before the payload (package `init()` loading config).
agent_created: true
---

# kubebuilder CRD 登记护栏

## 症状

operator 进程正常存活、leader 选举成功，但每 10s 刷一条：

```
ERROR controller-runtime.source.Kind  if kind is a CRD, it should be installed before calling Start
  {"kind": "Foo.bar.io", "error": "no matches for kind \"Foo\" in version \"bar.io/v1\""}
```

**关键陷阱：这不会让启动失败**（`SetupWithManager` 不会因为 kind 缺失而返回 error），所以问题可以长期潜伏。

## 根因链（按排查顺序）

排查时必须逐层确认，**只补 CRD 登记往往不够**：

| 层 | 检查点 | 典型事实 |
|---|---|---|
| L1 | `cmd/main.go` 是否无条件启用了该 Reconciler | 注意与 `//` 注释掉的对照组对比 —— 仓库里通常有一个「正确配对」的样板 |
| L2 | `config/crd/kustomization.yaml` 的 `resources` 是否登记了对应 base | 漏登记 ⇒ CRD 永不进 dist |
| L3 | 该 base YAML **本身是否合法** | 手写 CRD 的描述折叠行含 `: ` ⇒ `kustomize build` 报 `MalformedYAMLError`。**这才是它当初没被登记的真实原因**（一登记构建就失败） |
| L4 | `dist/install.yaml` 是否已重生成 | 落后 ⇒ CRD 少字段被 API server 结构化 schema **静默剪掉**；ClusterRole 少资源 ⇒ 403 |
| L5 | CRD 是否**真的 apply 进集群** | 重建镜像 / `rollout restart` **不会**带上 CRD（CRD 是**集群级**对象，不在 Deployment 里）。这是最常漏的一步 —— **彻底解法见下方「L5 的根治：启动自举」** |

## 修复动作

1. 在 `config/crd/kustomization.yaml` 的 `resources` 补登记。
2. 修掉非法 YAML（**禁止手写 CRD**，一律 `make manifests` 由 controller-gen 生成）。
3. 重生成 dist。⚠️ **若 `make build-installer` 含 `kustomize edit set image`，它会就地改写 `config/manager/kustomization.yaml`**（占位镜像被固化成具体值，随后被误提交）。改成只在管道里替换镜像行、工作区保持干净：
   ```make
   $(KUSTOMIZE) build config/default | sed -E 's|^([[:space:]]*image: )controller:latest$$|\1$(IMG)|' > dist/install.yaml
   ```
   （`IMG` 默认 `controller:latest` 时该表达式是恒等替换，产出与既有 dist 内容一致。）
   本机没有 kustomize 二进制时可用 `kubectl kustomize config/default` 代替，内容等价。

   > ⚠️ **别用逐字节 diff 判断 dist 是否最新**。`kubectl kustomize` 对 CRD 里 map 类型的字段
   > （例：某 CRD status 的 `requestStatistics` properties）**输出顺序不稳定**——实测同一仓
   > 连续两次生成就不同（仅属性顺序差异，语义相同）。逐字节 diff 会把「其实是最新的」误判成
   > 「没重生成」。判断口径用守卫测试（集合 / 规则集比对），或先按 key 排序再比。
4. **增补 CRD-only 产物**，让 CRD 能脱离镜像单独上线：
   ```make
   .PHONY: build-crds
   build-crds: manifests kustomize
   	mkdir -p dist
   	$(KUSTOMIZE) build config/crd > dist/crds.yaml
   ```
5. apply：
   ```sh
   kubectl apply --server-side -f <repo>/dist/crds.yaml
   ```
   `--server-side` 必加：CRD schema 很大，客户端 apply 把整份 last-applied 写进 `metadata.annotations`，超过 262144 字节即报 `metadata.annotations: Too long`。若对象此前由客户端 apply 创建，首次切换需 `--force-conflicts`。
6. **改了 RBAC 就必须重生成 RBAC 产物**（`make build-rbac` → `dist/rbac.yaml`，并同步内嵌副本），
   否则「正常重新部署」把清单装上去时 ClusterRole 还是旧的 —— 自举会因此静默 403 降级。
   **整份覆盖，不要只 patch 单条规则**（理由见下方「部署清单陷阱」第 3 条）。

## ⚠️ 部署清单陷阱

1. **`dist/install.yaml` 的 Deployment 镜像是占位值 `controller:latest`**（来自 `config/manager/kustomization.yaml` 的 `newName: controller / newTag: latest`），只有 `make build-installer IMG=...` 之后才会被替换成真实镜像。
   ⇒ **整份 apply 仓库里的 `dist/install.yaml` 会把线上 operator 打成 `controller:latest` → ImagePullBackOff。** 只改 CRD 时务必走 `crds.yaml`。

2. **`dist/install.yaml` 的 ClusterRole 也可能落后于 `config/rbac/role.yaml`** —— 尤其是启动自举所需的
   `apiextensions.k8s.io/customresourcedefinitions` 权限。症状：operator 用 dist 清单部署后，
   **自举静默 403 降级**，CRD 依然没装，日志只有一条 ERROR。

   排查时注意别被误导：`grep apiextensions.k8s.io dist/install.yaml` **一定会命中**（每份 CRD 自身的
   `apiVersion` 就是它）。要区分规则与 apiVersion：

   ```sh
   grep -n -A8 "^  - apiextensions.k8s.io$" dist/install.yaml   # 有命中 = ClusterRole 真的授权了
   grep -n -A5 "resources:" dist/install.yaml | grep -A5 customresourcedefinitions
   ```
   或者直接跑守卫测试（推荐，见下）。修法就是重新生成 `dist/install.yaml`。

3. **集群级对象（CRD / ClusterRole）只在部署时更新**：

   | 部署动作 | CRD / ClusterRole 是否更新 | 结果 |
   |---|---|---|
   | `make deploy IMG=<真实镜像>`（管道替换镜像 → `apply --server-side --force-conflicts` → `rollout status`） | ✅ | 清单与 RBAC 一起到位，自举生效 |
   | `kubectl set image` / 只重建镜像 / `rollout restart` | ❌ | **403 降级**，CRD 仍缺；权限变了也照样是旧规则 |

   所以**部署收敛成一条命令**是唯一可维护的入口（新集群 / 新私有化环境 / 升级都走它）。
   定点更新用 `make deploy-crds` / `make deploy-rbac`。

   **不要用 `kubectl patch clusterrole ... --type=json -p='[{"op":"add","path":"/rules/-",...}]'` 过渡**：
   它只能补你以为缺的那一条。真实故障里权限差异往往不止一条（改过 marker、`controller-gen` 归并过规则、
   或 dist 整体落后），补完一条仍然缺另一条，下一个 403 才暴露。**整份覆盖 `dist/rbac.yaml` 才是幂等的**：

   ```sh
   make build-rbac                                  # 生成 dist/rbac.yaml（含 Namespace，见下）
   kubectl apply --server-side -f dist/rbac.yaml
   ```

   注意 ClusterRole 名带 kustomize `namePrefix`，**不能直接 apply `config/rbac/role.yaml`**（那是 `manager-role`）。

   > **RBAC-only bundle 必须自带 Namespace。** `config/rbac-only` 若只 `resources: [../rbac]`，
   > 而 Namespace 实际定义在 `config/manager/manager.yaml` 的首个文档里，那么 `dist/rbac.yaml`
   > 在**全新集群**（Namespace 尚不存在）apply 会直接失败 —— 而这恰好就是「初始化新集群」这条路径。
   > 修法：加 `config/rbac-only/namespace.yaml`（`name: system`，靠 namePrefix 渲染成 `<prefix>-system`）
   > 并登记进 `resources`；用守卫测试钉住（bundle 必含 Namespace，且其中带 namespace 的对象都指向它）。

## 多集群必须确认

如果 operator 会在**远端集群**创建子 CR（如用 `dynamic.Interface` + `unstructured`），那么子 CR 的 CRD 必须装到**每一个**跑消费端 operator 的集群，只更新 central 会把报错原地搬到目标集群。

## 护栏测试（防复发）

在 `internal/crdcheck/` 放一个**独立包、不依赖 envtest** 的测试，守十一条（纯文件解析，无外部依赖）：

1. `cmd/main.go` 中**未被注释**的 `controller.XxxReconciler{` ⇒ 其 CRD 必须在 kustomization 里登记。
   - 资源名推导：Reconciler 名去掉 `Reconciler`、转小写、加 `s`（`MultiClusterEnovaJob` → `multiclusterenovajobs`）。
   - 跳过 `strings.HasPrefix(trimmed, "//")` 的行，否则被刻意禁用的控制器会误报。
2. 登记的每个 base 必须是**合法 YAML**，且 `metadata.name` 与文件名一致。
   - 用 `k8s.io/apimachinery/pkg/util/yaml.NewYAMLOrJSONDecoder(r, 4096)` 逐文档 `Decode` 到 `map[string]any`，能精确复现 `line N: mapping values are not allowed in this context`。
3. `dist/` 下**每一份含 CRD 的清单**都必须包含**全部**已登记 CRD。
4. 启动自举内嵌的 `internal/crdbootstrap/manifests/` 与登记项**集合一致**、且与 `config/crd/bases/` **逐字节一致**。
5. `config/rbac/role.yaml` 与 `dist/install.yaml` 里的 manager ClusterRole **都**必须授权
   `apiextensions.k8s.io/customresourcedefinitions` 的 `create;get;list;patch;update;watch`
   —— 否则启动自举 403 降级（部署陷阱第 2 条）。
6. 上述两处 ClusterRole 的**规则集语义等价**。只查 CRD 权限不够：权限被删/改错时先丢的往往是
   别的规则，症状要等运行时 403 才暴露。
7. `dist/rbac.yaml`（RBAC-only bundle）与 `dist/install.yaml` 里的 manager ClusterRole
   **同名 + 同规则集**，且 bundle **不得含 Deployment**。
   - 为什么单独守：用户按提示「只更新 RBAC」时用的就是 bundle，一旦它和 install.yaml 漂移
     （少一条规则 / namePrefix 不同），集群里出现 `cannot list resource "xxx" ... is forbidden`，
     而错误现场完全指不到这个文件。
   - 名字必须相等，是为了同时钉住 `config/rbac-only/kustomization.yaml` 的 namespace / namePrefix
     与 `config/default` 一致。
   - 禁 Deployment：bundle 必须能独立 apply 而不把线上镜像回滚成占位值。
8. 启动权限自检用的**内嵌 RBAC 副本**（`internal/crdbootstrap/manifests/rbac/rbac.yaml`）
   与 `config/rbac/role.yaml` 规则集等价，missing / extra **双分支**都报。
   - 落后是双向的：新权限不被检查（漏判）、已删权限被报成缺失（**误判并拒绝启动**）。两者都只能线上才暴露。
9. RBAC bundle **自带 Namespace**，且其中所有带 `namespace` 的对象都指向同一个命名空间。
   （缺 Namespace ⇒ 在全新集群 apply 直接失败，见「部署清单陷阱」第 3 条。）
10. `Makefile` 的 `deploy` 配方必须覆盖集群级对象 —— 见下方「第 10 条：守的是用户唯一会敲的那条命令」。
11. `Makefile` 的 **`set-image`（换 tag 的轻量入口）不得触碰重生成链路** —— 见下方「第 11 条：
    换镜像 tag 不该重生成清单」。**必须同时扫「配方」和「前置依赖」两处**（写成
    `set-image: require-img build-installer` 时，配方体本身是干净的）。

> ⚠️ 第 3 条**必须逐文件校验，不能跨文件求并集**。第一版写成「任一份清单里有即可」时，RED 验证会**漏判**（另一份清单里还留着该 CRD）。并集口径的守卫等于没有守卫。

### 第 5 / 6 条的实现要点

- **区分 CRD 的 apiVersion 与 ClusterRole 的 rule**：`grep apiextensions.k8s.io` 在 dist 里必然命中
  （每份 CRD 都是 `apiVersion: apiextensions.k8s.io/v1`），必须解析成对象后看 `kind == "ClusterRole"`
  的 `rules` 里有没有 `resources: [customresourcedefinitions]`。
- **在 dist 里定位 manager ClusterRole**：kustomize 加了 `namePrefix`，所以不能匹配 `manager-role`，
  用 `strings.HasSuffix(name, "-manager-role")`；命中数必须**恰好 1**（多/少都说明清单结构与假设脱节，直接 Fatal）。
- **规则归一化再比集合**：`apiGroups` / `resources` / `verbs` 各自排序后拼成规范字符串
  （`nonResourceURLs` 规则单列），再比集合。**不能按行比** —— `controller-gen` 会把同 verb 的规则**归并**，
  同一权限集可能落成一条或拆成多条，逐行比会假红。
- 错误信息要给出**修法**而不是只说「不满足」：源码侧提示 marker 写法（含「必须是独立注释组」），
  dist 侧提示「该清单未随 `config/rbac/role.yaml` 重新生成」。

### 第 10 条：守的是「用户唯一会敲的那条命令」

过去给用户的三条建议（重新打包镜像 / 重启 Deployment / patch 单条规则）**全都修不了权限漂移**，白折腾了三轮。
所以把「新集群 / 新私有化环境 / 升级」收敛成 `make deploy IMG=<真实镜像>` 一条命令，再用这条守卫钉住它：

| 断言 | 内容 | 为什么 |
|---|---|---|
| 必须含 `install.yaml` | 用 build-installer 产出的全量清单落地（镜像是真实值） | 定点清单会漏掉集群级对象 |
| 必须含 `--server-side` | 服务端 apply | CRD 体积大，客户端 apply 撞 `metadata.annotations` 262144 上限 |
| 必须含 `rollout status` | 等到就绪 | 「命令跑完了」≠「已经生效了」 |
| **不得**含 `edit set image` | 会就地改写 `config/manager/kustomization.yaml` | 占位镜像被固化并被误提交 |
| `build-rbac` 必须含 `sync-rbac-manifests` | 同步内嵌副本 | 否则权限自检拿旧权限表，漂移判不出来 |

两处**实现陷阱**（都是实测踩出来的，务必照做）：

1. **取配方要「只取 TAB 开头的行 + 剔除注释行」**。配方里的注释常常**反向**提到被禁用的写法
   （例如「不要用 kustomize edit set image，因为它会污染工作区」），把它算进断言会把正确实现判违规。

2. **`require-img` 必须做行为断言，且必须拒绝占位值 —— 不是判空。**

   ```make
   require-img:
   	@case "$(IMG)" in \
   	  ""|controller:latest) \
   	    echo "IMG 未设置或仍是占位值（IMG=$(IMG)）。用法：make deploy IMG=<registry>/<name>:<tag>" >&2; \
   	    exit 1; \
   	    ;; \
   	esac
   ```

   - **不能写 `[ -n "$(IMG)" ]`**：makefile 顶部通常有 `IMG ?= controller:latest` 兜底，`IMG` 永不为空串，
     判空**永远通过**。实测忘带 `IMG` 的 `make deploy` 会拿 `controller:latest` 直接开工并下载 kustomize。
   - **测试侧也不能用字符串匹配**：第一版断言是「配方里必须出现 `controller:latest`」，
     一个「保留了该字样、但实际仍会放行占位值」的实现照样判绿。改成真的执行：

     ```go
     cmd := exec.Command("make", "-f", filepath.Base(makefile), "require-img")
     cmd.Dir = filepath.Dir(makefile)
     cmd.Env = append(os.Environ(), "IMG="+img)   // 分别喂占位值与真实值，判退出码
     ```
     环境里没有 `make` 时 `t.Skip`。

**通用教训：断言必须是行为断言。** 字符串匹配会被「保留关键字但行为照旧」的实现骗过
（同类的还有 `strings.Contains(recipe, "kustomize edit set image")` —— Makefile 里写的是
`$(KUSTOMIZE) edit set image`，匹配不到）。同理，字符串断言也要小心**注释里反向出现的关键字**。

### 第 11 条：换镜像 tag 不该重生成清单

被问过：「换镜像名称的 tag，不能每次都 `make` 这样吧？」

**不应该。** 集群级对象（CRD / ClusterRole）只在部署时更新；**Deployment 不是集群级对象** ——
换 tag / registry 只碰 Pod 模板，一条 `kubectl set image` 就够，**不该**跑 `controller-gen` / `kustomize`。
跑全量的代价不只是慢：它会**改写工作区**（`config/crd/bases/*`、`api/*/zz_generated.deepcopy.go`、
`dist/install.yaml`），产生一堆纯噪音 diff，还得靠人工判断哪些能还原。

所以要有一个**独立的轻量目标**（`set-image`），并把它钉在守卫里：

| 断言 | 内容 |
|---|---|
| 必须有 | `set image` / `rollout status` / `rollout restart` 三条路径 |
| 必须依赖 | `require-img`（否则会把占位值 `controller:latest` set 上去） |
| **不得**出现 | `build-installer` / `manifests` / `controller-gen` / `$(CONTROLLER_GEN)` / `$(KUSTOMIZE)` / `install.yaml` / `edit set image` |
| 必须一致 | `MANAGER_CONTAINER` == `config/manager/manager.yaml` 的 `kubectl.kubernetes.io/default-container` |
| 必须存在 | 同文件 `imagePullPolicy: Always`（否则 restart 也拉不到新镜像） |

实现要点 —— **两种「什么都没发生」的失败模式都要处理**：

```make
set-image: require-img
	# 镜像串变了        -> kubectl set image（触发滚动更新）
	# 同名 tag 重推内容 -> 串没变，set image 是 no-op，改为 rollout restart
	@cur="$$($(KUBECTL) -n $(DEPLOY_NAMESPACE) get deployment/$(MANAGER_DEPLOYMENT) \
	  -o jsonpath='{.spec.template.spec.containers[?(@.name=="$(MANAGER_CONTAINER)")].image}' 2>/dev/null)"; \
	if [ -z "$$cur" ]; then ... exit 1; fi; \
	if [ "$$cur" = "$(IMG)" ]; then \
	  $(KUBECTL) -n $(DEPLOY_NAMESPACE) rollout restart deployment/$(MANAGER_DEPLOYMENT); \
	else \
	  $(KUBECTL) -n $(DEPLOY_NAMESPACE) set image deployment/$(MANAGER_DEPLOYMENT) $(MANAGER_CONTAINER)=$(IMG); \
	fi
	$(KUBECTL) -n $(DEPLOY_NAMESPACE) rollout status deployment/$(MANAGER_DEPLOYMENT) --timeout=$(ROLLOUT_TIMEOUT)
```

- **同名 tag 重推 → `set image` 是 no-op**：镜像串没变 ⇒ Pod 模板没变 ⇒ 不产生新 ReplicaSet ⇒
  **不会滚动更新**。而私有仓里「覆盖推送同名 tag」是常规操作。必须显式退化到 `rollout restart`，
  并在日志里说明原因 —— 否则用户看到命令成功、镜像却是旧的。
- 靠 `imagePullPolicy: Always` 保证 `rollout restart` 真的重新拉取。若退化成 `IfNotPresent`
  （tag 非 `latest` 时的 k8s 默认值），restart 也会继续用节点缓存的旧镜像。
- 查不到 Deployment / 容器时**逐项报出让你核对的三项**（命名空间 / Deployment / 容器名），
  而不是抛一句模糊的 not found。
- 单开 `restart` 目标（只重启不换镜像）覆盖 ConfigMap / Secret 变更。

**该用哪条命令**（写进 README，别让用户猜）：

| 场景 | 命令 | 是否重生成清单 |
|---|---|---|
| 只换镜像 tag / registry | `make set-image IMG=...` | **否**（秒级） |
| 同名 tag 重推、只重启 | `make restart` | 否 |
| 改了 CRD | `make deploy-crds` | 仅 CRD |
| 改了 RBAC | `make deploy-rbac` | 仅 RBAC |
| 新集群 / 新私有化环境 / 全面升级 | `make deploy IMG=...` | 全量 |

**注意这里只有「判空」是不够的**：`set-image` 依赖的 `require-img` 必须拒**占位值**，
理由同第 10 条（`IMG ?= controller:latest` 让判空恒真）。错误文案顺带把目标名说全
（`make <目标> IMG=...`），不要只写 `make deploy` —— 用户可能敲的是 `set-image`。

### ⛔ 边界：换镜像 tag ≠ 改造打包链

用户问「换 tag 是不是每次都要 make」时，答案只有第 11 条那一条轻量命令（`set-image`）。
**不要顺带重写 `docker/Makefile`、给 Dockerfile 加平台锁定、加 `release` / `image-ref` / 多架构目标**
—— 那是另一件事（镜像发布流水线），与 CRD/RBAC 登记护栏无关。
2026-09-10 在 emgai 就这么做过一次，被明确要求「别给我改打包命令」并全部回退。
要谈打包，先问；用户真正卡住的往往是**集群侧对象没更新**那个报错。

### 必须做 RED 反证

新增守卫后，逐个把 bug 注入回去，确认测试**真的会红**，再还原：

- 注释掉 kustomization 的登记行 → 守卫 1 应失败
- 还原历史非法描述行 → 守卫 2 应报 YAML 错误
- 从 `dist/crds.yaml` 删掉某个 CRD → 守卫 3 应失败
- 从 `dist/install.yaml` 删掉 `apiextensions.k8s.io` 那条 rule → 守卫 5（dist 子测试）与 6（missing 分支）应双双失败
- 往 `dist/install.yaml` 注入一条源码里没有的规则 → 守卫 6 的 **extra** 分支应失败
  （只验证 missing 分支会漏掉「dist 里残留已删权限」这类问题）
- 让 `checkPermissions` 忽略 `Allowed` 字段 → 反假绿测试应失败（见下方「权限自检」）
- 从内嵌 RBAC 副本删掉一条资源（如 `multiclusterenovajobs`）→ 守卫 8 应失败
- 从 `dist/rbac.yaml` 摘掉 Namespace → 守卫 9 应失败
- 往 `deploy` 配方注入 `$(KUSTOMIZE) edit set image` → 守卫 10 应失败
  （**第一版字符串断言没抓到**，改成匹配 `edit set image` + 行为断言后才抓到 —— 见第 10 条）
- 把 `require-img` 退回 `[ -n "$(IMG)" ]` 判空 → 守卫 10 的行为断言应失败
- 给 `set-image` 的**前置依赖**加 `build-installer` → 守卫 11 应失败
  （**只看配方体会漏判** —— 这正是守卫 11 必须同时扫前置依赖的原因）
- 删掉 `set-image` 的 `rollout restart` 分支 → 守卫 11 应失败
- 把 `MANAGER_CONTAINER` 改成别的名字 → 守卫 11 应失败（与 Deployment 注解比对不上）
- 把 `imagePullPolicy` 从 `Always` 改成 `IfNotPresent` → 守卫 11 应失败
- 从 `docker/Makefile` 的 `docker build` 里删掉 `--platform $(PLATFORM)` → 平台守卫应失败
- 让 tag 后缀跟着**宿主**架构走（`ifeq ($(HOSTARCH),arm64)`）而不是目标架构 → tag 守卫应失败
- 把某个 Dockerfile 的 runtime `FROM` 退回未锁平台 → 全量平台守卫应失败
- 把 operator 的 `docker-build` 指回 `docker/Dockerfile.<repo>`（本仓不存在的路径）→ 委托守卫应失败
- 从根 `Makefile` 的 `MODULES` 里删掉一个有 Dockerfile 的模块 → 模块清单守卫应失败

> 这些 RED 可以脚本化：备份 → 注入 → 跑 `-run <该守卫>` 看退出码 → 还原。
> 还原后必须再跑一次确认 GREEN，并用 `diff -q` 对备份确认**逐字节还原**。
>
> ⚠️ **两条踩过的坑，别重犯：**
> 1. **备份名必须按完整路径唯一**，绝不能用 `basename`。三个不同目录下的 `Makefile`
>    用同一个备份名 + `cp -n` ⇒ 只有第一个被留下，还原时把 `docker/Makefile` 的内容
>    盖到了另外两个 `Makefile` 上（一个副作用的恢复脚本毁了两个文件）。
> 2. **不要为了改文件而往被测仓库引入另一种语言**（Go 仓里塞 python 脚本）。
>    批量替换用 `sed`/`grep`/`awk` 就够；确实需要脚本时放 `/tmp`，别留在仓库里。
>    另外同一条 shell 命令**可能被执行两次** ⇒ 写操作必须「先查后改」且可重复执行；
>    状态确认要直接读文件（Read/Grep），被包装的 `diff` 在交错执行下会给假结论。

只跑 GREEN 不算验证过守卫。

## L5 的根治：启动自举（operator 自己装 CRD）

只要还依赖「人工 apply 一次 CRD」，**新接一个集群 / 新业务部署就必须再来一次**——这在多集群场景里不可维护。
正解是让 operator 在 `mgr.Start()` 之前把自己需要的 CRD 装进集群（KubeVirt 的 `virt-operator` 就是这么做的：
`pkg/virt-operator/resource/apply/crds.go`，CRD 由 operator 自己 apply，不是靠 helm/manifest 预装）。

### 目录结构（每个 operator 仓）

```
internal/crdbootstrap/
  bootstrap.go            # go:embed + Ensure + 等 Established
  bootstrap_test.go       # 纯单测 + envtest 真 apiserver 集成测试
  manifests/*.yaml        # 构建产物：登记过的 CRD（文件名与 config/crd/bases 一致，便于 diff）
hack/sync-crd-manifests.sh
```

`sync-crd-manifests.sh` 从 `config/crd/kustomization.yaml` 取**未注释**的 `- bases/xxx.yaml` 条目复制过去，
复制前先清空目标目录（停用某 CRD 后旧副本必须消失，否则启动时又把它装回集群）：

```bash
entries="$(sed -n 's/^[[:space:]]*-[[:space:]]*\(bases\/[A-Za-z0-9._-]*\.yaml\).*/\1/p' "$kustomization")"
# 以 # 开头的行不会命中 ^[[:space:]]*-
```

Makefile：`build-crds: manifests kustomize sync-crd-manifests`（+ 生成 `dist/crds.yaml`）；`install` 用 `--server-side`。

### bootstrap.go 关键点

- `//go:embed manifests/*.yaml` → `fs.Glob` + `sort` 保证顺序确定；`decodeCRDs` 用
  `yaml.NewYAMLOrJSONDecoder` 逐文档解成 `apiextensionsv1.CustomResourceDefinition`，校验 `name/group/kind/versions` 非空。
- 写盘用 **Server-Side Apply**，不要 Get→Create/Update：
  ```go
  cli.Patch(ctx, obj, ctrlclient.Apply, ctrlclient.FieldOwner(fieldOwner), ctrlclient.ForceOwnership)
  ```
  幂等、不依赖 `resourceVersion`、多副本 / 滚动升级安全、不会和人工 apply 打架
  （这也正是 `kubectl apply --server-side -f crd.yaml` 能用的原因 —— CRD 文档里带 `status:` 完全没问题）。
- **等 `Established` 再让 manager 启动**：CRD 刚下发时 informer 立刻 List 仍会刷 `no matches for kind`。
  轮询 `status.conditions` 里的 `Established`，300ms × 90s。注意 `client.New(cfg, ...)` 用
  `runtime.NewScheme()` + `apiextensionsv1.AddToScheme`（别污染 manager 的 scheme）。
- **`Ensure` 返回 error 时 fail-fast**（记 ERROR + 打 `Remediation` 文本 + `os.Exit(1)`）。
  早期版本是「只记日志继续启动」，但 CRD 缺失的后果正是本技能开头那条每 10s 刷的 `no matches for kind`：
  operator 看着活着，实际一个 reconcile 都做不成 —— 这不是「优雅降级」，只是把故障推迟到没人看日志的时候。
  **要么装好，要么明确拒绝启动**。
- 开关走 env（如 `INSTALL_CRDS`，默认开，`false/0/no/off` 关闭）——比 flag 更适合容器。
  关闭开关是给「集群级权限确实不该给 operator」的部署留的出口，此时必须由部署方保证 CRD 已预装。
- 调用位置：`cmd/main.go` 里 **`ctrl.GetConfigOrDie()` 只调一次**，`cfg` 既喂给 `Ensure` 也喂给
  `ctrl.NewManager(cfg, ...)`。

### RBAC 必加（否则静默退化）

```go
// +kubebuilder:rbac:groups=apiextensions.k8s.io,resources=customresourcedefinitions,verbs=get;list;watch;create;update;patch
```

### ⚠️ controller-gen marker 位置陷阱（实测）

`+kubebuilder:rbac` **必须是独立的注释组**（前后各留一个空行）。若把它写进函数的 doc 注释里，
`controller-gen` 会**静默忽略**：退出码 0、不报错、也不生成任何规则 —— 只有 `grep` 结果为空才发现。

正确形态（本形态已验证可生成规则）：

```go
// +kubebuilder:rbac:groups=apiextensions.k8s.io,resources=customresourcedefinitions,verbs=...

// Ensure 做某事。
func Ensure(...) {}
```

错误形态（实测被忽略）：marker 与文档文字同处一个注释组，或把 marker 挂在 `var` 上方。
**验证方法**：`controller-gen rbac:roleName=manager-role paths="./..." output:rbac:artifacts:config=config/rbac`
之后 `grep -A8 <group> config/rbac/role.yaml`，为空就是没生效。
（只想改 RBAC 时用这条窄命令，别跑 `make manifests` —— 后者会连带重生成 CRD，引入无关 diff。）

顺带一提：`controller-gen` 重生成的 role.yaml 会把同 verb 的规则**归并**，diff 看着大但语义等价；
若发现 marker 里声明过、历史 role.yaml 却没有的权限（如 `jobs/status` 少了 `list;watch`），那是**修好了**，
说明文件此前已落后于 marker。也留意 marker 里的手误，例如 `verbs=...;delete e` 会把非法 verb `delete e`
原样写进 ClusterRole。

### envtest 集成测试（这才是「真的不再刷 no matches for kind」的证据）

```go
env := &envtest.Environment{BinaryAssetsDirectory: assets}   // 不要设 CRDDirectoryPaths！要证明自己装
cfg, _ := env.Start()
// 前置断言：CRD 此时不存在、RESTMapper 解析不到 kind（否则测试证明不了任何事）
Ensure(ctx, cfg)
// 断言：CRD 存在 + Established + RESTMapper 能解析出每个 kind（controller-runtime 走的同一条路）
Ensure(ctx, cfg)  // 幂等
```

RESTMapper 用 `restmapper.NewDeferredDiscoveryRESTMapper(memory.NewMemCacheClient(discoveryClient))` +
`mapper.Reset()`（丢弃旧缓存，强制重新发现），再对每个 `spec.versions[].name` 调 `RESTMapping`。

资产获取（本机无 kustomize / envtest 时）：

```sh
go run sigs.k8s.io/controller-runtime/tools/setup-envtest@release-0.19 use 1.31.0 --bin-dir bin -p path
# 落地 bin/k8s/1.31.0-<os>-<arch>（记得 gitignore）
```

测试里按 `KUBEBUILDER_ASSETS` → 仓库 `bin/k8s/*` → `/usr/local/kubebuilder/bin` 顺序找资产，找不到才 `t.Skip`。
**多仓共用**时软链的 `..` 层级容易错（`bin/k8s -> ../../other-repo/bin/k8s` 才对，少一层会静默 skip）。

### 护栏第 4 条（内嵌清单必须与 bases 同步）

在原有 3 条外加：内嵌清单的**资源名集合 == 登记项集合**，且与 `config/crd/bases/<同名文件>` **逐字节一致**
（`bytes.Equal`）。漏同步 ⇒ 镜像里带旧 schema ⇒ API server 结构化 schema **静默剪掉**新字段。
反向也要查（内嵌里有、登记里没有 ⇒ 启动时会把停用的 CRD 又装回集群）。

> 注意 `rtk`（或任何输出压缩代理）会把 `go test` 的成功输出压成一行 `N passed`，**看不出 skip**。
> 要确认集成测试真的跑了：`go test ... -json | grep '"Action":"\(pass\|skip\)"'`。

## 硬边界：ClusterRole **不可能**启动自举

被问过「能不能像 CRD 那样，让 operator 启动时自己把 RBAC 也补上，免得每接一个集群都要手跑一遍？」
**答案是不能，而且不该试。** 这不是实现难度问题，是 API server 的硬规则：

- CRD 能自举，是因为 `apiextensions.k8s.io/customresourcedefinitions` 只是一组**普通资源写权限**。
- ClusterRole 不行：RBAC 的**提权防护（privilege escalation prevention）**要求
  **创建 / 更新 ClusterRole 的调用者，必须已经拥有它正在授予的那些权限，或持有 `escalate` 动词。**
  operator 缺的恰恰就是它想授予自己的那组权限 ⇒ 自举必然被拒。
- 唯一的绕过口是给它的 ClusterRole 加上 `clusterroles` 的 `update`/`patch` + `escalate`
  —— 那等于允许该 ServiceAccount **给自己授予 `cluster-admin`**。这是实打实的提权面，不接受。
- 顺带记住：**CRD 与 ClusterRole 都是集群级对象，只在部署时更新**。重建镜像 / `kubectl set image` /
  `rollout restart` 都不会更新它们。

所以正解是「两头夹」：

| 头 | 机制 | 解决什么 |
|---|---|---|
| 部署侧 | 收敛成一条 `make deploy IMG=<真实镜像>` | 新集群 / 新私有化环境 / 升级，一条命令把 CRD + ClusterRole + Deployment 一起对齐 |
| 运行时侧 | **启动权限自检**（下面） | 万一集群里还是旧版清单，启动第一秒就点出来，而不是等 reconcile 撞 403 |

### 首选：`kubectl apply -k <repo>/config/rbac-only`（零工具链）

**先别急着找「怎么把清单送到部署机」——`kubectl` 自带 kustomize，所以只要那台机器上有仓库，
一条命令就够了：**

```sh
kubectl apply --server-side --force-conflicts -k <仓库根>/config/rbac-only
```

前提只有一个（kubebuilder 脚手架默认就满足）：把 RBAC 单独做成一个 **tracked 的 overlay**，
即 `config/rbac-only/{kustomization.yaml,namespace.yaml}` 引用 `../rbac`，且 `namespace` /
`namePrefix` 与 `config/default` **完全一致**（否则生成出的 ClusterRole 名字与集群里那个对不上）。

它优于「生成一个 bundle 文件再分发」的地方：

- **不经过中间产物** ⇒ 不碰 `.gitignore`（`dist/` 这类目录级规则会让 `!dist/xxx.yaml` 反向规则失效，
  因为 git 根本不会 descend 进被排除的目录）；
- **不需要 Go 工具链**（`kustomize` / `controller-gen` 在 kubebuilder 的 Makefile 里通常是
  `go install` 下的，`bin/` 不入 git ⇒ 全新部署机跑不了 `make build-rbac`）；
- `-k` 接受**路径** ⇒ 连「必须在仓库根执行」的约束都一并去掉（Makefile 里的 `config/`、`dist/`
  是相对 cwd 的，从别处 `make -f <repo>/Makefile ...` 会写错位置，**且看起来像成功了**）。

**顺序**：① 有仓库 → `apply -k`；② 有仓库 + Go → `make deploy-rbac`（等价）；③ **连仓库都没有** →
下一节的 `--dump-rbac`。

### 同一个 `-k` 思路可以把「全量部署」也做成零工具链

只更新 RBAC 用 `-k config/rbac-only`，只更新 CRD 用 `-k config/crd` —— **升级 Deployment 也可以**：
`kubectl kustomize`（kubectl 内建实现）渲染 `config/default`，在管道里替换占位镜像，再 apply。
这就是 `make deploy` 做的事，只是把 `kustomize` 二进制换成了 kubectl 自带的：

```sh
IMG=<registry>/<name>:<tag>
kubectl kustomize <dir>/config/default \
  | sed -E "s|^([[:space:]]*image: )controller:latest\$|\1$IMG|" \
  | kubectl apply --server-side --force-conflicts -f -
kubectl -n <ns> rollout status deployment/<name>-controller-manager --timeout=180s
```

- 不需要 Go、不需要 `kustomize`、**不经过 `dist/`**，也不改写工作区（`kustomize edit set image` 那种
  「就地改写 `config/manager/kustomization.yaml` 并把占位值固化进提交」的坑自然也不存在）；
- `sed` 只在管道里生效；漏了它就是集群里跑 `controller:latest` ⇒ `ImagePullBackOff`；
- 报错处置文案里应当**同时**给「有 Go」与「没 Go」两条，并用守卫断言文案里的
  `config/rbac-only` 与 `config/default` 路径**在仓库里真实存在**。

**文案也要跟着改**：报错处置里如果写 `kubectl apply -f dist/rbac.yaml`，就是给了一条在部署机上
必然 `path does not exist` 的命令 —— 现场会得到「我明明 apply 过了」的错误结论。
护栏写法：断言文案含 `-k .../config/rbac-only` **并 `os.Stat` 那个路径真实存在**（只断言字符串形态，
文案照样可以是「看起来对」的一串字）。

### 部署机上没有仓库：把清单从镜像里导出来（`--dump-rbac`）

「两头夹」有个缺口：机器上连仓库都没有，只有 registry 里的镜像。此时上一节的 `apply -k` 用不了。

注意真因不止「忘了提交」：仓库根的 `.gitignore` 常有一行 `dist/`，它是**目录级** ignore
⇒ 该目录下**新增**的文件默认 `git add` 不上。（历史上已 tracked 的 `dist/install.yaml` 不受影响，
很容易让人误以为「dist 是进 git 的」，从而排错时走偏。）

既然 operator 二进制里**本来就内嵌**了启动自检用的那份 RBAC（`//go:embed manifests/rbac/rbac.yaml`），
加个开关把它原样吐出来即可 —— 不需要仓库、不需要 kustomize：

```go
// permissions.go
//go:embed manifests/rbac/rbac.yaml
var embeddedRBAC []byte

func EmbeddedRBAC() []byte { return bytes.Clone(embeddedRBAC) } // 返回副本，别让调用方改坏自检用的那份

// cmd/main.go：flag.Parse() 之后、ctrl.SetLogger / econfig.Init **之前**
if dumpRBAC {
    os.Stdout.Write(crdbootstrap.EmbeddedRBAC())
    return
}
```

```sh
# 在**有 kubectl 与 kubeconfig 的机器**上跑（不是进业务 Pod —— 业务镜像里没有 kubectl）
NS=<operator namespace>; IMG=<registry>/<name>:<tag>
kubectl -n "$NS" run rbac-dump --restart=Never --image="$IMG" -- --dump-rbac
kubectl -n "$NS" wait --for=jsonpath='{.status.phase}'=Succeeded pod/rbac-dump --timeout=60s
kubectl -n "$NS" logs rbac-dump | kubectl apply --server-side --force-conflicts -f -
kubectl -n "$NS" delete pod rbac-dump
```

- `--restart=Never` + `wait` + `logs` 三步走，**不要**图省事写成 `kubectl run -i ... | kubectl apply -f -`：
  attach 有竞态，容器可能在 attach 建立前就退出，管道会把输出全丢掉。
- 用 `run` 而不是 `create job`：`run` 的 `--command` 语义明确（不写则额外参数进 `args`、保留 ENTRYPOINT），
  `create job` 对 ENTRYPOINT 的处理在各版本上不一致。
- 这只是**逃生舱**，不替代 `make deploy`：CRD + RBAC + Deployment 一起对齐仍然只有那一条。
- 同一 `PermissionsRemediation` 文案里给出的命令**必须真能跑通**：别写裸
  `kubectl apply -f dist/rbac.yaml`（相对路径、没说 cwd，照着抄必然失败）。

## 启动权限自检（CHECK_RBAC，默认开）

目标：在 `Ensure` 之前就知道「部署清单声明的权限是否**真的生效**」。

### 为什么用 SelfSubjectAccessReview，不用 SelfSubjectRulesReview

- **`SelfSubjectRulesReview` 是命名空间维度的**：带 namespace 查询时**不返回集群级资源的规则**
  ⇒ 用它检查 ClusterRole 会**整片漏判**（而 operator 的权限大半是集群级的）。
- 用 `SelfSubjectAccessReview`（SSAR）逐条问 `(group, resource, subresource, verb)`，判 `Status.Allowed`。
- **子资源必须填 SSAR 的 `Subresource` 字段**：把 `configmaps/status` 整个当 `resource` 填，
  会被判 not-allowed ⇒ **永久假缺权**。
- SSAR 的 create 权限由 `system:basic-user` 授予所有已认证主体，**自检本身不需要额外 RBAC**。

### 权限表从哪来

从**内嵌的 RBAC 清单**解析（`//go:embed manifests/rbac/rbac.yaml`），不要硬编码在代码里：

- 取 `<prefix>-manager-role`（集群级，Namespace 留空）与 `<prefix>-leader-election-role`
  （命名空间级，Namespace = 本 Pod 的 ns）。
- 本 Pod ns 读 `/var/run/secrets/kubernetes.io/serviceaccount/namespace` ——
  kubebuilder 的 Deployment **不注入 `POD_NAMESPACE`**。
- `<prefix>` 由 manager Deployment 名反推：`TrimSuffix(namespace, "-system")` → `<prefix>-controller-manager`。
- 展开 `apiGroups × resources × verbs` 笛卡尔积后规范化、去重、排序。
- **命中规则数为 0 必须报错**，否则自检退化成「零要求」假绿。
- **遇到 `*` 通配（组或资源）就跳过不猜** —— `*` 无法枚举，猜出来等于注入假绿；宁可少检。

### 分档处置（关键，别一刀切）

| 缺失的动词 | 处置 | 理由 |
|---|---|---|
| `list` / `watch` | **拒绝启动**（`os.Exit(1)`） | informer 永远 sync 不上；否则用户只看到 `failed to wait for ... caches to sync`，这条日志指向 **kind** 而不是真因 |
| 其它动词 | ERROR 日志，继续启动 | 只影响个别 reconcile，不该拿可用性去换 |
| 自检**本身**失败（API 抖动 / 被拒） | **WARN 放行** | 自检是保障手段，不能变成新的单点故障 |

- 错误里逐条列出缺失项，用可读形态（`core/configmaps/status patch`、
  `enova.emergingai.io/enovajobs list (namespace=ns-a)`），并附 remediation：
  `make build-rbac` → `kubectl apply --server-side -f dist/rbac.yaml` → `rollout restart`。
- escape hatch：`CHECK_RBAC=false`（大小写不敏感，`false/0/no/off`）关闭自检。
- 接入点：`crdbootstrap.Bootstrap` 之后、`ctrl.NewManager` 之前；`cfg` 复用 `ctrl.GetConfigOrDie()`。

### 可测性设计（不做这一步，测试必然假绿）

- `CheckPermissions(ctx, cfg)` 只负责建 clientset；内核 `checkPermissions(ctx, cli, required)` **可注入**
  —— 测试传受限 clientset 即可，不必真集群。
- **envtest 默认启用 RBAC，但它的 admin 客户端是 `system:masters`，绕过 RBAC 对所有
  `(group, resource, verb)` 恒返 `Allowed`** ⇒ 拿 admin 客户端跑「能判出缺失」的测试**证明不了任何事**
  （controller-runtime 源码注释：`we also enable RBAC if nothing else was enabled`）。
  必须用 **impersonation** 造一个只授予部分权限的真实主体：

  ```go
  limited := rest.CopyConfig(cfg)
  limited.Impersonate = rest.ImpersonationConfig{UserName: "crdbootstrap-limited-user"}
  // 先建 ClusterRole{get,list} + ClusterRoleBinding 绑到该 user，再跑内核
  ```

  断言必须是**双向**的：未授予的（`patch`、别的资源的 `list`）**被报出**，已授予的**不误报**。
  只断言「有输出」的话，一个「全报缺失」的实现也会绿。
- 关闭路径也要测：传 `nil cfg` 调 `PreflightPermissions` 应证明**短路不碰 API**。
- 追加 RED 反证：让 `checkPermissions` 忽略 `Allowed`（例如恒返 not-allowed / 恒返 allowed），
  反假绿测试必须变红。

## 其他实测陷阱

- **别拿 `make -n deploy` 当干跑**：`deploy` 经 `$(MAKE) build-installer` 递归调用，
  `manifests` / `generate` / `kustomize` 会**真的执行**并改写工作区文件
  （`config/crd/bases/*`、`api/*/zz_generated.deepcopy.go`、`dist/install.yaml`）。
  要验证配方行为就抽一个纯守卫目标（如 `require-img`）去跑。
- 误跑之后怎样核对：`zz_generated.deepcopy.go` 排序后与 `HEAD` 逐行相同 ⇒ 纯重排噪音，可还原；
  `dist/install.yaml` 重新用 `kubectl kustomize config/default` 生成即可。
- ⚠️ **同一二进制里的 CLI 子命令，stdout 会在 `main` 之前被污染**。做 `--dump-rbac` 这类「把内嵌内容吐到
  stdout」的开关时，第一版很可能把一大串配置诊断打在清单前面 ⇒ `| kubectl apply -f -` 直接解析失败，
  而源码里怎么看都是对的。定位手法：
  1. `--help` 也有噪声 ⇒ 不是 `main` 里的事；
  2. `GODEBUG=inittrace=1 <bin> --help 2>&1 | grep -n -E '^(init main|文件不存在|Loading config)'`
     —— 噪声行号**小于** `init main` ⇒ 某个依赖包的 `init()` 触发的；
  3. 看噪声前最后一条 `init <pkg>` 是谁。
  实测元凶：`common/pkg/httpserver/gin/middleware` 的 `init()` 里直接 `GetEConfig()`
  （顺带在**导入期**就建了 Redis 客户端，任何 import 它的二进制都中招）。
  **验证要复刻镜像真实布局**：镜像是 `WORKDIR=/` + `COPY .../conf /conf`，配置找得到就静默；
  在空临时目录里跑会得到一堆假噪声。（本技能踩过这个坑，守卫测试因此必须在带 `conf/` 的目录里执行。）
  守卫断言写成 `strings.HasPrefix(stdout, "apiVersion:")` —— 管道的契约就是「第一个字节就是清单」。
- ⛔ **`go test ./test/...` / `go test ./...` 会改写工作区**（kubebuilder 脚手，实测踩过）：
  `test/e2e/e2e_suite_test.go` 的 `BeforeSuite` 依次跑
  `utils.UncommentCode("config/default/kustomization.yaml", "#- ../prometheus", "#")` → `make generate`
  → `make manifests` → `make docker-build`（**前两步真的执行**，docker 那步才失败）。
  后果：`config/crd/bases/*.yaml` 与 `api/*/zz_generated.deepcopy.go` 被当前 controller-gen 版本全量重写，
  `git status` 里凭空多出几个 M。**验证新增的守卫一律只跑自己那个包**（如 `go test ./test/deployguard/`）。
  定位手法：`stat -f '%Sm' -t '%Y-%m-%d %H:%M:%S' <被改文件>` 与自己的命令时间轴对齐，
  再读 `test/e2e/*_suite_test.go` 坐实；别急着怀疑自己的守卫测试——用合成的迷你 Makefile
  （前置守卫 + 会 `touch` 的兄弟目标）反证「守卫失败 ⇒ make 真的中止、无副作用」只需 30 秒。
  误改后怎么还原：**不要 `git checkout`**（多数项目禁 AI 动 git），用 `git show HEAD:<file> > <file>`。
- ⚠️ **`strings.HasPrefix(stdout, "apiVersion:")` 只挡得住行首污染**。YAML 解析器会把一行
  `2026-09-11T00:00:00 config: {"redis":"x"}` 当成**同一个文档的合法键**吸收掉 ⇒ 文档数、`apiVersion`、
  `kind` 全都正常，污染却已经进了集群（实测：只加前缀断言的守卫被这行骗过，测试照样绿）。
  必须再加一层**结构断言**：逐个文档检查顶层字段是否都在合法的 K8s 顶层字段集合内
  （`apiVersion/kind/metadata/spec/status/rules/roleRef/subjects/data/...`）。
  两轮 RED 才能证明两层都不死：行首注入被第一层抓，行尾注入被第二层抓。
- ⚠️ **`make` 里的相对路径相对 cwd，不是 Makefile 所在目录**。`config/...`、`dist/...` 全是这样。
  **唯一推荐的写法是 `make -C <operator 目录> <target>`**（`-C` 先 chdir，语义 = `cd <dir> && make`，
  是唯一不会写错位置的最短写法）；把 README 里所有 `make -f <repo>/Makefile <target>` 全量替换成它，
  并加一条文档守卫（示例代码块里再出现 `make -f` 即失败）——否则下次有人照着 README 抄，就又是「跑过了却没生效」。
  只用 `make -f` 从别处调用会读写错误位置（外层目录常常也有个同名 `dist/`），**看起来像是执行成功了**。
  再加一个 `require-repo-root` 守卫（查 `config/default/kustomization.yaml` 与 `hack/sync-*-manifests.sh`
  是否存在），挂到 `build-installer` / `build-crds` / `build-rbac` / `sync-*-manifests` / `install` / `uninstall`
  的**最前面**（否则 `manifests` 会先把 controller-gen 下载跑掉）。
  守卫测试用**行为断言**：在仓库外 `make -f <abs>/Makefile require-repo-root` 必须非 0，
  **且输出里要出现可操作提示**（只断言非 0 的话，「No rule to make target」也会让断言判绿）；
  同时**反向**断言 `make -C <repo> require-repo-root` 必须成功（否则「守卫加得太狠」也会静默挡住正常用法）。

## 收尾核对

```sh
go build ./...
go vet ./internal/crdcheck/ ./internal/crdbootstrap/
go test ./internal/crdcheck/ -count=1 -v          # 纯文件解析守卫，无外部依赖，必须全绿
go test ./internal/crdbootstrap/ -count=1 -v     # 含 envtest 集成测试，缺资产时会 skip（用 -json 确认没被 skip）
gofmt -l <改动文件>
```

- ⛔ **不要用 `go test ./...` / `go test ./test/...` 做收尾核对**：`test/e2e` 的 BeforeSuite 会跑
  `make generate` + `make manifests` 并**真的改写工作区**（见上文「其他实测陷阱」）。
  要跑自己新加的守卫就点名到包：`go test ./test/deployguard/`。
- `-v` 在有输出压缩代理（rtk 等）时会被压成 `N passed`，**看不出 skip**：
  确认集成测试真的跑了用 `go test ./internal/crdbootstrap/ -json | grep '"Action":"\(pass\|skip\)"'`。
- 已知与本次无关的失败：kubebuilder 脚手样例 controller 测试、`test/e2e`（需 kind 集群）。
  报「既有失败」时先 `git stash` **不行**（禁动 git）—— 改用 `git show HEAD:<file>` 对比确认是存量问题。

## 一句话结论

- CRD：可以自举（`internal/crdbootstrap`，默认开）。
- ClusterRole：**不能**自举（提权防护），只能在部署时整份覆盖。
- 把两者的入口收敛成 `make deploy IMG=<真实镜像>` 一条命令；用启动权限自检把「集群里是旧清单」第一秒点出来。
- 部署机上没有仓库时，用 `--dump-rbac` 从**镜像里的内嵌副本**导出清单（与自检同源），
  但 `make` 一律必须在仓库根执行（`require-repo-root` 守卫）。
