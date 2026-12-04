# bn 期权 Agent（Chrome 插件）

在 **Binance 期权页**上叠加一个分析侧栏 + 页面级信息条：行内 IV/Γ 分位徽标、五指标百分比轴条、顶部事件流滚动条、导航栏宏观信息板、可拖动三要素评估浮窗、悬停对照卡、按 Δ/Θ/IV 三要素组织的洞察、持仓复盘（每日盈亏月历 + 逐笔 setup 归因）、BS 定价器、DeepSeek 对话。**只读：不碰账户、不下单、不改页面数据。**

当前版本 v0.22.0（[Release](../../releases) 提供打包 zip）。

![洞察侧栏](screenshots/insight.png)

![链表轴条](screenshots/chain.png)

## 它能做什么

| 位置 | 能力 |
|---|---|
| 顶部事件流条 | 32→38px 横向滚动条（悬停暂停），只滚**时间性内容**：非农 / FOMC / CPI / PCE / 到期交割，每条带实时倒计时；按重要性配色（24h 内红底、宏观琥珀、到期/交割蓝、假日灰）；悬停事件弹详情卡（名称/时间/倒计时/说明） |
| 导航栏信息板 | 注入顶部导航「更多」之后的空白区（随 header 布局自适应任意屏幕尺寸）：美股状态灯 + **秒级开盘倒计时**、恐贪、VIX、上证、USDCNY、**最近事件倒计时**；「宏观 ▾」悬停出完整网格（美股 4 指数 / 中国 7 项 / 加密情绪）；面板放不下时按优先级自动收起 chip，宏观与倒计时永不隐藏 |
| 三要素评估浮窗 | 侧栏「⇱ 浮窗」打开，**可拖动**（位置记忆）：三根立体竖柱（Δ 净敞口 / Θ 损耗占比 / IV−RV30）按幅度填充 + 状态 badge，四项明细（DTE 阶段 / ATM Δ / 打平需现货 / ATM IV+24h 分位），匹配打法结论；与洞察页同口径 |
| 行权价行内徽标 | `C低/P低`（IV 链内最低 25%）/ `C拥/P拥`（最高 30%）/ `Γ`（Gamma 前 10%，墙候选）/ `✦`（成交量 ≥3×中位数）；单元格左右色条（左=Call 右=Put，绿低红拥）扫读 |
| 五指标百分比轴条 | **Δ/Θ/V/Γ/OI** 五个指标以淡色轴条直接填充对应字段单元格（从左缘按占比填充），右下角数值角标：**Δ**=绝对 delta 敞口（深实值满格）、**Θ**=\|theta\| 链内分位、**V**=IV 分位（绿=低估红=拥挤）、**Γ**=gamma 链内排名（≥90% 金色=墙候选）、**OI**=该合约持仓量占同侧该到期合计的百分比；宽布局落在 Vega/Gamma/Theta 真实列，窄布局 V→标记/IV、Γ→Delta 自动回退；V/Γ 由**列头开关**（黄色 V/Γ 小按钮）控制，Δ/Θ/OI 常显；随行情刷新自动重绘 |
| 悬停行权价 | 结构化对照卡：C/P 结论、IV 位置条、**Γ$/V$ 字段旁标注 Γ/V 分位与分区**、价差、Δ、成交异动标签；「问 agent 这一档」带上下文开聊 |
| 洞察 | 宏观卡（**美股开盘中/盘前/盘后 + 秒级倒计时大钟** / 恐贪 / 稳定币 / SPX·NDX·VIX·DXY / 30 日相关性）→ **中国宏观块**（akshare：上证/沪深300/创业板、USDCNY 中间价、国债10Y、CPI 同比、PMI）→ 今日环境检查（Δ/Θ/IV 三行 ✓—✗ + 匹配打法）→ 三要素卡（结论特大红字）→ 期限结构 / 25Δ 偏斜 / IV 异动 / IV 拥挤低估 |
| 对话 | 按**期权标的分线程**（ETHUSDT / BTCUSDT…），DeepSeek 结构化输出（结论 + 编号依据 + 风险），回复可一键定位行权价；记录本地持久化 |
| 持仓 | 持仓 / 盈亏 / 逐笔三个子页签：资金四格（原始权益/总盈利/总手续费/未实现盈亏）、每日盈亏月历（**默认显示最近有成交的月份**，可翻月，点日期筛选逐笔）、逐笔 FIFO 归因 + setup 自动建议（区间/回弹/IV 定价/波段），可人工改标签 |
| 定价器 | 单合约 BS定价：Mark vs 公平价、IV/现货阶梯、目标价反推、到期盈亏平衡与风险中性概率、自己的全部成交 |
| 报告 | 一键 AI 报告（概览/定价/波动率/Greeks/时效） |

## 依赖：本机数据服务

插件本身**没有数据源**——它把页面状态（标的/到期/行权价定位）发给本机面板，行情、Greeks、持仓与历史都来自本机的 bn-面板（`127.0.0.1:8501`）。这是刻意设计：页面 DOM 里没有 IV 分位、Γ 分位、FIFO 归因这些衍生字段，而且 React 虚拟滚动会冲掉注入节点。

**需要先跑起 bn-面板**：

```bash
docker compose up -d   # 在 bn-面板目录，暴露 127.0.0.1:8501
```

bn-面板本体未随本仓库发布；`/api/ext/*` 的接口契约见下文，按契约可以实现自己的数据后端。

## 安装教程（无需编程基础，约 3 分钟）

> 本插件不上架 Chrome 商店，采用「开发者模式 + 加载文件夹」方式安装——这是 Chrome 官方支持的功能，装一次长期可用。

### 第 0 步：先跑数据服务（必需）

插件的所有数据来自本机的 bn-面板，没跑它侧栏会一直显示"未连接"：

```bash
cd bn-面板目录 && docker compose up -d
```

验证：浏览器打开 `http://127.0.0.1:8501/api/health`，看到 `{"ok":true,...}` 即成功。

### 第 1 步：下载并解压插件

1. 打开本仓库的 [Releases 页面](../../releases)
2. 下载最新的 `bn-options-agent-vX.Y.Z.zip`
3. 解压，得到一个 `bn-options-agent` **文件夹**（里面应有 `manifest.json`、`content.js` 等文件）
4. 把这个文件夹放到不会被误删的位置（如「文档」目录）。**注意：之后不要移动/重命名/删除它**，Chrome 会持续从这个文件夹读取插件

### 第 2 步：开启 Chrome 开发者模式

1. Chrome 地址栏输入 `chrome://extensions` 回车
2. 打开页面**右上角**的「开发者模式」开关

### 第 3 步：加载插件

1. 点左上角出现的「**加载已解压的扩展程序**」按钮
2. 在文件选择框里**选中解压出的 `bn-options-agent` 文件夹本身**（不是 zip，不是里面某个文件），点「选择」
3. 列表里出现「**bn 期权 Agent**」卡片即安装成功

### 第 4 步：打开期权页

1. 打开 `https://www.binance.com/zh-CN/eoptions/BTCUSDT`（或 `ETHUSDT`）；页面已开着就刷新一次
2. 右侧出现「期权 Agent」侧栏，左上角状态灯**变绿** = 一切就绪

### 第 5 步：配置（可选）

- 侧栏右上 **⚙**：填 Binance 只读 key（用持仓/逐笔功能）、DeepSeek key（用对话/报告），都可以先「测试」再保存
- 只读 key 请在 Binance 后台单独创建，**不要开交易权限**

### 常见问题

| 现象 | 处理 |
|---|---|
| 打开期权页没有侧栏 | 确认 URL 是 `/eoptions/...`；刷新页面；`chrome://extensions` 里插件处于「已启用」 |
| 侧栏红点「agent 未连接」 | bn-面板没在跑，执行第 0 步；跑起来后侧栏自动恢复，无需刷新 |
| 持仓/逐笔空白 | 到 ⚙ 配置 Binance 只读 key（只需读取权限） |
| 对话/报告报"未配置" | 到 ⚙ 配置 DeepSeek key |
| 更新到新版本 | 下载新 zip → 解压覆盖原文件夹 → `chrome://extensions` 点插件卡片上的刷新 ↻ → 刷新期权页 |
| 想卸载 | `chrome://extensions` → 插件卡片「移除」，再删掉解压的文件夹 |

## 配置要求

## 后端接口契约（`/api/ext/*`）

实现这些端点即可驱动本插件，不需要 bn-面板本体。

| 端点 | 说明 |
|---|---|
| `GET /api/ext/chain?underlying=&expiry=` | Call/Put 合并链：每行 `{strike, call, put}`；每腿字段见「链腿字段」；行级 flags（`iv_rich/iv_cheap/gamma_wall/vol_spike/spread_wide/no_quote`）+ 摘要（`atm/wall/counts/volclock/events/config`）。**`events` 最多 8 条**（`{name, dt, note, seconds}`，供事件流条与临近倒计时） |
| `GET /api/ext/iv?underlying=&expiry=` | `atm`（IV/微笑/期限/24h 分位、ΔIV 1h/24h）、`term`（各到期 ATM IV）、`skew`（25Δ/10Δ）、`rv`（RV7/RV30/VRP）、`movers`（IV 异动榜）、`fng`、`stables`、`macro`（美股指数 + 30 日相关性）、`macroCn`（中国宏观：A股指数/USDCNY/国债10Y/CPI/PMI，akshare） |
| `GET /api/ext/review?days=30` | `account/positions/combo`、`daily`（UTC+8 每日 realized+手续费）、`trades`（FIFO 逐笔归因）、`by_setup`、`principal/total_pnl` |
| `GET /api/ext/price?symbol=&target=` | `mark/bs_market/iv_market/delta/vega/theta`、`iv_ladder/spot_ladder`、`target`（反推 IV/现货/盈亏平衡/概率）、`fills` |
| `POST /api/ext/chat` | 入参 `{underlying, expiry, symbol?, question, history}` → 出参 `{verdict, points[], risk, actions:[{type:"highlight",symbols[]}]}` |
| `POST /api/ext/tag` | `{key, setup}` 写入/清除逐笔人工标签（空=恢复自动建议） |

**链腿字段**：`symbol/strike/cp/mark/bid/ask/iv_mid/iv_percentile/zone_vega/gamma_rank/zone_gamma/delta/delta_usd/gamma_usd/vega_usd/theta_usd/tte_year/vol/amount/spread_pct/flags/delta_gauge/theta_rank/oi_share/oi_usd`（后四个供五指标轴条：`delta_gauge`=|delta|×100、`theta_rank`=|theta| 链内分位 0-1、`oi_share`=OI 占同侧该到期合计的百分比、`oi_usd`=持仓量 USDT）。

## 实机截图

| | |
|---|---|
| ![洞察](screenshots/insight.png) | ![信息条与浮窗](screenshots/tfwin.png) |
| 洞察：宏观 + 环境检查 + 三要素 | 顶部事件流条 + 导航栏信息板 + 三要素浮窗 |
| ![盈亏月历](screenshots/pnl.png) | ![逐笔归因](screenshots/trades.png) |
| 盈亏：每日盈亏 + 月历（目标 $200/天） | 逐笔：FIFO 归因 + setup 自动建议可改 |
| ![持仓](screenshots/positions.png) | ![定价](screenshots/price.png) |
| 持仓：资金四格 + 持仓列表 | 定价：BS 定价 + 目标价反推 + 阶梯 |
| ![对话](screenshots/chat.png) | ![报告](screenshots/report.png) |
| 对话：按标的分线程，结构化输出 | 报告：一键 AI 报告 |
| ![配置](screenshots/config.png) | |
| 配置：只读 key + DeepSeek key，可测试 | |

## 配置要求

| 配置 | 用途 | 缺省行为 |
|---|---|---|
| Binance 只读 key/secret | 持仓 / 盈亏 / 逐笔 / 我的成交 | 相关区块提示未配置；链数据与洞察不受影响 |
| DeepSeek key | 对话与 AI 报告 | 退回规则引擎，洞察与定价器不受影响 |

## 调试

`content.js` 顶部 `const DEBUG = false` 改 `true`，控制台过滤 `[bn-agent]`。
Binance 页面改版时优先检查 `strikeCells()`（行权价定位）与 `sectionDate()`（区块日期提取）。

## 结构

| 文件 | 作用 |
|---|---|
| `manifest.json` | MV3；content script 只匹配 Binance 期权页 |
| `background.js` | 唯一网络出口：转发到 `127.0.0.1:8501`（`host_permissions` 绕过 CORS），带 8 秒链缓存 |
| `content.js` | 页面状态识别、行权价定位、徽标/色条/悬停卡、Shadow DOM 侧栏全部 UI |
| `icons/` `screenshots/` | 图标与实机截图 |

## 许可

MIT
