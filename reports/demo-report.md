# 固化排产与低碳工件交割报告

场景时钟：**t=286 分钟**（统一分钟轴）

## 1. 哪些件真正交给哪笔订单

| 订单 | 交付件 | 方式 | 时刻 | 质量 | 同族/等效 | 碳门槛 | 交期 | 证明/差额 |
|---|---|---|---|---|---|---|---|---|
| A | B9 | 等效替代 | 210 | ✅ | ✅ | ✅（within） | 准时 | EQ-mx9oeept-9 |
| B | B7 | 原件 | 246 | ✅ | ✅ | ✅（within） | 晚16min | 合同放行 |
| C | B10 | 原件+接受差额 | 252 | ✅ | ✅ | ⚠️（uncertain） | 准时 | VAR-mx9oeepz-17 差额0.18kg |
| D | B11 | 原件 | 262 | ✅ | ✅ | ✅（within） | 准时 | 合同放行 |
| A（dock 装车） | B8 | 仅装车观测 | 197 | — | — | — | — | 收据 A27 可复核 |

### 原收据复核
- **收据 A27** → B8 / 订单 A（dock@t197）；质量：固化可证且 QC pass；碳证据：[1.5, 3.15] kgCO₂；尚无合同放行直接关联
- **收据 B31** → B7 / 订单 B（dock@t248）；质量：固化可证且 QC pass；碳证据：[1.78, 3.29] kgCO₂；已关联合同放行 DLV-mx9oeepy-13（original -> B7）
- **收据 C51** → B10 / 订单 C（dock@t253）；质量：固化可证且 QC pass；碳证据：[2.38, 3.18] kgCO₂；已关联合同放行 DLV-mx9oeepz-16（original -> B10）
- **收据 D41** → B11 / 订单 D（dock@t264）；质量：固化可证且 QC pass；碳证据：[0.42, 0.94] kgCO₂；已关联合同放行 DLV-mx9oeeq1-20（original -> B11）

## 2. 工件固化取证

| 件 | 族 | 当代次/区 | 最长连续达标 | 可证完成 | QC | 结论 |
|---|---|---|---|---|---|---|
| B8 | thin | r9/Z1 | 25/23min | 171 | pass@174 | ✅ 可交货 |
| B7 | body | r7/Z1 | 33/31min | 238 | pass@244 | ✅ 可交货 |
| B9 | thin | r10/Z2 | 28/23min | 176 | pass@189 | ✅ 可交货 |
| B10 | thin | r11/Z2 | 24/23min | 247 | pass@250 | ✅ 可交货 |
| B11 | body | r12/Z1 | 32/31min | 255 | pass@260 | ✅ 可交货 |
| B12 | thin | r13/Z2 | 0/23min | - | 无 | ❌ 未完成 |

## 3. 能源来源取证

- **电炉（电表计量）**：有效区间 5 条，更正留痕 1 条；有效电量 [14.31, 16.31] kWh。
- **回收热风（风门路由可证、电量估算）**：路由段 3 个；功率 [21, 28] kW。

| 证书 | 来源 | 等级 | 状态 | 关键内容 |
|---|---|---|---|---|
| METER:z2b | electric | metered | superseded | z2b t[130,147] B8 [3, 3.4]kWh / CO₂ [1.05, 1.53] |
| METER:z2c | electric | metered | certified | z2c t[130,147] B8 [3.3, 4.5]kWh / CO₂ [1.15, 2.02]；replaces z2b |
| METER:elec-13 | electric | metered | certified | elec-13 t[153,182] B9 [1.1, 1.4]kWh / CO₂ [0.39, 0.63] |
| METER:m-b7 | electric | metered | certified | m-b7 t[208,240] B7 [2.87, 2.99]kWh / CO₂ [1, 1.35] |
| METER:m-b10 | electric | metered | certified | m-b10 t[208,248] B10 [6.79, 7.07]kWh / CO₂ [2.38, 3.18] |
| METER:m-b11 | electric | metered | certified | m-b11 t[240,256] B11 [0.25, 0.35]kWh / CO₂ [0.09, 0.16] |
| AIR:s2:Z2 | recovery | damper-routing-derived | certified | s2→Z2 到位@107，可用 [119, 127]，分摊 B8 |
| AIR:s6:Z1 | recovery | damper-routing-derived | certified | s6→Z1 到位@138，可用 [146, 152]，分摊 B7/B8/B11 |
| AIR:s7:Z2 | recovery | damper-routing-derived | certified | s7→Z2 到位@263，可用 [275, 283]，分摊 B12/B13 |

## 4. 余下电炉窗口还够谁用

窗口 t=[286, 406]（120 min）；总功率 52kW；全局剩余预算 **86 kWh**（上限 104，锁定 18）。

- 🔒 车体承诺优先锁定（历史块/窗口外）：B7（Z1）t[207,261] @20kW — 已进入车体 B7（族 body）的最低固化能力：连续保持 31min + 升温 23min
- 🔒 车体承诺优先锁定（本窗口）：B14（Z1）t[286,340] @20kW — 已进入车体 B14（族 body）的最低固化能力：连续保持 31min + 升温 23min

| 订单 | 件 | 族 | 窗口结论 | 依据 |
|---|---|---|---|---|
| E | B12 | thin | ✅ 够 | 剩余窗口可放 t[286,309] @3kW ≈1.15kWh |
| F | B13 | thin | ✅ 够 | 剩余窗口可放 t[286,309] @3kW ≈1.15kWh |
| G | B14 | body | ❌ 不够/不可接 | 车体最低工艺承诺完成 t=340 晚于交期 t=300（差 40 分钟），按现交期不应接 |

## 5. 订单看板

| 订单 | 绑定件 | 族 | 碳上限 | 交期 | 交期状态 | 建议 |
|---|---|---|---|---|---|---|
| A | B8 | thin | 1.7 | t=214 | on-time | delivered:B9 |
| B | B7 | body | 5.2 | t=230 | late-16 | delivered:B7 |
| C | B10 | thin | 2.6 | t=262 | on-time | delivered:B10 |
| D | B11 | body | 6 | t=300 | on-time | delivered:B11 |
| E | B12 | thin | 2 | t=320 | on-time | rework-first:B12 |
| F | B13 | thin | 2 | t=330 | on-time | rework-first:B13 |
| G | B14 | body | 8 | t=300 | on-time | rework-first:B14 |
