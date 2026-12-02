# 固化排产与低碳工件交割

烘道、车架、工件测温及发货均使用合成数据。

## 现场资料

- inputs/site.json 是设备能力、场地图和现场登记资料，字段按所在设备的单位读。
- inputs/telemetry.json 是设备观测来件。receivedAt 是网关收件时间，device 标识发送端，type 标识消息，payload 内的 at、readingAt、observedAt、sampleAt 或区间起止是设备观测时间。时间从场景起点按分钟计算，各资料使用同一时间轴。原样保留补报与重送。

工件温度从同一工件架位转换中取证，fit 为装载代次，换架后保留既有有效热史及中断。风门到位至热风可用还有不同的分钟区间。回收热和电炉功率为 kW，排放因子为 kg CO₂/kWh，区间电量以 kWh 计。终检的 finish 是现场的质量见证，签货仍要求客户合同放行。可替代件要满足同族质量和排放上限。

## 本地检查

使用 Node.js 22。读取工具会显示资料段、设备和来件数，可传入另一份包含两种 JSON 的目录。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

现有测试检查载荷读取、备用目录及坏记录提示。设备动作由本地合成数据和仿真定义。
