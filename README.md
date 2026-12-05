# 固化排产与低碳工件交割（Node.js 22，零第三方依赖）

涂装厂把部分件集中送固化：电炉与回收热风共用一条烘道。本项目用 Node.js ESM 实现一个**本地生产与交货系统**，可接入/模拟五类设备——模拟烘道温区、电炉电表、工件测温架（K 系列）、回收热风风门（air）、终检台（qc）与 dock 装车台——并在此之上完成取证、排产、能源碳核算、终检与独立交货决策。

所有数据为合成数据，时间从场景起点按分钟计算，`inputs/site.json` 与 `inputs/telemetry.json` 使用同一时间轴。

## 快速开始

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund   # 无依赖，可跳过
npm test                  # 26 个测试：原有输入读取测试 + 领域规则 + 端到端剧本 + HTTP/CLI
npm run demo              # 跑完整剧本，打印中文报告并写 reports/ 与 data/project.json
npm run check             # 测试 + 演示关键不变量自检
npm run analyze           # 仅对 inputs/ 种子资料做取证分析（终端报告）
npm run analyze -- --format json
npm run serve             # 启动本地看板 http://127.0.0.1:8787（存在 data/project.json 时载入演示台账）
```

其它常用命令：

```sh
node src/cli.mjs query board                 # 订单看板与建议（JSON）
node src/cli.mjs query deliveries            # 合同放行记录
node src/cli.mjs query energy                # 能源来源取证清单
node src/cli.mjs query window                # 余下电炉窗口逐户结论
node src/cli.mjs query receipt A27           # 按原收据复核 B8 的质量与来源
node src/cli.mjs analyze --dir /path/to/dir  # 读取另一份含 site.json/telemetry.json（可选 plan.json）的目录
node src/cli.mjs serve --port 8800 --demo    # 空状态启动并在内存中执行演示剧本
```

演示产物：

- `reports/demo-report.md` / `reports/demo-report.json`：最终三问报告（哪些件交给哪笔订单、哪些能源有证、剩余电炉窗口够谁）。
- `data/project.json`：完整项目状态（事件流、新件新单、动作、预留、交付、等效证书、差额记录），可用 `node src/cli.mjs serve` 载入，或由 `CuringService.fromState()` 读回。
- 打开 `http://127.0.0.1:8787/` 是单页看板，可刷新、可一键执行剧本。

## 资料与消息约定（沿用脚手架）

- `inputs/site.json`：设备能力、场地图、工件族工艺、现场登记件与订单。字段按所在设备单位读：
  - `zones.Z1/Z2.limitsKw`：各温区电炉功率上限；`damperDelayMin`：风门到位 → 热风实际可用的分钟区间。
  - `sources.electric.totalKw`：共享电炉总功率；`factor` 为 kgCO₂/kWh 区间。
  - `sources.recovery.kw/factor`：回收热风功率与排放因子区间。
  - `families.<body|thin>`：`loC`（连续保持温度下限）、`holdMin`（连续保持分钟）、`maxRampCPerMin`（升温速率）、`maxRebakes`（可复烘次数）。
  - `loads`：件 → 族 + 测温架 rack；`orders`：订单 → 绑定件、族、`maxKgCO2`、`due`、`substitute`。
- `inputs/telemetry.json`：设备来件。`receivedAt` 是网关收件时间；`payload.at / from-to / readingAt / observedAt / sampleAt` 是设备观测时间。**物理重建一律用观测时间**，`receivedAt` 只决定“何时知道”；补报与重送（如 `z2b` → `z2c` 的 `replaces` 更正链）原样保留。
- `inputs/plan.json`（可选）：排产参数（窗口长度、入炉温度、各族工艺/保温功率、车体承诺功率），缺省值在 `src/lib/capacity.mjs`。
- `inspect-inputs.mjs` / `inspect-inputs.test.mjs` 是原有读取工具与测试，保持不动；`loadInputs(directory)` 仍可直接复用。

设备消息类型：`K*/enter`（件进入温区/装载代次 fit）、`K*/temperature`（区间 `[from,to]` 与温度包络 `C:[min,max]`）、`K*/transfer`（挪架换 fit）、`air/applied|position`（风门指令/过渡位/到位）、`electric/interval`（电表区间 `kWh:[lo,hi]`，可带 `id/replaces/state/material`）、`qc/finish`（终检质量见证 `result`）、`dock/loaded`（装车观测，带 `order/part/receipt`）。

## 核心规则（代码在 `src/lib/`）

1. **温度只认工件标记，不认炉区气温**。`cure.mjs` 只把与 `(part, fit, zone)` 对应的测温帧作为证据；帧包络下限 `C[0] >= family.loC` 才计为整帧达标，跨阈值帧（升温段）不计。同一 fit 内相邻达标帧合并为连续段；必须存在一段长度 ≥ `holdMin` 的连续达标区间，才可证固化完成，完成时刻 = 段起点 + `holdMin`。换架（新 fit）保留历史热史与缺口记录，但连续计时按新代次/证据间隙重新成立。
2. **QC 与合同放行分离**。`qc/finish: pass` 是现场质量见证，且必须对应当前代次、晚于可证完成时刻；`dock/loaded` 只是物理装车。真正交货由 `CuringService.deliver()` 独立决定并留痕。
3. **风门延迟改变可证区间**。`timeline.mjs` 重建路由：`applied`/`position` 给出风门到位时间，加上该温区 `damperDelayMin` 区间得到“热风可用区间”；`position.zone==='transition'` 截断旧区送风。回收热无电表，`energy.mjs` 按路由证据 + 功率区间，在分钟网格上把供应分钟**等份额分给同区在场的 fit**，给出电量/碳区间，并标注 `damper-routing-derived`（可追溯但非计量）。
4. **电表与更正链**。`electric/interval` 是计量证据；带 `replaces` 的重送建立更正链，核算以链尾为准，旧记录保留为 `superseded` 留痕（种子中 `z2b [3.0,3.4]` 被 `z2c [3.3,4.5]` 替代）。
5. **碳合规三态 + 差额/替代**。每件碳足迹给区间：保守上限 ≤ 订单上限为 `within`；乐观下限仍超为 `over`；跨限为 `uncertain`。原件交货遇 `over/uncertain` 默认拒绝（`CARBON_VARIANCE_REQUIRED`），显式 `acceptVariance` 后登记差额（中枢/保守 kgCO₂）。替代件必须同时满足**同族工艺等效、质量就绪、保守碳足迹满足上限**（README 现场约定），通过后签发等效合格证书（`EQ-*`）。
6. **车体承诺优先的电炉窗口**。`capacity.mjs` 在分钟网格上做装箱：总功率 `electric.totalKw=52` 与各温区 `limitsKw`（Z1 46 / Z2 34）为硬约束；所有已进入烘道的车体先生成 `protected-body` 承诺块（连续保持 + 升温余量，默认 20kW），后来的小单只能使用扣除承诺与预留后的剩余窗口，按优先级/交期放置；交期不足以容纳工艺时长的订单判 `protected-late/unmet`。
7. **收据可复核**。`traceReceipt('A27')` 聚合 dock 记录、合同交付、工件固化档案（含各 fit 段/缺口/QC）、完整电表更正链与回收热分摊、风门路由，保证已随货原配件的质量与来源可按原收据复查。

## 种子案例的已验证结论（`npm test` 固化）

- **B8（thin，订单 A 绑定，碳上限 1.7，收据 A27 已于 t197 dock 装车）**：Z2/r8 仅有 6 分钟达标帧；t148 挪架到 Z1 换 r9，测温 [148,173] 包络 145–150，连续 25 ≥ 23，**t171 可证完成**，QC pass@174。碳证据含更正电表 z2c（[3.3,4.5] kWh）与两段回收热分摊，CO₂ 区间约 **[1.50, 3.15] kg**，跨越 1.7 上限 → 不能无条件宣称低碳达标。
- **B9（thin，订单 A 声明替代）**：[153,181] 包络 144–148，连续 28 ≥ 23（t176 完成），QC pass@189；电表仅 [1.1,1.4] kWh，保守 CO₂ **0.63 kg ≤ 1.7** → 系统建议并在剧本中执行 **A ← B9 等效替代**（证书 EQ），A27/B8 仍可按原收据复核。
- **B7（body，订单 B，上限 5.2，交期 t230）**：唯一测温帧 [111,125] 153–159 只证 **14/31 分钟**；s6 把回收热风改到 Z1（t138 到位、t146–152 可用）只改变周围条件，**B7 固化不可证、不得终检发货**，需按 Z1 热区补热。
- 端到端剧本（`scripts/demo.mjs`）在 t207–286 接续：合并班次、为 B7 锁车体承诺、新增订单 C/B10（全电加热后碳跨限 → 接受差额 VAR）、D/B11（车体补热准时交付）、晚到 E/B12 与 F/B13（剩余 Z2 窗口均够）、G/B14 晚到车体（承诺完成 t340 晚于交期 t300 → 判不可按现交期接），并让风门 s7 改回 Z2。最终报告即 `reports/demo-report.md`。

## 目录

```
inspect-inputs.mjs / .test.mjs     原有输入读取器与测试（保持可用）
inputs/
  site.json / telemetry.json        现场资料与设备来件（种子案例）
  plan.json                         可选排产参数
src/
  lib/range.mjs                     区间/时间区间工具
  lib/timeline.mjs                  事件归一化、风门路由重建、在位区间、回收份额分配
  lib/cure.mjs                      测温包络 → 连续保持段 → 固化可证判定
  lib/energy.mjs                    电表更正链、回收估算、碳区间、来源证书
  lib/capacity.mjs                  车体承诺与电炉窗口分钟网格装箱
  lib/service.mjs                   CuringService：登记/反馈/动作/交货决策/查询/持久化
  lib/simulator.mjs                 模拟烘道+电表+测温架+风门+QC+dock（分钟步进，同一消息模式）
  report.mjs                        终端文本 / Markdown 报告
  demo-scenario.mjs                 端到端剧本与不变量自检（CLI/HTTP/测试复用）
  cli.mjs                           analyze / demo / query / init / serve
  server.mjs                        零依赖 HTTP JSON API + 看板托管
web/index.html                      单页本地看板
scripts/demo.mjs                    演示入口（写 reports/ 与 data/）
test/*.test.mjs                     领域规则、剧本、HTTP、CLI、模拟器测试
reports/demo-report.{md,json}       最近一次演示产出
data/project.json                   演示项目状态（可被 serve 载入）
```

## 接入真实设备 / 外部脚本

两种方式，都走同一取证管道：

1. **HTTP 来件**：`POST /api/ingest`，body 为 `{"event": {...}}` 或 `{"events": [...]}`，事件结构与 `inputs/telemetry.json` 中一致；服务即时重建全部结论。
2. **进程内适配**：把设备网关收到的消息转成同样的事件对象调用 `svc.ingest(event)`；模拟设备见 `src/lib/simulator.mjs`（可作为真实驱动适配器的模板：温度模型可替换为真实读数，事件 schema 不变）。

主要 API：`GET /api/summary|board|deliveries|energy|window|parts|receipt/:id|part/:id`；`POST /api/ingest|parts|orders|actions|reservations|deliver|demo|save`。交货接口在碳门槛不满足时返回 `409 CARBON_VARIANCE_REQUIRED` 并带评估，替代件不满足排放上限返回 `422`。

## 本地检查（原脚手架说明仍然有效）

使用 Node.js 22。读取工具会显示资料段、设备和来件数，可传入另一份包含两种 JSON 的目录：

```sh
node inspect-inputs.mjs
node inspect-inputs.mjs /path/to/inputs
npm test
```

现有测试检查载荷读取、备用目录及坏记录提示；新增测试覆盖上述全部领域规则与演示结论。设备动作由本地合成数据和仿真定义，不访问网络。
