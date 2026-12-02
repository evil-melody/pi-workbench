---
name: openai-proxy-model-name-mismatch
description: Triage an OpenAI-compatible LLM gateway/proxy returning 404 `The model \`X\` does not exist.` — decide in one step whether the fault is the upstream model name, the gateway base URL, or the domain config, then fix the right layer. Use when a self-built proxy (Go/Node/Python) in front of vLLM / Ollama / dashscope / OpenAI returns model-not-found, or when "the domain looks wrong".
agent_created: true
---

# OpenAI 兼容代理「model 不存在」404 定位

## 判据（第一步，别猜）

看错误体格式，判断 404 是**上游**发的还是**自家网关**发的：

| 错误体 | 来源 | 结论 |
|---|---|---|
| `{"message":"The model \`X\` does not exist.","type":"NotFoundError","param":"model","code":404}` | 上游推理服务（vLLM/OpenAI server 原生格式） | **域名 / 路由 / 鉴权全通**，请求已进容器 ⇒ 查 model 名，别去查域名 |
| 自家信封（如 `{message,code,data,trace_id,version}`） | 自家网关/服务 | 查路由注册、鉴权、路径规约 |
| 空体 / `no healthy upstream` / `404 page not found` | ingress/istio/反代 | 查 VirtualService/Ingress 前缀与 rewrite |
| **HTML 错误页**（`<html>…<h1>405 Not Allowed</h1>…nginx/1.x</html>`，`Server: nginx`，**无 envoy/istio 上游头**） | 目标 host 是**静态站点/前端站点**，不是模型网关 | 这个 host 上没有部署的转发规则 ⇒ 查 `service_host`（域名）配置，**不是** model 名、也**不是** stream/参数问题 |

误判代价：把上游 model 名问题当域名问题查，会浪费一整轮（改域名 → 依旧 404）；反过来把「host 指错」当 model 名问题查，也会浪费一轮（因为探针也一起失败，看起来像模型名问题）。**两种指纹必须分开**：vLLM 自己也回 405，但那是 `application/json` 的 `{"detail":"Method Not Allowed"}`；nginx 的 405 是 HTML。

## 根因排序（实测高频）

1. **代理用「平台登记名」覆盖了调用方 model**（最常见）
   - 平台 DB 里存的常是**权重路径**（`/Qwen3-VL-8B-Instruct-FP8`），而上游 served 名由启动参数决定：`--served-model-name <alias>`（新部署）或退化为 `--model <权重路径>`（老部署）。两者不等 ⇒ 404。
   - 修法：**以上游为权威** —— 转发前 `GET {部署根}/v1/models` 取第一条 `id`，缓存（成功 5min / 失败负缓存 30s，探针 3s 超时），探测不到才保留**调用方**给的名字（绝不用平台登记值硬覆盖）。不要用「改成另一个常量」的修法 —— 老部署与新部署 served 名不同，只有一个方向必错。
2. **base URL 拼接错**
   - `api_url` 记的是完整 endpoint（`…/v1/chat/completions`）时，拼 `/metrics` 会得到 `…/v1/metrics`（vLLM 的 `/metrics` 在**根**）；拼 `/v1/models` 则要去掉尾部 `/chat/completions` 再拼，不能双重 `/v1`。
   - 规约顺序：去尾斜杠 → 非 `/v1/` 前缀 action 且 base 是完整 chat endpoint 时剥回部署根 → 剥 `…/chat/completions` → base 尾 `/v1` 与 action 头 `/v1` 去重。
3. **域名/前缀配置错**（配错了会 404，但错误体是反代的，见判据表）
   - 只填 host，不带 `scheme://`；scheme 单独一项。带 scheme 时拼出 `https://https://host` 是典型误配。
   - host 必须**从发起调用的 Pod/进程内可达**（公网域名需集群内 DNS + hairpin；不通就填集群内网关地址/ClusterIP）。
   - 反向也常见：只用 host 不做归一化 ⇒ 在别处（Jupyter/WebUI/ws 地址）丢了 scheme，变成相对地址。
   - 修法：**一个 `GatewayPrefix()` 收口**（容忍 host 自带 scheme、尾斜杠、空格；schema 空则用 host 的 scheme 或默认 https；host 空返回空串而不是拼出 `https:///path` 的假地址），所有地址派生共用它。
4. **host 指向了前端站点域名**（最隐蔽：它 `GET` 也回 200）
   - 现场：`service_host` 被填成管理后台/前端域名（SPA 站点）。**关键指纹：`GET` 该前缀下任意路径 —— 连一个根本不存在的部署路径 —— 都回同一份站点首页 HTML（字节数与路径无关，只有 `Last-Modified`），`POST` 一律 nginx `405 Not Allowed`（HTML 体）**。因为该站点没有 `/whaleflux/...` 之类的转发规则，全部落到静态兜底。
   - 连带症状：served 名探针（`GET /v1/models`）拿到的是 HTML 而非 JSON ⇒ 解析失败 ⇒ 沿用调用方兜底名。**两个症状一个根因**，别当成两个 bug。
   - 正确定值口径：该 host 必须是「暴露部署 VirtualService/Ingress 的网关入口」（有 envoy 上游头如 `x-envoy-upstream-service-time` 是佐证），且**从发起调用的 Pod 内可达**。常见注入方式是 helm 里 `global.istio_ingress.server`（模板默认常是网关节点地址）—— 环境值填错成前端域名是最常见的误配。
   - 修完配置**不要重部署模型**：地址派生是纯计算 + 有自愈回填（启动即跑 + 周期扫 `status=running` 的服务型行，地址与新前缀不一致就无条件覆写）⇒ 重启该服务即自愈。
   - 顺带把这类失败变可读：上游错误体是**非 JSON 的 HTML** 时，译成平台 JSON 信封（含指向配置项的 hint；状态码保留上游原值、摘掉 `Content-Encoding`），日志打一行 `upstream gateway reject … hint=`。判据只用「状态码 + Content-Type（缺失才回落正文形态）」这对协议事实，**不要做业务语义/关键词嗅探**；并加反向守卫：**上游的 JSON 错误体必须原样透传**，不能被信封吃掉。

## 验证手法（可复制）

```bash
# 1) 上游到底认什么名字（权威）
curl -s <部署根>/v1/models | jq -r '.data[].id'
# 2) 经代理再问一次（应与 1 一致；不一致说明代理改写了响应或走了别的上游）
curl -s <代理根>/v1/models | jq -r '.data[].id'
# 3) 用 1 拿到的名字直接打上游与代理，两条都要 200
curl -s -X POST <部署根>/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"<步骤1的id>","messages":[{"role":"user","content":"hi"}]}'

# 4) 这个 host 到底有没有本部署的路由？（一条命令定性，别再猜）
#    GET 一个**不存在**的部署路径 + 同一路径 POST：
#    - 两次都回同一份站点首页 HTML / POST 405 HTML ⇒ host 是静态站点（配置错）
#    - GET 回 vLLM JSON（或 JSON 404）/ POST 进到模型层 ⇒ 路由正常
curl -s -i "<host>/whaleflux/v1/model/deployment/this-path-does-not-exist/v1/models" | head -12
curl -s -i -X POST "<host>/whaleflux/v1/model/deployment/this-path-does-not-exist/v1/models" | head -12
# 5) 对比：同一路径换另一个候选域名，看谁带 envoy 上游头
#    回 JSON + x-envoy-upstream-service-time ⇒ 这个才是网关
```

## 单元测试写法（TDD，必做 RED 验证）

- 起 `httptest.NewServer` 假上游：`/v1/models` 返回一个 id，其余 404。
- 断言转发体的 `model` == 上游 id（探测命中）；再断言探测失败时保留调用方 model。
- **先临时把修复打回旧逻辑跑一遍**，确认测试确实失败（报错里会出现平台登记的那个错名），再恢复 —— 否则测试可能只是跟着实现写的。
- HTML 信封要单独测两条分支（假上游分别回 HTML 错误页 / JSON 错误体）：HTML ⇒ 翻成 JSON 信封且状态码不变、hint 里出现配置项名；JSON ⇒ **字节级原样透传**。走真实转发函数（`httptest.NewServer` + 框架 test context）而不是只测纯函数，才验证得到 `Content-Length` / `Content-Encoding` 这些头有没有改对。

## 注意

- 探针 client 必须带超时（推理 client 常为 SSE 设 0 超时，探针复用它会把请求挂死）。
- 探针失败要**负缓存**，否则上游挂掉时每个请求都多打一次上游。
- 上游 4xx/5xx 的 body 要截断记日志（含 `Content-Encoding` 解压）——否则调用方只看到 400/404 无从定位。
