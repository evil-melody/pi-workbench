---
name: gpu-slice-vllm-oom-triage
description: 排障「GPU 切片（HAMi/MIG）下 vLLM/SGLang 部署加载权重 OOM」——HAMi-core cuMemoryAllocate failed res=2 的判定、gpu_memory_utilization 整卡口径 vs 配额口径错位的定位与折算修复。当用户报告切片部署起不来、vLLM CUDA out of memory、显存配额不足时使用。
agent_created: true
---

# GPU 切片下推理服务 OOM 排障

## 何时用

- pod 能起来、镜像能拉、调度也成功，但容器日志里 vLLM/SGLang 在**加载权重阶段**崩。
- 日志出现 `[HAMI-core ERROR ... allocator.c:129]: cuMemoryAllocate failed res=2`。
- 报错 `torch.OutOfMemoryError: CUDA out of memory. Tried to allocate <几十 MiB>` —— 注意：**只要申请量很小也失败，就不是模型太大，是撞了硬限**。

## 判定三步（按顺序，别跳）

0. **先看 pod 的 `resources.limits` 里有没有 `nvidia.com/gpumem`** —— 一锤定音：
   ```bash
   kubectl get pod <pod> -o jsonpath='{.spec.containers[0].resources.limits}'; echo
   nvidia-smi --query-gpu=index,memory.used,memory.total --format=csv
   ```
   | limits 形态 | 含义 |
   | --- | --- |
   | 有 `gpumem` | 切片生效，属配额口径问题（走下面 1–3 步） |
   | **无 `gpumem`、只有 `gpu:1` + `gpucores:100`** | **cores-only 切片**：显存记账为 0 → HAMi 调度不过滤 → pod 被排到已占满的卡 → 物理 OOM。修闸门（见下），别去调 utilization |
   | 无 `gpumem`、无 `gpucores` | 整卡；若 HAMi device-plugin 在位，同样不记账，也是超卖路线 |

1. **是不是 HAMi 硬限**：搜 `HAMI-core ERROR` / `cuMemoryAllocate failed res=2`。
   ⚠️ **这句话不等于切片生效**：只要集群装了 HAMi device-plugin，所有 GPU pod 都注入 hami-core，整卡 pod 一样报。判定切片只能看第 0 步的 limits。
2. **读 torch OOM 行的自相矛盾**：
   ```
   GPU 0 has a total capacity of 23.52 GiB of which 14.25 GiB is free.
   Of the allocated memory 8.88 GiB is allocated by PyTorch
   ```
   `free` 与「进程占用之和」对不上是 HAMi hook 的表现 —— 别拿 `free` 当可用量。**关键数是 `allocated by PyTorch`**：它逼近哪个值，哪个就是真实配额上限（本例 ≈ 9GiB）。
3. **算需求**：模型权重（参数量 × 每参数字节）+ 非量化部分（VL 的 vision tower / embedding / lm_head）+ CUDA context（0.3–0.6GiB）+ 激活。若配额 < 权重 + context，**调 utilization 也救不回来**，必须抬配额或换整卡。

## 根因模式 B：显存记账缺失（cores-only 切片 / 整卡走 HAMi）

`gpu_cores_pct` 只限算力，**不是记账维度**。缺 `gpu_mem_mb` 时：

- HAMi 调度器认为显存需求 = 0 → 不做 `usedmem + req <= totalmem` 过滤 → pod 落到已被别的部署占满的卡；
- hami-core 收不到 `CUDA_DEVICE_MEMORY_LIMIT` → 进程内无上限 → 一路分配到物理 OOM；
- 用户以为拿到「整卡隔离」，实际是「不独占 + 不记账 + 静默」的最差组合。

**闸门（三处同口径，改一处改三处）**：`gpu_alloc_mode ∈ {hami, mig}` 时必须 `gpu_mem_mb > 0`。

| 层 | 位置 |
| --- | --- |
| 写入端 | `model-service/internal/multiclusterenova/slice.go` `Validate` |
| 渲染端 | `enova-operator/internal/module/utils/gpuslice.go` `ResolveSliceAllocation` |
| 前端 | `agent-front/.../Models/deploySlice.ts` `sliceWarnings`（error 级，与后端一致） |

遗留缺口：装了 HAMi device-plugin 的集群上 `whole` 也不记账（只发 `nvidia.com/gpu:1`）。彻底解要 whole 也带 `gpumem=单卡容量`，但需集群能力开关，否则非 HAMi 集群会因未知扩展资源不可调度。

## 根因模式 A：整卡口径 vs 配额口径

`--gpu-memory-utilization` 是**相对物理卡总容量**的比例，不是相对容器配额。
表单默认 0.9 在整卡下正确；切片下容器只有 `nvidia.com/gpumem=<N MiB>`，vLLM 仍按 `物理卡 × 0.9` 规划 → 加载权重时就超配额 → 被 HAMi 拒。

**折算公式**（留 10% 给 CUDA context 与碎片）：

```
util = clamp(quotaGb / cardGb × 0.9, 0.1, 0.95)
```

只做**向下收敛**：用户填得更保守（如 0.3）时不抬高。配额为 0 或单卡容量未知 → 不猜，沿用原值。

SGLang 同名参数是 `--mem-fraction-static`，TensorRT-LLM 是 `--kv_cache_free_gpu_memory_fraction`，三者同样需要处理。

## 落地要点

- **收口点选谁**：能做「配额 / 单卡物理显存」换算的那一侧。后端若没有单卡显存字段（查 dbmodel 有无 vram/memory_gb），就只能收口在前端（通常有卡型→显存检测）。别在拿不到容量的一侧硬编系数。
- **一处计算，四处共用**：表单回填、实时预览、配置预览、提交体必须同一个值，否则「看到的和发出去的不是一个数」。
- **前置拦截优于事后 CrashLoop**：估算权重 > 配额时直接给 error（估算缺失时不告警，不编造数据）。

## 验证清单

- [ ] 折算函数单测：9GB/24GB → 0.34；配额=整卡 → 0.9（不是 0.81）；容量未知 → 沿用原值。
- [ ] RED 验证：把折算系数去掉（直接返回 0.9），折算相关用例必须 FAIL，还原后 GREEN。
- [ ] 类型检查（vue-tsc）+ 构建通过。

## 关键文件索引（emgai / agent-front）

| 位置 | 作用 |
| --- | --- |
| `agent-front/.../Models/deploySlice.ts` | `sliceMemoryUtilization` / `effectiveGpuMemoryUtilization` / `sliceWarnings` 折算与校验收口 |
| `agent-front/.../Models/ModelDeploy.vue` | `gpuMemoryUtilization` computed + 表单回填 watch + 提交体 |
| `agent-front/.../Models/deployVram.ts` | `detectCardVramGb` 单卡显存检测（卡型表 + 节点规格文本） |
| `model-service/.../utils/deploy/serving_model.go` | `buildServeArgs` 把 `gpu_memory_utilization` 透传成引擎 flag |
| `enova-operator/internal/module/utils/gpuslice.go` | `ResolveSliceAllocation` 渲染 `nvidia.com/gpumem`（MiB） |

## 踩过的坑

- **别只看 `free` 字段**：HAMi hook 下它与进程占用之和自相矛盾，会误导成「还有 14GB 可用」。
- **小申请量失败 ≠ 碎片问题**：96MiB 都分不出来，说明上限已到，不是 `expandable_segments` 能解决的。
- **同一张卡上已有多个进程**：torch 会列出同卡所有进程占用；若它们之和已接近物理容量，说明是超卖/记账漂移，与 utilization 口径是两回事，别混为一谈。
