---
name: red-evidence-without-git
description: 在禁止操作 git 的仓库里，为「先写实现、后补测试」的用例补出 RED→GREEN 判别力证据（临时注入失败点 → 跑测试留痕 → 字节级还原），不需要 stash/checkout。当用户说「严格 TDD 留痕」「证明测试真的能捕获 bug」「补 RED 证据」，或明确禁止 git 写操作时使用。
agent_created: true
---

# RED 证据（无 git 版）

## 何时用

- 实现已经写完，测试也通过，但**没有先失败记录** → 无法证明测试有判别力（会漏掉「测试恒真」）。
- 用户强 TDD，要求 RED→GREEN 留痕。
- 仓库**禁止 git 写操作**（不得 stash / checkout / 分支切换来对比）。

本 skill 用「临时注入失败点 + 文件级备份还原」替代 git，全程只动工作区文件本身。

## 步骤

1. **定位判别点**：挑一个「实现存在才成立」的函数（如 `_embedding_retrieve`、`_ghost_click`），不要挑工具函数。
2. **备份 + 注入**（一次脚本完成，务必先 `ast.parse` 自检）：
   ```python
   import ast, shutil
   p = "path/to/module.py"
   shutil.copy(p, "/tmp/module.py.bak")
   src = open(p).read()
   i = src.index("async def TARGET(")
   j = src.index(") -> list[dict]:", i) + len(") -> list[dict]:")   # ⚠️ 见坑 1
   k = src.index("\n", j) + 1
   inject = "    raise NotImplementedError('RED evidence')\n"
   open(p, "w").write(src[:k] + inject + src[k:])
   ast.parse(open(p).read())
   ```
3. **跑测试**，收集 `FAILED <nodeid>` 列表 —— 这就是 RED 证据（关注「本该失败的用例失败了」，以及哪些没失败）。
4. **还原 + 校验**：
   ```python
   shutil.copy("/tmp/module.py.bak", p)
   print("一致" if open(p).read() == src else "不一致(需人工检查)")
   ```
   然后重跑，确认 GREEN。
5. **留痕**：把「N failed / M passed」写进交付说明与文档，注明「恢复后 23 passed，文件字节级还原一致」。

## 坑

1. **注入点必须在跨行签名之后**。若函数签名跨多行（`async def f(\n  a,\n  *,\n) -> list[dict]:`），按「签名行之后插入」会插到参数列表中间 → `SyntaxError`。正确锚点是返回类型结尾（`) -> ...:`），插入后立刻 `ast.parse` 自检。
2. **docstring 被跳过没关系**。`raise` 插在 docstring 之前，docstring 变成普通字符串表达式，语法仍合法。
3. **记得改回**。判断用「字节比对」而不是肉眼；不等就停手排查。
4. **注入会让部分用例「正确地」通过**。例如「上游异常 → 回退」这类用例本来就期望回退，注入后仍通过 —— 它们是回退路径的守护，不代表注入失效。判定要看「本该断言成功的用例是否失败」。
5. **别用 git 替代**。`git stash`/`checkout --` 会动仓库状态；用户明确禁止时用本流程。

## 输出格式（交付时）

```
RED 留痕：占位 raise → 3 failed / 20 passed（列出 nodeid）
恢复实现 → 23 passed
文件字节级还原校验：一致
```

## 与先写测试的关系

本流程是**补救**，不是替代。可先写测试的实现仍应按 RED→GREEN 写。只有在次序已违反、需要事后证明判别力时才用本流程，并**如实说明**「本轮为先实现后补测试，用注入法补验判别力」。
