# bn 期权 Agent（Chrome 插件）

在 **Binance 期权页**上叠加一个分析侧栏：行内 IV/Γ 分位徽标、悬停对照卡、按 Δ/Θ/IV 三要素组织的洞察、持仓复盘（每日盈亏月历 + 逐笔 setup 归因）、BS 定价器、DeepSeek 对话。**只读：不碰账户、不下单、不改页面数据。**

![洞察侧栏](screenshots/insight.png)

## 它能做什么

| 位置 | 能力 |
|---|---|
| 行权价行内徽标 | `C低/P低`（IV 链内最低 25%）/ `C拥/P拥`（最高 30%）/ `Γ`（Gamma 前 10%，墙候选）/ `✦`（成交量 ≥3×中位数）；单元格左右色条（左=Call 右=Put，绿低红拥）扫读 |
| 悬停行权价 | 结构化对照卡：C/P 结论、IV 位置条、**Γ$/V$ 字段旁标注 Γ/V 分位与分区**、价差、Δ、成交异动标签；「问 agent 这一档」带上下文开聊 |
| 洞察 | 宏观卡（恐贪 / 稳定币 / SPX·NDX·VIX·DXY / 30 日相关性）→ 今日环境检查（Δ/Θ/IV 三行 ✓—✗ + 匹配打法）→ 三要素卡（结论特大红字）→ 期限结构 / 25Δ 偏斜 / IV 异动 / IV 拥挤低估 |
| 对话 | 按**期权标的分线程**（ETHUSDT / BTCUSDT…），DeepSeek 结构化输出（结论 + 编号依据 + 风险），回复可一键定位行权价；记录本地持久化 |
| 持仓 | 持仓 / 盈亏 / 逐笔三个子页签：资金四格（原始权益/总盈利/总手续费/未实现盈亏）、每日盈亏月历（点日期筛选逐笔）、逐笔 FIFO 归因 + setup 自动建议（区间/回弹/IV 定价/波段），可人工改标签 |
| 定价器 | 单合约 BS定价：Mark vs 公平价、IV/现货阶梯、目标价反推、到期盈亏平衡与风险中性概率、自己的全部成交 |
| 报告 | 一键 AI 报告（概览/定价/波动率/Greeks/时效） |

## 依赖：本机数据服务

插件本身**没有数据源**——它把页面状态（标的/到期/行权价定位）发给本机面板，行情、Greeks、持仓与历史都来自本机的 bn-面板（`127.0.0.1:8501`）。这是刻意设计：页面 DOM 里没有 IV 分位、Γ 分位、FIFO 归因这些衍生字段，而且 React 虚拟滚动会冲掉注入节点。

**需要先跑起 bn-面板**：

```bash
docker compose up -d   # 在 bn-面板目录，暴露 127.0.0.1:8501
```

bn-面板本体未随本仓库发布；`/api/ext/*` 的接口契约见下文，按契约可以实现自己的数据后端。

## 安装插件（unpacked）

1. `chrome://extensions` → 开发者模式 → 加载已解压的扩展程序 → 选择本目录
2. 打开 `https://www.binance.com/zh-CN/eoptions/BTCUSDT`（或 `ETHUSDT`），已打开则刷新
3. 侧栏状态灯变绿 = 已连上本机面板；变红时侧栏会给出启动命令

配置（Binance 只读 key / DeepSeek key）在侧栏右上 ⚙，保存走面板 `/api/settings`；key 只回显末 4 位，输入留空 = 不修改。

## 后端接口契约（`/api/ext/*`）

实现这些端点即可驱动本插件，不需要 bn-面板本体。

| 端点 | 说明 |
|---|---|
| `GET /api/ext/chain?underlying=&expiry=` | Call/Put 合并链：每行 `{strike, call, put}`；每腿字段见「链腿字段」；行级 flags（`iv_rich/iv_cheap/gamma_wall/vol_spike/spread_wide/no_quote`）+ 摘要（`atm/wall/counts/volclock/events/config`） |
| `GET /api/ext/iv?underlying=&expiry=` | `atm`（IV/微笑/期限/24h 分位、ΔIV 1h/24h）、`term`（各到期 ATM IV）、`skew`（25Δ/10Δ）、`rv`（RV7/RV30/VRP）、`movers`（IV 异动榜）、`fng`、`stables`、`macro`（美股指数 + 30 日相关性） |
| `GET /api/ext/review?days=30` | `account/positions/combo`、`daily`（UTC+8 每日 realized+手续费）、`trades`（FIFO 逐笔归因）、`by_setup`、`principal/total_pnl` |
| `GET /api/ext/price?symbol=&target=` | `mark/bs_market/iv_market/delta/vega/theta`、`iv_ladder/spot_ladder`、`target`（反推 IV/现货/盈亏平衡/概率）、`fills` |
| `POST /api/ext/chat` | 入参 `{underlying, expiry, symbol?, question, history}` → 出参 `{verdict, points[], risk, actions:[{type:"highlight",symbols[]}]}` |
| `POST /api/ext/tag` | `{key, setup}` 写入/清除逐笔人工标签（空=恢复自动建议） |

**链腿字段**：`symbol/strike/cp/mark/bid/ask/iv_mid/iv_percentile/zone_vega/gamma_rank/zone_gamma/delta/delta_usd/gamma_usd/vega_usd/theta_usd/tte_year/vol/amount/spread_pct/flags`。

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
