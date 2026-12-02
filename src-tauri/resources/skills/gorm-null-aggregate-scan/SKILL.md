---
name: gorm-null-aggregate-scan
description: Diagnose and prevent the GORM/database-sql failure where an aggregate query (SUM/MAX/MIN/AVG) over an empty result set returns SQL NULL, and scanning that NULL into a non-pointer numeric Go type errors ("converting NULL to <kind> is unsupported"). Use when a "create the first X" flow always fails on a fresh deployment, when a capacity/quota/count check reports "not enough"/"exceeded" even though the table is empty, or when reviewing any Select("SUM(...)") + Scan(&primitive) pair.
agent_created: true
---

# GORM 聚合查询对空结果集返回 NULL

## 症状

- 表是空的（或筛选后 0 行），"创建第一个 XX" **恒定失败**。
- 报错被业务层包装成误导性文案：「容量不足 / 超出配额 / 额度已满 / not enough storage available」。
- 日志里能看到真实的错：
  ```
  sql: Scan error on column index 0, name "SUM(total_size)": converting NULL to uint64 is unsupported
  SELECT SUM(total_size) FROM `storage_instance` WHERE region = "X" and protocol_genre = "nfs"
  ```
- 表里一旦有数据就正常 —— 所以「新环境/新 region 首次使用」才暴露，极易被当成配置问题排查。

## 根因

SQL 语义：`SUM()` / `MAX()` / `MIN()` / `AVG()` 对 **0 行返回 NULL**，不是 0。

`database/sql` 的 `convertAssign` 对 `src == nil` 且 dest 是非指针数值类型时直接返回
`converting NULL to <kind> is unsupported`（dest 为 `*any` / `*[]byte` / `*RawBytes` 时才允许），
该错误由 `rows.Scan` 冒出 → GORM 的 `Scan(&primitive)` 路径（对 `*int64`/`*uint64`/`*float64`/`*string`
等基本类型直接 `rows.Scan(dest)`）会把它作为 `.Error` 返回。

## 修法（优先级从上到下）

1. **首选：SQL 侧兜底** —— `COALESCE(SUM(x), 0)`。驱动无关、零 Go 侧逻辑。
2. **或 Go 侧兜底** —— `var v sql.NullInt64` / 指针类型，取 `v.Int64`。
3. **绝不要**只判断 `err != nil` 就返回固定文案 —— 真因会被吞掉。错误文案里带上原始 error。

## 排查同类隐患

```bash
grep -rn 'Select("SUM(\|Select(`SUM(' --include=*.go . | grep -v graphify-out
```
逐个确认：① 有没有 `COALESCE`；② `Scan` 的 dest 是不是非指针数值。
扫进 struct / struct slice 的**不受影响**（NULL 落零值字段，GORM 不报错）。

## 顺手要检查的相邻陷阱（同一函数里常一起出现）

- **uint64 下溢**：`(total - used) < applied` 在 `used > total` 时相减**下溢成极大值** →
  把「已超额」误判成「充足」。改成 `used >= total → 不足` 前置判断，或用有符号类型。
- **软删除未生效**：`db.Table("t")` 裸查时 GORM **不知道 model**，不会自动追加软删除条件
  （即使 ORM 里有 `soft_delete.DeletedAt` / `DeletedAt` 字段）。必须显式 `is_deleted = 0` / `deleted_at IS NULL`。
- **字符串拼接 SQL**：`fmt.Sprintf("... and col = '%s'", 常量)` 改绑定参数 `?`；
  若原意是「大小写不敏感命中存量脏值」，绑定参数仍走**列排序规则**（如 `utf8mb4_unicode_ci`），语义不变。

## 可测化的重构接缝（否则这类 bug 无法写单测）

把「纯判定」和「查库」分开，两个接口都可单测：

```go
type CapacityVerdict int
func EvaluateCapacity(total, used, applied uint64) CapacityVerdict  // 纯函数 → 表驱动用例覆盖边界
func SumUsedBytes(db *gorm.DB, region string) (uint64, error)       // 走 DB → 内存库复现空表
```

DB 侧单测用 `gorm.io/driver/sqlite`（内存库，无需真实 MySQL）：

```go
db, _ := gorm.Open(sqlite.Open("file::memory:?cache=shared"), &gorm.Config{})
db.Exec(`CREATE TABLE storage_instance (instance_id TEXT PRIMARY KEY, region TEXT,
        protocol_genre TEXT, total_size INTEGER, is_deleted INTEGER NOT NULL DEFAULT 0)`)
got, err := SumUsedBytes(db, "US-TX-1")   // 空表 → 修前报 converting NULL to uint64
```

若 `go test` 报 `updates to go.mod needed`：`GOFLAGS=-mod=mod GOPROXY=off go test ./...`
（模块缓存里已有该版本时无需联网）。测试文件是唯一 import 方时，go.mod 会新增一行 direct require。

## TDD 顺序（先证明假设，再改代码）

1. 先把**当前有 bug 的实现**抽成 `SumUsedBytes`（不含 COALESCE），写测试 → **RED**，
   确认错字与线上一致（`converting NULL to uint64 is unsupported`）→ 根因被证明；
2. 再加 `COALESCE` → **GREEN**；
3. 边界用例（0 容量 / GB 当 bytes 填 / 已用超总量 / 差 1 字节）一次性补齐。

跳过第 1 步就只能"猜测"根因；有了它，「空表 NULL」与「容量没配」两个假设立刻可以区分
（后者改完后会给出另一条明确文案）。
