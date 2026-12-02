---
name: hk-us-stock-analysis
version: 1.0.0
description: 基于真实行情/财报数据生成个股深度估值分析报告（DCF + 可比公司 Comps）。当用户要求"分析某只股票 / 出一份 XX 个股研报 / 给 XX 做估值"时触发，支持港股(00700.HK)、A股(sh600519)、美股(AAPL)等。
agent_created: true
---

# 个股深度估值分析（DCF + Comps 自动研报）

一套"拉取真实市场数据 → 构建 DCF/Comps 估值 → 输出自包含 HTML 研报"的可复用工作流。
数据来源为 westock-data CLI（腾讯自选股行情接口），估值方法遵循 financial-analysis 插件思路。

## 一、环境准备：westock-data CLI 调用方式

这是**关键前置**。westock-data 是一个 Node CLI，没有全局命令，必须用托管 Node 运行其 bundled 脚本：

```bash
NODE=/Users/tatsuma/.workbuddy/binaries/node/versions/22.22.2/bin/node
SK=/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/resources/builtin-skills/westock-data/scripts/index.js
"$NODE" "$SK" <子命令> [参数]
```

- 批量查询：大部分命令支持逗号分隔多代码，如 `quote hk00700,hk09988,hk03690`。
- `--help` 可查看全部子命令。
- ⚠️ `news` 命令在部分渠道不可用（返回"命令在当前渠道不可用"），遇到即跳过，改用 `rating`/`consensus`/`report` 获取视角。

## 二、数据拉取清单（按代码分市场）

代码前缀：`hk`+5位（港股，如 `hk00700`）、`sh`/`sz`（A股）、`us`+代码（美股，如 `usAAPL`）。

| 目的 | 命令 | 备注 |
|---|---|---|
| 实时行情/估值 | `quote <code>` | 含 price/pe_ratio/pb_ratio/dividend_ratio_ttm/total_market_cap/high_52week/low_52week/chg_ytd |
| 公司简况 | `profile <code>` | 业务分部描述、董事长、行业 |
| 机构评级+目标价 | `rating <code>` | 均价目标、看多占比、目标价走势 |
| 一致预期 | `consensus <code>` | epsForecast/revenueForecast/peRatioForecast（**季度值，单位为亿**） |
| 分红历史 | `dividend list <code> --years 5` | 每股股息、总派息 |
| 回购 | `buyback <code> --start YYYY-MM-DD --end YYYY-MM-DD` | 每日回购额/股数；可推算年化 |
| 利润表(港股) | `finance <code> --type zhsy --num 5` | ⚠️ 港股利润表用 `zhsy`（非 `lrb`）；A股用 `lrb`；美股用 `income` |
| 资产负债表 | `finance <code> --type zcfz --num 5` | |
| 现金流量表 | `finance <code> --type xjll --num 5` | CFO=`CFO` 列，capex=`Purcapitalassents` 列 |
| K线 | `kline <code> --period week --limit 110` | 看 1–2 年走势 |

**财报字段映射（zhsy，单位：原始港元/人民币，非亿）**：
- 营收 = `OperatingIncome`
- 归母净利 = `ProfitToShareholders`
- 毛利率 = `GrossIncomeRatio`，营业利润率 = `OperatingProfitRatio`
- ROE = `RoeWeighted`，营收增速 = `OperatingRevenueGr1y`
- 分部收入在 `MainOperIncome`（JSON 字符串，含 Project/MainOperIncome/MainOperIncomeRatio）

**自由现金流 FCF = CFO − Purcapitalassents（capex）**。

## 三、可比公司（Comps）取数

1. 选同业（如腾讯→阿里/网易/美团/快手/京东/百度/Meta）。
2. 一次性批量拉取：`quote <a>,<b>,<c>` 取 PE/PB/市值；`finance <a>,<b>,<c> --type zhsy --num 1` 取最新年度营收；`consensus <a>,<b>,<c>` 取远期 PE。
3. PS = 市值 / 年度营收；务必统一币种（港股用港元，美股单独标注 USD）。

## 四、DCF 建模要点

- 基期 FCF = 最新年报 FCF（亿）。
- 显性期 5 年，增速 fade（如 13/12/11/10/9%），终值 g=2–3%，WACC 8–10%（港股含中国风险溢价取 9% 左右）。
- 股权价值 = EV(显性PV+终值PV) + 净现金（+ 投资组合公允价值作 SOTP 上调）。
- **务必做敏感性热力表**（WACC × g 网格，含每股价值与较现价涨跌幅）。
- ⚠️ **股本单位巨坑**：接口 `total_shares` 返回的是"股数"，如腾讯 `9092234841` = 90.92 亿股（不是 9092 亿股）。做每股价值 = 股权价值(亿) / 股本(亿股) 时，股本应是 90.92，否则会小 100 倍。

## 五、输出：自包含 HTML 研报

用 Python（托管路径 `/Users/tatsuma/.workbuddy/binaries/python/versions/3.13.12/bin/python3`）计算 DCF/敏感性并直接 Write 一个 HTML 文件（纯内联 CSS、无外部依赖、响应式）。结构建议：

1. 投资要点 callout（综合结论 + 关键标签）
2. KPI 卡片（现价/市值/PE/PB/营收/净利/FCF/ROE/股息率/总股东回报率）
3. 公司概况
4. 财务表现（收入结构表 + 盈利能力表）
5. 业务板块与竞争格局
6. DCF 模型（假设表 + FCF 预测表 + 敏感性热力表）
7. 可比公司估值（倍数表 + 前向 PE 隐含估值）
8. 机构评级与目标价
9. 资本回报（回购 + 分红）
10. 风险与催化剂
11. 估值结论（三角验证表）
12. 免责声明（非投资建议）

最后用 `present_files` 交付 HTML。

## 六、核验清单

- [ ] westock-data 用托管 Node 路径调用（非裸 `node`）
- [ ] 港股利润表用 `zhsy`
- [ ] 股本单位换算正确（90.92 亿股，非 9092）
- [ ] FCF = CFO − capex
- [ ] DCF 敏感性网格与基准情景自洽
- [ ] 报告含免责声明，结论为"研究参考非投资建议"
- [ ] 货币单位正确（港股港元，美股美元，禁用人民币符号）
