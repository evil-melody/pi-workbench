---
name: go-ssh-handshake-error-triage
description: Triage `ssh: handshake failed: ...` errors from Go's golang.org/x/crypto/ssh client by error text — EOF vs "unable to authenticate" vs "disconnect, reason N" each mean a different thing, and mixing them up sends you down the wrong path for hours. Use when a Go service logs `handshake failed: EOF`, `unable to authenticate, attempted methods [...]`, or `disconnect, reason` against a storage node / jump host / appliance over SSH, especially when the same host works fine from an interactive `ssh -vvv`.
agent_created: true
---

# Go SSH 握手失败：先按错误文本分级，再动手查

## 为什么先分级

`x/crypto/ssh` 把所有失败都包成同一个前缀：

```go
// client.go:85 附近
client, err := ssh.Dial("tcp", addr, config)   // → "failed to connect: ssh: handshake failed: %w"
```

前缀一样、后缀完全不同，含义也完全不同。**按前缀查 = 会把「凭证错」当成「端口错」。**

| 后缀 | 机制 | 含义 |
|---|---|---|
| `EOF` | `transport` 底层 `readCipherPacket` 收到 **TCP FIN**，没有任何协议报文 | 对端**静默关连接** |
| `unable to authenticate, attempted methods [...]` | `client_auth.go` 认证方法耗尽 | **凭证被拒**（用户名/密码/密钥） |
| `disconnect, reason N: ...` | `transport.go` 把 `msgDisconnect` 转成 error | 服务端**主动**断开（`reason 2` = Too many authentication failures 等） |
| `no common algorithm for ...` | kex/hostkey/cipher 协商失败 | 客户端与服务端算法集不相交 |
| `failed to parse private key` | `ssh.ParsePrivateKey*` | 私钥格式/口令错 |

**关键：`EOF` ≠ 凭证问题。** 服务端发 `Disconnect` 会走到第三行，不会变成 `EOF`。
（源码位置以 v0.39.0 为准：`transport.go:147-166` 处理 `msgDisconnect`；`client_auth.go:117` 是方法耗尽；
`client_auth.go:470-473` 的 `readPacket` err 分支是 `EOF` 的必经之路 —— 它**可以在认证阶段**触发，不只 banner 阶段。）

`EOF` 收敛后只剩两类原因：
1. **目标地址后面不是（或不是一个能完成握手的）sshd** —— 表里 IP 写错、LB/端口转发没有健康后端、端口被别的服务占用。
2. **sshd 在 banner 前就丢弃连接** —— `MaxStartups` / `PerSourceMaxStartups` / OpenSSH ≥9.8 per-source penalty。

## 排查阶梯（从便宜到贵）

**0. 先对齐「哪个地址」。** 最常被漏的一步：日志里的地址和手工命令里的地址不是一个。
```
日志：ssh_host="1.1.6.127" dial=1.1.6.127:6000
手工：ssh -p 6000 user@1.94.6.127     ← 不同目标，两组实验不可比
```
先从日志里抄**原样**的 `host:port` 再测。

**1. 在报错的那个进程的同一个网络命名空间里测**（Pod 里就 `kubectl exec` 进去测）。
宿主机通 ≠ Pod 通：源 IP、出网策略、DNS 都不同。镜像里 `ssh` 通常有（ansible/openssh-client 依赖），`kubectl` 通常没有。

**2. 一次 `ssh -vvv` 能同时拿到四件事 —— 用它来「上界」你的假设集：**
```
debug1: Remote protocol version 2.0, remote software version OpenSSH_9.6p1 Ubuntu-...
                                      ↑ 服务端版本 → 决定哪些选项可能存在
                                      （PerSourcePenalties 要 ≥9.8；MaxStartups/PerSourceMaxStartups ≥9.0）
debug1: Authentications that can continue: publickey,password
                                      ↑ 服务端允许的认证方式 —— 与代码里 config.Auth 对着看
debug2: we did not send a packet, disable method
                                      ↑ 出现这行 = 该认证方式客户端**一个包都没发**（本地没有对应私钥）
                                      ⇒ 「key 不对」在这种日志里根本不成立
debug1: Exit status 0 / Permission denied (...)
```
**先读服务端版本再挑假设。** 版本不支持的机制直接划掉，能省掉整轮无效排查。

**3. 读 banner —— 确认那个端口后面到底是不是 sshd。**
```
timeout 5 bash -c 'exec 3<>/dev/tcp/HOST/PORT; head -1 <&3'
```
- 打出 `SSH-2.0-*` ⇒ 是 sshd，往第 3 步。
- 立刻返回且**无输出** ⇒ 不是 sshd / 被中间件丢 ⇒ 就是 `EOF` 的第一类原因。

⚠️ **不要用 `head -c N` 读 banner**：`head -c 80` 会一直等满 80 字节（banner 只有 ~45），
再套 `| cat -v` 后 `$?` 变成 cat 的退出码，被 `timeout` 杀掉时 stdio 缓冲还会丢 ⇒
**「rc=0 且无输出」不可解读**，不能当证据。

**4. 服务端侧查限速/丢弃（带版本 gate，先做第 2 步）。**
```
sshd -T | grep -Ei 'maxstartups|maxauthtries|logingracetime|persource'
journalctl -u sshd --since '-30min' | grep -Ei 'maxstartups|throttl|drop|exceeded'
```

**5. 只有前 4 步都干净，才去看凭证。** 而凭证错的表现是
`unable to authenticate, attempted methods [...]`，**不是** `EOF`。

## 反模式：无退避的重试循环会自己制造 `EOF`

真实案例（stor-service）：状态机每个 tick 都 `GetSSHSession()` 一次，tick = 2s（`scheduler.interval_ms`），
失败后**不改实例状态、不记失败次数、没有退避** ⇒ 每个失败实例每 2 秒发一条新 SSH 连接，永不停止。

后果是双向的：
- 日志刷屏，把真正的错误埋掉；
- **每 2s 一发失败认证会喂饱服务端的 per-source 限速/penalty**，对端从「拒绝认证」（`unable to authenticate`）
  变成「直接丢连接」（`EOF`）—— 于是**错误文本自己变了**，把排查带偏。

时序特征可作旁证：早期每次握手要 ~1-2s，之后降到 ~35ms 就被 close ⇒ 对端策略变了。

**加退避（指数 + 上限，或连续 N 次失败后置 abnormal 并停止重试）既是修复也是验证**：
若加了退避后 `EOF` 变成 `unable to authenticate` 或消失，说明就是自伤式限速。

## 顺带检查

- **日志地址与实际拨号地址口径要不一致**：`DialAddress()` 帮助函数对 `port==0` 回退 22，
  而真正的 `ssh.Dial` 用 `fmt.Sprintf("%s:%d")` ⇒ 真的拨 `host:0`。日志说 `:22`、实际拨 `:0` 会直接把人带偏。
- **`config.Auth` 为空**时不要指望明确的错误 —— 客户端只发 `none`，最终报的是 `unable to authenticate, attempted methods [none]`。
  密码和 PEM 都从配置里取，任一个字段 JSON tag 不匹配就会静默变空 ⇒ 把 tag 和实际配置键对一遍。
- `HostKeyCallback: ssh.InsecureIgnoreHostKey()` 很常见，但它只关掉主机密钥校验，**与 `EOF` 无关**。
- ⚠️ **`ClientConfig.Timeout` 只约束 TCP 建连，不约束 SSH 握手。** 官方注释写的是 "the maximum amount of
  time for the TCP connection to establish"。所以设了 `Timeout: 30s` 依然可能出现「TCP 连上了、
  握手永远不返回」——调用方是同步循环（如每实例一个 goroutine 的 ticker）时会**整个循环卡死**，
  该实例此后不再同步。要真正给握手设上限，得用 `net.DialTimeout` 拿到 conn 后自己 `conn.SetDeadline`，
  或在 `golang.org/x/crypto/ssh` 之上包一层超时。看到「有时 35ms 秒挂、有时长时间无下文」就是这个组合。
