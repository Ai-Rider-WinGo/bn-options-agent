/*
 * bn 期权 Agent —— content script
 *
 * 只做三件事：
 *   1) 读页面状态（URL 的标的、每个期权链区块的到期日、行权价单元格）
 *   2) 把 bn-面板 的链数据以徽标 / 悬浮卡 / 侧栏的形式叠加回页面
 *   3) 侧栏里的对话与报告（请求经 background 转发到 127.0.0.1:8501）
 *
 * 只读：不拦截页面网络、不修改页面数据、不发任何交易请求。
 * 页面 DOM 用「行权价文本 + 单元格尺寸」双条件定位，不依赖 Binance 的哈希类名。
 */
(() => {
  'use strict';
  if (!location.pathname.includes('/eoptions/')) return;
  if (document.getElementById('bn-agent-host')) return;

  // ---------------------------------------------------------------- 常量与工具
  const DEFAULT_WIDTH = window.innerWidth < 1280 ? 360 : 400;
  const MIN_WIDTH = 320;
  const MAX_WIDTH = 620;
  const REFRESH_MS = 15000;
  const STRIKE_TAG_H = 48; // 行权价单元格固定 48px（Binance 当前布局）

  const S = {
    underlying: null,
    expiry: null,             // YYMMDD
    data: new Map(),          // exp -> {ts, d}
    inflight: new Map(),      // exp -> true
    cells: new Map(),         // "exp|strike" -> HTMLElement
    rows: new Map(),          // "exp|strike" -> merged row
    online: null,             // true/false/null
    err: null,
    collapsed: false,
    width: DEFAULT_WIDTH,
    theme: 'dark',
    tab: 'insight',
    chat: [],                 // 当前标的线程的消息
    chatThreads: {},
    chatThread: null,
    sending: false,
    selected: null,           // {exp, strike, side, symbol}
    hover: null,              // {exp, strike}
    report: null,
    reportBusy: false,
    pos: null,
    posErr: null,
    posTs: 0,
    review: null,
    price: null,
    iv: null,
    ivTs: 0,
    ivInflight: null,
    calMonth: null,
    calDay: null,
    posTab: 'hold',
    snapBySec: new Map(),
    showVpct: false,
    showGpct: false,
    lastHref: location.href,
  };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const q = (tip) => `<span class="zz-help" data-tip="${esc(tip)}">?</span>`;
  const isNum = (v) => typeof v === 'number' && isFinite(v);
  const fmtNum = (v, d = 2) => (isNum(v) ? v.toLocaleString('en-US', { maximumFractionDigits: d }) : '—');
  const fmtMoney = (v) => (isNum(v) ? v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—');
  const fmtSigned = (v) => (isNum(v) ? (v >= 0 ? '+' : '-') + fmtMoney(Math.abs(v)) : '—');
  const fmtPct = (v, d = 1) => (isNum(v) ? (v * 100).toFixed(d) + '%' : '—');
  const fmtIv = (v, d = 1) => (isNum(v) ? (v * 100).toFixed(d) + '%' : '—');
  const fmtQ = (v) => {
    if (!isNum(v)) return '—';
    const a = Math.abs(v);
    return a >= 1000 ? v.toLocaleString('en-US', { maximumFractionDigits: 1 }) : v.toFixed(a >= 10 ? 1 : 2);
  };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function send(msg) {
    return new Promise((resolve) => {
      try {
        if (!chrome || !chrome.runtime || !chrome.runtime.id) {
          resolve({ error: { code: 'stale', message: '插件已更新，刷新页面生效' } });
          return;
        }
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ error: { code: 'offline', message: '后台无响应（插件更新后请刷新页面）' } });
            return;
          }
          resolve(resp || { error: { code: 'empty', message: '空响应' } });
        });
      } catch (e) {
        resolve({ error: { code: 'stale', message: String(e).slice(0, 120) } });
      }
    });
  }

  // ---------------------------------------------------------------- 页面状态
  function underlyingFromUrl() {
    const m = location.pathname.match(/([A-Z]{2,10}USDT)\b/i);
    return m ? m[1].toUpperCase() : null;
  }

  function sections() {
    return Array.from(document.querySelectorAll('.market-tables'));
  }

  function sectionDate(sec) {
    const h = sec.querySelector('.sticky');
    if (h) {
      const m = (h.textContent || '').match(/\d{4}-\d{2}-\d{2}/);
      if (m) return m[0];
    }
    const els = sec.querySelectorAll('div');
    for (const el of els) {
      if (el.children.length) continue;
      const t = (el.textContent || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
    }
    return null;
  }

  function dateToExp(d) {
    const [y, m, dd] = d.split('-');
    return y.slice(2) + m + dd;
  }

  function expToDate(exp) {
    if (!exp || exp.length !== 6) return exp || '';
    return '20' + exp.slice(0, 2) + '-' + exp.slice(2, 4) + '-' + exp.slice(4, 6);
  }

  // 行权价单元格：文本命中纯数字，向上不超过 4 层找到 48px 高的单元格
  function strikeCells(sec) {
    const out = [];
    // 只取行权价标签候选（t-subtitle2 + text-PrimaryText），避免遍历整表所有 div
    const nodes = sec.querySelectorAll('div.t-subtitle2.text-PrimaryText');
    for (const el of nodes) {
      if (el.children.length) continue;
      const t = (el.textContent || '').trim();
      if (!/^\d{1,3}(,\d{3})*$/.test(t)) continue;
      let cell = el.parentElement;
      let depth = 0;
      while (cell && depth < 4) {
        const cc = typeof cell.className === 'string' ? cell.className : '';
        if (cc.includes('h-[' + STRIKE_TAG_H + 'px]')) break;
        cell = cell.parentElement;
        depth += 1;
      }
      if (!cell || cell.closest('.zz-badges')) continue;
      const w = cell.clientWidth;
      if (w < 90 || w > 170) continue;
      out.push({ cell, strike: Number(t.replace(/,/g, '')), node: el });
    }
    return out;
  }

  function findStrikeCellFromEvent(target) {
    let el = target;
    for (let i = 0; i < 8 && el; i += 1) {
      if (el.nodeType === 1) {
        const cls = typeof el.className === 'string' ? el.className : '';
        if (cls.includes('h-[' + STRIKE_TAG_H + 'px]') && el.closest('.market-tables')) {
          const txt = (el.textContent || '').trim();
          if (/^\d{1,3}(,\d{3})*$/.test(txt)) return { cell: el, strike: Number(txt.replace(/,/g, '')) };
        }
      }
      el = el.parentElement;
    }
    return null;
  }

  // ---------------------------------------------------------------- 徽标（页面 DOM，内联样式）
  function tagColors() {
    if (S.theme === 'light') {
      return {
        cheap: ['rgba(10,157,99,.14)', '#0a7a4d'],
        rich: ['rgba(217,45,67,.12)', '#c32236'],
        wall: ['rgba(192,138,0,.16)', '#8a6400'],
        hot: ['rgba(192,106,0,.14)', '#a35a00'],
        dim: ['rgba(60,69,82,.10)', '#3c4552'],
      };
    }
    return {
      cheap: ['rgba(14,203,129,.18)', '#0ecb81'],
      rich: ['rgba(246,70,93,.18)', '#f6465d'],
      wall: ['rgba(252,213,53,.18)', '#fcd535'],
      hot: ['rgba(247,147,26,.20)', '#f7931a'],
      dim: ['rgba(146,154,165,.16)', '#929aa5'],
    };
  }

  function makeTag(text, kind, compact) {
    const colors = tagColors();
    const [bg, fg] = colors[kind] || colors.dim;
    const sp = document.createElement('span');
    sp.textContent = text;
    sp.style.cssText = 'display:inline-block;padding:0 ' + (compact ? '2px' : '4px') +
      ';border-radius:4px;font:700 13px/15px BinanceNova,-apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:.01em;background:' +
      bg + ';color:' + fg + ';';
    return sp;
  }

  // 单元格左右色条：左=Call 贵贱，右=Put 贵贱（一眼扫读）
  function ensureStrip(cell, side, r) {
    const cls = side === 'call' ? 'zz-strip-l' : 'zz-strip-r';
    let s = null;
    for (const ch of cell.children) if (ch.classList && ch.classList.contains(cls)) s = ch;
    if (!s) {
      s = document.createElement('i');
      s.className = 'zz-strip ' + cls;
      s.style.cssText = 'position:absolute;top:6px;bottom:6px;width:4px;border-radius:2px;pointer-events:none;';
      s.style[side === 'call' ? 'left' : 'right'] = '2px';
      cell.appendChild(s);
    }
    const v = r ? verdictOf(r) : null;
    const up = S.theme === 'light' ? '#0a9d63' : '#0ecb81';
    const down = S.theme === 'light' ? '#d92d43' : '#f6465d';
    s.style.background = v === 'cheap' ? up : v === 'rich' ? down : 'transparent';
  }

  function verdictOf(r) {
    const p = r && r.iv_percentile;
    if (!isNum(p)) return null;
    if (p >= 0.70) return 'rich';
    if (p <= 0.25) return 'cheap';
    return null;
  }

  // 徽标重建签名：只关心"结论类别"，IV 秒级波动不触发 DOM 重建
  function badgeSig(r) {
    if (!r) return '-';
    const flags = r.flags || [];
    return (verdictOf(r) || '-')
      + (flags.some((f) => f.code === 'gamma_wall') ? 'W' : '')
      + (flags.some((f) => f.code === 'vol_spike') ? 'H' : '');
  }

  function annotateSection(sec, exp) {
    const hit = S.data.get(exp);
    if (!hit) return;
    // 快速路径：数据/主题/列结构没变，且注入的轴条还在（数量与上轮一致）→ 整段跳过。
    // React 清掉注入物时数量会对不上，自动落回全量重绘。绝大多数扫描轮次走这里。
    const quickSig = [hit.ts, S.theme, innerWidth, S.showVpct ? 1 : 0, S.showGpct ? 1 : 0].join('|');
    if (sec.dataset.zzSig === quickSig) {
      const n = sec.querySelectorAll('.zz-bar-d').length;
      if (n > 0 && n === Number(sec.dataset.zzBarN || -1)) return;
    }
    const byStrike = new Map((hit.d.chain || []).map((r) => [r.strike, r]));
    // 列头文本（排除注入按钮字符）→ V/Γ 分位的落点列索引
    const items = [...sec.querySelectorAll('.header-item.market-table-column')];
    const baseText = (item) => {
      let s = '';
      for (const n of item.childNodes) {
        if (n.nodeType === 1 && n.classList && n.classList.contains('zz-hbtn')) continue;
        s += n.textContent || '';
      }
      return s.replace(/\s+/g, ' ').trim();
    };
    const texts = items.map(baseText);
    const N = Math.floor(texts.length / 2);
    // 宽布局用 Vega/Gamma/Theta；窄布局中文是「标记/IV」，英文是 Mark/IV；Gamma 落点退到 Delta
    const pickName = (names) => {
      for (const n of names) if (texts.indexOf(n) >= 0) return n;
      return null;
    };
    const vName = pickName(['Vega', '标记/IV', 'Mark/IV']);
    const gName = pickName(['Gamma', 'Delta']);
    const dName = pickName(['Delta']);
    const tName = pickName(['Theta']);
    const oName = pickName(['持仓量(USDT)', 'OI (USDT)', 'OI(USDT)', '持仓量']);
    const idxOf = (name) => (name == null ? -1 : texts.indexOf(name));
    const idxOfP = (name) => (name == null ? -1 : texts.indexOf(name, N) - N);
    const vC = idxOf(vName), gC = idxOf(gName), dC = idxOf(dName), tC = idxOf(tName), oC = idxOf(oName);
    const vP = idxOfP(vName), gP = idxOfP(gName), dP = idxOfP(dName), tP = idxOfP(tName), oP = idxOfP(oName);
    // 每轮先清掉本区块所有轴条/角标再逐行重画（React 重建单元格后自修复；含旧版残留的线类）
    for (const ln of sec.querySelectorAll('.zz-bars, .zz-chips, .zz-vline, .zz-gline')) ln.remove();
    const THEME = S.theme === 'light';
    const PALE = {
      d: THEME ? 'rgba(59,110,242,.12)' : 'rgba(77,142,255,.15)',
      t: THEME ? 'rgba(214,40,57,.09)' : 'rgba(246,70,93,.11)',
      v: THEME ? 'rgba(192,138,0,.12)' : 'rgba(252,213,53,.12)',
      g: THEME ? 'rgba(176,130,0,.13)' : 'rgba(240,185,11,.14)',
      o: THEME ? 'rgba(10,122,77,.09)' : 'rgba(14,203,129,.10)',
    };
    const DIM = THEME ? '#3c4552' : '#aab4c2';
    // 表头中心 x 每轮只读一次（原来每个 locate 都读）
    const hCenters = items.map((h) => {
      const r = h.getBoundingClientRect();
      return r.left + r.width / 2;
    });
    // 每侧「行→单元格」几何索引：每轮每侧只读一次 rect。
    // 原实现 locate() 对每个指标都遍历整侧单元格读 rect（行×侧×5指标×列 ≈ O(n²) 强制布局），
    // 是单次扫描 ~150ms 的主因。
    const geoCache = new Map();
    const sideGeo = (el) => {
      let byTop = geoCache.get(el);
      if (byTop) return byTop;
      byTop = new Map();
      for (const c of el.querySelectorAll('.market-table-column')) {
        const r = c.getBoundingClientRect();
        const t = Math.round(r.top);
        let arr = byTop.get(t);
        if (!arr) { arr = []; byTop.set(t, arr); }
        arr.push({ c, center: r.left + r.width / 2, top: r.top });
      }
      geoCache.set(el, byTop);
      return byTop;
    };
    // 页外区块跳过重绘制（滚动回来时 scroll 事件会重新触发扫描）
    const secRect = sec.getBoundingClientRect();
    const heavyOk = secRect.bottom > -1200 && secRect.top < innerHeight + 1200;
    // 读阶段：先一次性读完所有行权价单元格 top，避免读写交错触发逐行 layout
    const strikes = strikeCells(sec);
    const strikeTops = strikes.map((s) => (heavyOk ? s.cell.getBoundingClientRect().top : 0));
    for (let si = 0; si < strikes.length; si++) {
      const { cell, strike } = strikes[si];
      const row = byStrike.get(strike);
      const key = exp + '|' + strike;
      S.cells.set(key, cell);
      if (!row) continue;
      S.rows.set(key, row);
      // 左右色条不依赖徽标签名，始终校准
      ensureStrip(cell, 'call', row.call);
      ensureStrip(cell, 'put', row.put);
      if (heavyOk) {
        const cellTop = strikeTops[si];
        const rowEl = cell.closest('.flex.flex-1');
        if (rowEl && rowEl.children.length >= 3) {
          const sides = [
            { el: rowEl.children[0], row: row.call, ix: { v: vC, g: gC, d: dC, t: tC, o: oC } },
            { el: rowEl.children[rowEl.children.length - 1], row: row.put, ix: { v: N + vP, g: N + gP, d: N + dP, t: N + tP, o: N + oP } },
          ];
          for (const sd of sides) {
            if (!sd.el || !sd.row) continue;
            const byTop = sideGeo(sd.el);
            const locate = (hIdx) => {
              if (hIdx < 0 || hIdx >= items.length) return null;
              const hc = hCenters[hIdx];
              let best = null, bestD = Infinity;
              for (const [t, arr] of byTop) {
                if (Math.abs(t - cellTop) >= 5) continue;
                for (const e of arr) {
                  const d = Math.abs(e.center - hc);
                  if (d < bestD) { bestD = d; best = e.c; }
                }
              }
              return bestD <= 28 ? best : null; // 列宽 ~83px：偏差大是平移重复块的「幽灵格」，宁可不画
            };
            const drawMetric = (hIdx, key, pct, label, chipColor) => {
              const target = locate(hIdx);
              if (!target) return;
              let bars = null, chips = null;
              for (const ch of target.children) {
                if (ch.classList.contains('zz-bars')) bars = ch;
                if (ch.classList.contains('zz-chips')) chips = ch;
              }
              if (!bars) {
                // 首次注入时才写 position（避免每轮 getComputedStyle 强制样式重算）
                target.style.position = 'relative';
                bars = document.createElement('div');
                bars.className = 'zz-bars';
                bars.style.cssText = 'position:absolute;left:0;top:0;bottom:0;right:0;overflow:hidden;border-radius:2px;pointer-events:none;';
                target.insertBefore(bars, target.firstChild);
              }
              let bar = bars.querySelector('.zz-bar-' + key);
              if (!bar) {
                bar = document.createElement('i');
                bar.className = 'zz-bar-' + key;
                bar.style.cssText = 'position:absolute;left:0;top:0;bottom:0;width:0;';
                bars.appendChild(bar);
              }
              const w = (pct > 0 ? 2 : 0) + Math.max(0, Math.min(98, pct)) + '%';
              if (bar.style.width !== w) bar.style.width = w;
              const bg = PALE[key];
              if (bar.dataset.bg !== bg) { bar.style.background = bg; bar.dataset.bg = bg; }
              if (!chips) {
                chips = document.createElement('div');
                chips.className = 'zz-chips';
                chips.style.cssText = 'position:absolute;right:1px;bottom:0;display:flex;gap:2px;align-items:flex-end;pointer-events:none;';
                target.appendChild(chips);
              }
              let chip = chips.querySelector('.zz-chip-' + key);
              if (!chip) {
                chip = document.createElement('span');
                chip.className = 'zz-chip-' + key;
                chip.style.cssText = 'font-size:10px;line-height:12px;font-weight:600;white-space:nowrap;padding:0 2px;'
                  + 'border-radius:2px;background:' + (THEME ? 'rgba(255,255,255,.72)' : 'rgba(15,20,26,.6)') + ';';
                chips.appendChild(chip);
              }
              if (chip.textContent !== label) chip.textContent = label;
              if (chip.style.color !== chipColor) chip.style.color = chipColor;
            };
            const rr = sd.row;
            // Δ 敞口（|delta|×100，深实值满格）
            if (isNum(rr.delta_gauge)) {
              drawMetric(sd.ix.d, 'd', rr.delta_gauge, 'Δ' + Math.round(rr.delta_gauge) + '%', DIM);
            }
            // Θ 衰减链内分位（|theta| 的 rank，衰减越集中越高）
            if (isNum(rr.theta_rank)) {
              drawMetric(sd.ix.t, 't', rr.theta_rank * 100, 'Θ' + Math.round(rr.theta_rank * 100) + '%', DIM);
            }
            // V = IV 分位（拥挤/低估着色）
            if (S.showVpct && isNum(rr.iv_percentile)) {
              const vColor = rr.zone_vega === '拥挤区' ? (THEME ? '#c32236' : '#f6465d')
                : rr.zone_vega === '低估区' ? (THEME ? '#0a7a4d' : '#0ecb81') : DIM;
              drawMetric(sd.ix.v, 'v', rr.iv_percentile * 100,
                'V' + Math.round(rr.iv_percentile * 100) + '%', vColor);
            }
            // Γ = Gamma 链内分位（≥90% 金色）
            if (S.showGpct && isNum(rr.gamma_rank)) {
              const wall = rr.gamma_rank >= 0.9;
              drawMetric(sd.ix.g, 'g', rr.gamma_rank * 100,
                'Γ' + Math.round(rr.gamma_rank * 100) + '%', wall ? (THEME ? '#8a6400' : '#fcd535') : DIM);
            }
            // OI 占比（该合约持仓量 / 同侧该到期合计；<10% 保留一位小数）
            if (isNum(rr.oi_share)) {
              drawMetric(sd.ix.o, 'o', rr.oi_share,
                'OI' + (rr.oi_share >= 10 ? Math.round(rr.oi_share) : rr.oi_share.toFixed(1)) + '%', DIM);
            }
          }
        }
      }
      let box = null;
      for (const ch of cell.children) if (ch.classList && ch.classList.contains('zz-badges')) box = ch;
      if (!box) {
        box = document.createElement('div');
        box.className = 'zz-badges';
        box.style.cssText = 'position:absolute;left:0;right:0;bottom:0;display:flex;gap:2px;justify-content:center;align-items:center;pointer-events:none;';
        cell.appendChild(box);
      }
      const sig = exp + '|' + badgeSig(row.call) + '|' + badgeSig(row.put);
      if (box.dataset.sig === sig) continue;
      box.dataset.sig = sig;
      box.textContent = '';
      const cv = row.call ? verdictOf(row.call) : null;
      const pv = row.put ? verdictOf(row.put) : null;
      const tags = [];
      if (cv) tags.push(makeTag('C' + (cv === 'rich' ? '拥' : '低'), cv));
      if (pv) tags.push(makeTag('P' + (pv === 'rich' ? '拥' : '低'), pv));
      const wallAny = ['call', 'put'].some((s) => row[s] && (row[s].flags || []).some((f) => f.code === 'gamma_wall'));
      const hotAny = ['call', 'put'].some((s) => row[s] && (row[s].flags || []).some((f) => f.code === 'vol_spike'));
      if (wallAny) tags.push(makeTag('Γ', 'wall', true));
      if (hotAny) tags.push(makeTag('✦', 'hot', true));
      tags.forEach((t) => box.appendChild(t));
    }
    // 记录签名与注入条数，供下一轮快速路径判定（页面在视口外时条数为 0，避免误判）
    sec.dataset.zzSig = quickSig;
    sec.dataset.zzBarN = String(sec.querySelectorAll('.zz-bar-d').length);
  }

  function clearBadges() {
    document.querySelectorAll('.zz-badges, .zz-strip').forEach((n) => n.remove());
  }

  // 列头分位开关：只在「分位实际落点」的表头出现——宽屏在 Vega/Gamma 列头，窄屏在 Mark/IV/Delta 列头
  function ensureHeaderToggles(sec) {
    const items = [...sec.querySelectorAll('.header-item.market-table-column')];
    if (!items.length) return;
    const baseText = (item) => {
      // 表头文本要排除我们自己注入的按钮字符，否则 'VegaV' 永远匹配不上 'Vega'
      let s = '';
      for (const n of item.childNodes) {
        if (n.nodeType === 1 && n.classList && n.classList.contains('zz-hbtn')) continue;
        s += n.textContent || '';
      }
      return s.replace(/\s+/g, ' ').trim();
    };
    const texts = items.map(baseText);
    const pickName = (names) => {
      for (const n of names) if (texts.indexOf(n) >= 0) return n;
      return null;
    };
    // 宽布局用 Vega/Gamma；窄布局中文是「标记/IV」，英文是 Mark/IV；Gamma 落点退到 Delta
    const vName = pickName(['Vega', '标记/IV', 'Mark/IV']);
    const gName = pickName(['Gamma', 'Delta']);
    for (const item of items) {
      const t = baseText(item);
      const kind = t === vName ? 'V' : t === gName ? 'G' : null;
      if (!kind) {
        // 非落点表头：清掉旧布局残留的按钮
        for (const old of [...item.querySelectorAll('.zz-hbtn')]) old.remove();
        continue;
      }
      let btn = item.querySelector('.zz-hbtn');
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.kind = kind;
        btn.title = '点开/关闭「' + (kind === 'V' ? 'Vega 分位' : 'Gamma 分位') + '」标注';
        item.appendChild(btn);
      }
      const on = kind === 'V' ? S.showVpct : S.showGpct;
      btn.className = 'zz-hbtn' + (on ? ' on' : '');
      btn.textContent = kind;
    }
  }

  function flashStrike(exp, strike) {
    let cell = S.cells.get(exp + '|' + strike);
    if (!cell || !cell.isConnected) {
      // 单元格可能已被 React 重建：按区块 realtime 定位
      const sec = Array.from(document.querySelectorAll('.market-tables')).find((s) => {
        const ds = sectionDate(s);
        return ds && dateToExp(ds) === exp;
      });
      const live = sec && strikeCells(sec).find((x) => x.strike === strike);
      cell = live ? live.cell : null;
    }
    if (!cell) return false;
    try {
      cell.scrollIntoView({ block: 'center', behavior: 'smooth' });
      cell.animate(
        [{ boxShadow: 'inset 0 0 0 2px rgba(252,213,53,.95)' },
          { boxShadow: 'inset 0 0 0 0 rgba(252,213,53,0)' }],
        { duration: 1400, easing: 'ease-out' },
      );
    } catch (e) { /* 动画失败不影响功能 */ }
    return true;
  }

  // ---------------------------------------------------------------- Shadow DOM 骨架
  const host = document.createElement('div');
  host.id = 'bn-agent-host';
  host.style.cssText = 'position:fixed;top:0;right:0;height:100vh;z-index:2147483646;pointer-events:none;';
  document.documentElement.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
:host{all:initial}
*{box-sizing:border-box;margin:0;padding:0}
.wrap{position:fixed;top:0;right:0;height:100vh;display:flex;pointer-events:none;
  --bg:#181a20;--bg2:#1e2329;--bg3:#2b3139;--line:#2b3139;--line2:#474d57;
  --t1:#eaecef;--t2:#929aa5;--t3:#5e6673;
  --yellow:#fcd535;--green:#0ecb81;--red:#f6465d;--orange:#f7931a;--blue:#6ea8ff;
  --w:${DEFAULT_WIDTH}px;
  font-family:BinanceNova,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
  color:var(--t1);-webkit-font-smoothing:antialiased}
.wrap[data-theme="light"]{--bg:#fff;--bg2:#fafafa;--bg3:#f5f5f5;--line:#eaecef;--line2:#d8dce0;
  --t1:#181a20;--t2:#707a8a;--t3:#929aa5}
.resizer{width:5px;cursor:col-resize;pointer-events:auto;flex:0 0 5px;background:transparent}
.resizer:hover{background:linear-gradient(90deg,transparent,rgba(252,213,53,.25))}
.panel{pointer-events:auto;width:var(--w);height:100vh;background:var(--bg);border-left:1px solid var(--line);
  display:flex;flex-direction:column;box-shadow:-18px 0 40px rgba(0,0,0,.22)}
.panel[hidden],.rail[hidden]{display:none}
.head{height:48px;flex:0 0 48px;display:flex;align-items:center;gap:8px;padding:0 10px 0 12px;border-bottom:1px solid var(--line)}
.logo{width:24px;height:24px;border-radius:7px;background:rgba(252,213,53,.14);display:flex;align-items:center;justify-content:center}
.logo svg{width:14px;height:14px}
.brand{font-size:14px;font-weight:600;letter-spacing:.01em}
.brand small{display:block;font-size:10px;font-weight:500;color:var(--t3);letter-spacing:.06em;text-transform:uppercase}
.dot{width:6px;height:6px;border-radius:50%;background:var(--t3);margin-left:2px}
.dot.on{background:var(--green);box-shadow:0 0 0 3px rgba(14,203,129,.12)}
.dot.off{background:var(--red)}
.dot.load{background:var(--yellow);animation:pulse 1.1s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
.grow{flex:1}
.iconbtn{width:24px;height:24px;border:1px solid var(--line);border-radius:6px;background:transparent;color:var(--t2);
  cursor:pointer;display:flex;align-items:center;justify-content:center;font-size:13px;line-height:1}
.iconbtn:hover{border-color:var(--line2);color:var(--t1)}
.ctx{height:32px;flex:0 0 32px;display:flex;align-items:center;gap:6px;padding:0 12px;border-bottom:1px solid var(--line);
  font-size:12px;color:var(--t2);overflow:hidden;white-space:nowrap}
.pill{background:var(--bg3);color:var(--t1);border-radius:4px;padding:2px 7px;font-size:12px;font-weight:600}
.pill.exp{background:transparent;border:1px solid var(--line);color:var(--t2);font-weight:500}
.ctx .upd{margin-left:auto;color:var(--t3);font-size:11px}
.tabs{height:40px;flex:0 0 40px;display:flex;padding:0 6px;border-bottom:1px solid var(--line)}
.tabs button{flex:1;background:transparent;border:0;border-bottom:2px solid transparent;color:var(--t2);
  font:500 13px/1 inherit;font-family:inherit;cursor:pointer;padding:0 2px}
.tabs button:hover{color:var(--t1)}
.tabs button.on{color:var(--t1);border-bottom-color:var(--yellow)}
.body{flex:1;min-height:0;position:relative;overflow:hidden}
.pane{position:absolute;inset:0;padding:12px;display:none;overflow-y:auto;overflow-x:hidden;
  scrollbar-width:thin;scrollbar-color:var(--bg3) transparent}
.pane.on{display:block}
.pane::-webkit-scrollbar{width:8px}
.pane::-webkit-scrollbar-thumb{background:var(--bg3);border-radius:4px}
.pane[data-pane="chat"]{padding:0;overflow:hidden}
.pane[data-pane="chat"].on{display:flex}
.banner{display:none;border:1px solid rgba(246,70,93,.35);background:rgba(246,70,93,.08);border-radius:8px;
  padding:10px;margin-bottom:10px;font-size:12px;color:var(--t1);line-height:1.55}
.banner.show{display:block}
.banner code{display:block;margin-top:6px;background:var(--bg3);border-radius:5px;padding:6px;color:var(--t2);
  font:11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all;user-select:text}
.banner button{margin-top:6px;border:1px solid var(--line2);background:transparent;color:var(--t1);border-radius:5px;
  padding:3px 9px;font-size:11.5px;cursor:pointer}
.cards{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px}
.card{background:var(--bg2);border:1px solid var(--line);border-radius:8px;padding:10px 11px;min-width:0}
.card .k{font-size:11px;color:var(--t3);letter-spacing:.03em}
.card .v{font-size:19px;font-weight:600;margin-top:3px;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.card .s{font-size:11px;color:var(--t2);margin-top:2px}
.bar{height:3px;border-radius:2px;background:var(--bg3);margin-top:6px;overflow:hidden}
.bar i{display:block;height:100%;border-radius:2px;background:var(--yellow)}
.bar.green i{background:var(--green)}
.bar.red i{background:var(--red)}
.sec{display:flex;align-items:baseline;justify-content:space-between;margin:11px 0 6px}
.sec .tfOpen{margin-left:6px;font-size:10.5px;padding:1px 7px;border-radius:4px;border:1px solid rgba(252,213,53,.4);background:rgba(252,213,53,.1);color:#fcd535;cursor:pointer;flex:none}
.sec .tfOpen:hover{background:rgba(252,213,53,.2)}
.sec b{font-size:12px;font-weight:600;color:var(--t2);letter-spacing:.04em}
.sec span{font-size:11px;color:var(--t3)}
.anom{border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--bg2)}
.anom .it{display:flex;align-items:center;gap:7px;padding:8px 10px;cursor:pointer;border-bottom:1px solid var(--line)}
.anom .it:last-child{border-bottom:0}
.anom .it:hover{background:var(--bg3)}
.side{flex:0 0 18px;height:18px;border-radius:4px;display:flex;align-items:center;justify-content:center;
  font:700 10px/1 inherit;font-family:inherit}
.side.c{background:rgba(252,213,53,.14);color:var(--yellow)}
.side.p{background:rgba(110,168,255,.14);color:var(--blue)}
.anom .strike{font-size:14px;font-weight:600;font-variant-numeric:tabular-nums;flex:0 0 auto}
.anom .tags{display:flex;gap:3px;flex-wrap:wrap;min-width:0;overflow:hidden;max-height:17px}
.tag{font-size:10px;line-height:14px;padding:0 4px;border-radius:3px;white-space:nowrap}
.tag.rich{background:rgba(246,70,93,.14);color:var(--red)}
.tag.cheap{background:rgba(14,203,129,.14);color:var(--green)}
.tag.wall{background:rgba(252,213,53,.14);color:var(--yellow)}
.tag.hot{background:rgba(247,147,26,.16);color:var(--orange)}
.tag.dim{background:var(--bg3);color:var(--t2)}
.anom .iv{margin-left:auto;text-align:right;flex:0 0 auto}
.anom .iv b{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums}
.anom .iv span{display:block;font-size:10px;color:var(--t3)}
.events{display:flex;flex-direction:column;gap:6px}
.event{display:flex;gap:8px;align-items:baseline;font-size:12px;color:var(--t2)}
.event b{color:var(--t1);font-weight:500}
.event span{margin-left:auto;color:var(--t3);font-size:11px;white-space:nowrap}
.legend{border-top:1px solid var(--line);margin-top:14px;padding-top:9px;font-size:11px;color:var(--t3);line-height:1.8}
.legend i{font-style:normal;color:var(--t2)}
.skel{height:52px;border-radius:8px;margin-bottom:8px;
  background:linear-gradient(90deg,var(--bg2) 25%,var(--bg3) 37%,var(--bg2) 63%);background-size:400% 100%;
  animation:sh 1.4s ease infinite}
@keyframes sh{0%{background-position:100% 0}100%{background-position:0 0}}
/* chat */
.chat{display:flex;flex-direction:column;flex:1;min-height:0}
.msgs{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:10px;padding:12px 12px 4px}
.msg{max-width:94%;font-size:13.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word}
.msg.agent{align-self:flex-start;color:var(--t1)}
.msg.agent .who{font-size:10px;color:var(--yellow);letter-spacing:.06em;margin-bottom:3px;font-weight:600}
.msg.agent .bubble{background:var(--bg2);border:1px solid var(--line);border-left:2px solid rgba(252,213,53,.55);
  border-radius:2px 10px 10px 10px;padding:9px 11px}
.msg.agent .vd{font-size:14px;font-weight:600;line-height:1.55;padding-left:9px;border-left:2px solid var(--yellow);margin-bottom:8px}
.msg.agent .pts{list-style:none;display:flex;flex-direction:column;gap:5px;margin:0;padding:0}
.msg.agent .pts li{position:relative;padding-left:12px;font-size:12.5px;line-height:1.6;color:var(--t2)}
.msg.agent .pts li:before{content:"";position:absolute;left:0;top:8px;width:4px;height:4px;border-radius:50%;background:var(--yellow);opacity:.75}
.msg.agent .risk{margin-top:8px;font-size:12px;line-height:1.55;color:var(--orange);background:rgba(247,147,26,.08);border-radius:5px;padding:6px 8px}
.msg.user{align-self:flex-end}
.msg.user .bubble{background:var(--bg3);border-radius:10px 2px 10px 10px;padding:8px 11px;color:var(--t1)}
.msg .act{margin-top:6px;display:flex;gap:6px;flex-wrap:wrap}
.msg .act button{border:1px solid rgba(252,213,53,.4);background:rgba(252,213,53,.08);color:var(--yellow);
  border-radius:5px;padding:4px 9px;font-size:11.5px;cursor:pointer}
.msg .act button:hover{background:rgba(252,213,53,.16)}
.typing{display:inline-flex;gap:4px;align-items:center;padding:4px 2px}
.typing i{width:5px;height:5px;border-radius:50%;background:var(--t3);animation:blink 1s infinite}
.typing i:nth-child(2){animation-delay:.15s}.typing i:nth-child(3){animation-delay:.3s}
@keyframes blink{0%,100%{opacity:.25}50%{opacity:1}}
.chips{display:flex;gap:6px;flex-wrap:wrap;padding:6px 12px 8px}
.chips button{border:1px solid var(--line);background:transparent;color:var(--t2);border-radius:999px;
  padding:5px 10px;font-size:11.5px;cursor:pointer;font-family:inherit}
.chips button:hover{border-color:rgba(252,213,53,.45);color:var(--yellow)}
.inbar{display:flex;gap:6px;padding:8px 12px;border-top:1px solid var(--line);align-items:flex-end}
.inbar textarea{flex:1;resize:none;border:1px solid var(--line);background:var(--bg2);color:var(--t1);
  border-radius:8px;padding:9px 10px;font:13.5px/1.5 inherit;font-family:inherit;min-height:38px;max-height:110px;outline:none}
.inbar textarea:focus{border-color:rgba(252,213,53,.55)}
.inbar textarea::placeholder{color:var(--t3)}
.send{width:34px;height:34px;flex:0 0 34px;border-radius:8px;border:0;background:var(--yellow);color:#181a20;
  font:700 15px/1 inherit;cursor:pointer;display:flex;align-items:center;justify-content:center}
.send:disabled{opacity:.45;cursor:default}
/* report */
.ctl{display:flex;gap:6px;margin-bottom:10px}
.ctl select{flex:1;min-width:0;background:var(--bg2);color:var(--t1);border:1px solid var(--line);border-radius:6px;
  padding:7px 8px;font-size:12px;outline:none}
.ctl button{border:0;background:var(--yellow);color:#181a20;border-radius:6px;padding:7px 12px;
  font:600 12px/1.2 inherit;cursor:pointer;white-space:nowrap}
.ctl button:disabled{opacity:.5;cursor:default}
.rep .headline{font-size:13.5px;font-weight:600;line-height:1.6;margin-bottom:10px}
.rep .rs{border-top:1px solid var(--line);padding-top:9px;margin-top:9px}
.rep .rs h4{font-size:11.5px;color:var(--yellow);font-weight:600;letter-spacing:.04em;margin-bottom:4px}
.rep .rs h4 i{font-style:normal;color:var(--t3);font-size:10px;font-weight:500;margin-right:5px}
.rep .rs .verdict{font-size:13px;line-height:1.6;color:var(--t1)}
.rep .rs ul{list-style:none;margin-top:4px}
.rep .rs li{font-size:12px;line-height:1.7;color:var(--t2);padding-left:11px;position:relative}
.rep .rs li:before{content:"·";position:absolute;left:0;color:var(--t3)}
.rep .meta{font-size:10.5px;color:var(--t3);margin-top:8px}
/* positions */
.posAcct{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px}
.posCombo{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}
.posCombo .c{background:var(--bg2);border:1px solid var(--line);border-radius:6px;padding:6px 8px;font-size:11px;color:var(--t3)}
.posCombo .c b{color:var(--t1);font-weight:500;margin-left:4px}
.posItem{border:1px solid var(--line);border-radius:8px;background:var(--bg2);padding:9px 10px;margin-bottom:6px;cursor:pointer}
.posItem:hover{background:var(--bg3)}
.posTop{display:flex;align-items:center;gap:6px}
.posSym{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.posQty{font-size:11px;color:var(--t3);margin-left:auto;white-space:nowrap}
.posRow{display:flex;gap:10px;font-size:11.5px;color:var(--t3);margin-top:5px;flex-wrap:wrap}
.posRow b{color:var(--t1);font-weight:500}
.up{color:var(--green)}.dn{color:var(--red)}
/* 三要素卡片 */
.pil{background:var(--bg2);border:1px solid var(--line);border-left:2px solid var(--line2);border-radius:8px;padding:9px 10px;margin-bottom:8px}
.pil.delta{border-left-color:var(--blue)}
.pil.theta{border-left-color:var(--orange)}
.pil.iv{border-left-color:var(--yellow)}
.pilH{display:flex;align-items:baseline;gap:6px;margin-bottom:5px;min-width:0}
.pilH b{font-size:11.5px;font-weight:600;color:var(--t1);white-space:nowrap}
.pilH span{margin-left:auto;font-size:9.5px;color:var(--t3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pilMain{display:flex;align-items:baseline;gap:6px;min-width:0}
.pilMain b{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:-.01em;white-space:nowrap}
.pilMain span{font-size:9.5px;color:var(--t3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pilRows{display:flex;flex-direction:column;gap:3px;margin-top:5px}
.pRow{display:flex;justify-content:space-between;gap:6px;font-size:10.5px;color:var(--t3);min-width:0}
.pRow b{color:var(--t1);font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap}
.pRow b.up{color:var(--green)}
.pRow b.dn{color:var(--red)}
.mini{display:flex;flex-direction:column;gap:4px;margin-top:7px}
.mRow{display:grid;grid-template-columns:52px 1fr 60px;gap:6px;align-items:center;font-size:10px;color:var(--t3);min-width:0}
.mRow span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mBar{height:4px;background:var(--bg3);border-radius:2px;overflow:hidden}
.mBar i{display:block;height:100%;border-radius:2px}
.mRow b{text-align:right;font-weight:600;color:var(--t1);font-variant-numeric:tabular-nums;white-space:nowrap}
.obs{border-left:2px solid rgba(252,213,53,.45);padding-left:8px;font-size:10.5px;color:var(--t2);line-height:1.7}
/* 交易前环境检查 */
.chk{background:var(--bg2);border:1px solid var(--line);border-radius:8px;overflow:hidden;margin-bottom:8px}
.chkRow{display:flex;gap:7px;align-items:flex-start;padding:7px 9px;border-bottom:1px solid var(--line);font-size:10.5px;line-height:1.5;min-width:0}
.chkRow:last-child{border-bottom:0}
.chkIc{flex:0 0 13px;font-weight:700;text-align:center}
.chkIc.ok{color:var(--green)}
.chkIc.mid{color:var(--yellow)}
.chkIc.bad{color:var(--red)}
.chkBody{min-width:0;flex:1}
.chkName{font-weight:600;color:var(--t1);margin-right:4px}
.chkTxt{color:var(--t2)}
.chkFav{display:block;font-size:9.5px;color:var(--t3);margin-top:1px}
.chkFav b{color:var(--yellow);font-weight:600}
.chkSum{padding:6px 9px;background:var(--bg3);font-size:10px;color:var(--t2);line-height:1.5}
.chkSum b{color:var(--yellow);font-weight:600}
/* 字段解释 */
.zz-help{display:inline-flex;align-items:center;justify-content:center;width:13px;height:13px;border-radius:50%;
  border:1px solid var(--line2);color:var(--t3);font-size:9px;font-weight:700;margin-left:4px;cursor:help;
  vertical-align:middle;line-height:1;flex:0 0 auto}
.zz-help:hover{border-color:var(--yellow);color:var(--yellow)}
.tip{position:fixed;max-width:270px;background:var(--bg3);color:var(--t1);border:1px solid var(--line2);border-radius:6px;
  padding:7px 9px;font-size:11.5px;line-height:1.6;box-shadow:0 10px 28px rgba(0,0,0,.35);display:none;z-index:30;
  pointer-events:none;white-space:normal}
/* V/Γ 分位覆盖层：画在页面 Mark/IV、Delta 字段下方（不注入 React 单元格，刷新不丢） */
/* 持仓子页签 */
.subTabs{display:flex;gap:4px;margin:0 0 10px;border-bottom:1px solid var(--line);position:sticky;top:0;
  background:var(--bg);z-index:6;padding-top:2px}
.subTabs button{flex:1;background:transparent;border:0;border-bottom:2px solid transparent;color:var(--t3);
  font:600 12px/1 inherit;font-family:inherit;padding:8px 2px;cursor:pointer}
.subTabs button:hover{color:var(--t1)}
.subTabs button.on{color:var(--t1);border-bottom-color:var(--yellow)}
.subTabs button i{font-style:normal;color:var(--t3);font-size:10px;margin-left:2px}
.filterBar{display:flex;align-items:center;gap:6px;background:rgba(252,213,53,.08);border:1px solid rgba(252,213,53,.35);
  border-radius:6px;padding:6px 8px;margin-bottom:8px;font-size:11px;color:var(--t2)}
.filterBar b{color:var(--yellow);font-weight:600}
.filterBar button{margin-left:auto;border:1px solid rgba(252,213,53,.4);background:transparent;color:var(--yellow);
  border-radius:4px;padding:2px 8px;font-size:10.5px;cursor:pointer;font-family:inherit}
/* IV 引擎 */
.ivTopLine{display:flex;align-items:baseline;gap:8px;font-size:10.5px;color:var(--t3);margin-bottom:8px}
.ivTopLine b{color:var(--t1);font-weight:600;font-variant-numeric:tabular-nums}
.ivHero{background:var(--bg2);border:1px solid var(--line);border-radius:10px;padding:11px 12px;margin-bottom:10px}
.ivBig{display:flex;align-items:baseline;gap:8px;min-width:0}
.ivBig span{font-size:10px;color:var(--t3);white-space:nowrap}
.ivBig b{font-size:26px;font-weight:600;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.ivBig i{font-style:normal;font-size:9.5px;color:var(--t3);margin-left:auto;white-space:nowrap}
.ivLines{margin-top:8px;display:flex;flex-direction:column;gap:5px}
.ivLine{display:grid;grid-template-columns:56px 1fr 42px;gap:6px;align-items:center;font-size:10px;color:var(--t3)}
.ivLine b{text-align:right;font-weight:600;color:var(--t1);font-variant-numeric:tabular-nums}
.ivLine .bar{height:4px;background:var(--bg3);border-radius:2px;overflow:hidden}
.ivLine .bar i{display:block;height:100%;background:var(--yellow);border-radius:2px}
.ivDelta{margin-top:8px;font-size:10.5px;color:var(--t2);line-height:1.6}
.ivDelta b{font-variant-numeric:tabular-nums;font-weight:600}
.ivView{margin-top:6px;font-size:10px;color:var(--t2);line-height:1.55;border-left:2px solid rgba(252,213,53,.5);padding-left:7px}
.term{border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--bg2)}
.tRow{display:grid;grid-template-columns:44px 1fr 44px;gap:6px;align-items:center;padding:4px 8px;font-size:10px;color:var(--t3);border-bottom:1px solid var(--line)}
.tRow:last-child{border-bottom:0}
.tRow.cur{background:rgba(252,213,53,.07);color:var(--t1)}
.tRow .tBar{height:4px;background:var(--bg3);border-radius:2px;overflow:hidden}
.tRow .tBar i{display:block;height:100%;background:rgba(252,213,53,.5);border-radius:2px}
.tRow.cur .tBar i{background:var(--yellow)}
.tRow b{text-align:right;font-weight:600;color:var(--t1);font-variant-numeric:tabular-nums}
.skew{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;border:1px solid var(--line);border-radius:8px;padding:8px;background:var(--bg2)}
.skew .sk{text-align:center;font-size:9.5px;color:var(--t3);min-width:0}
.skew .sk b{display:block;font-size:14px;color:var(--t1);margin-top:2px;font-variant-numeric:tabular-nums}
.skew .sk i{font-style:normal;display:block;font-size:9px;color:var(--t3);margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.skew .sk.p b{color:var(--red)}
.skew .sk.c b{color:var(--green)}
.mv{border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--bg2)}
.mv .it{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid var(--line);cursor:pointer;min-width:0}
.mv .it:last-child{border-bottom:0}
.mv .it:hover{background:var(--bg3)}
.mv .sym{font-size:11px;font-weight:600;white-space:nowrap}
.mv .iv{font-size:10px;color:var(--t2);margin-left:auto;white-space:nowrap}
.mv .d{font-size:10.5px;font-weight:600;font-variant-numeric:tabular-nums;min-width:46px;text-align:right;white-space:nowrap}
.mv .pct{font-size:9px;color:var(--t3);min-width:38px;text-align:right;white-space:nowrap}
/* 每日盈亏日历 */
.calHead{display:flex;align-items:center;gap:6px;margin-top:10px;font-size:10px;color:var(--t3)}
.calHead b{color:var(--t1);font-size:11px;font-variant-numeric:tabular-nums}
.calHead span{margin-left:auto;white-space:nowrap}
.calHead .calPrev,.calHead .calNext{width:20px;height:20px;border:1px solid var(--line);background:transparent;color:var(--t2);border-radius:4px;cursor:pointer;font-size:12px;line-height:1;padding:0}
.calHead .calPrev:hover,.calHead .calNext:hover{border-color:var(--line2);color:var(--t1)}
.calHead .calPrev{margin-left:6px}
.calWeek{display:grid;grid-template-columns:repeat(7,1fr);gap:3px;margin-top:6px;font-size:9px;color:var(--t3);text-align:center}
.calGrid{display:grid;grid-template-columns:repeat(7,1fr);gap:3px;margin-top:3px}
.calCell{min-height:34px;border-radius:4px;border:1px solid transparent;padding:2px 3px;display:flex;flex-direction:column;justify-content:space-between;font-size:8.5px;color:var(--t3)}
.calCell span{line-height:1}
.calCell b{font-size:9px;font-weight:600;font-variant-numeric:tabular-nums;text-align:right;line-height:1}
.calCell.today{border-color:rgba(252,213,53,.55)}
.calCell.sel{border-color:var(--yellow);box-shadow:inset 0 0 0 1px rgba(252,213,53,.35)}
.calCell[data-day]{cursor:pointer}
.calCell[data-day]:hover{border-color:var(--line2)}
.calClear{border:1px solid rgba(252,213,53,.4);background:rgba(252,213,53,.08);color:var(--yellow);border-radius:4px;padding:1px 6px;font-size:9.5px;cursor:pointer;font-family:inherit}
/* 每日盈亏 */
.pnlCards{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.pnlCards>div{background:var(--bg2);border:1px solid var(--line);border-radius:7px;padding:7px 8px;min-width:0}
.pnlCards span{display:block;font-size:9.5px;color:var(--t3);white-space:nowrap}
.pnlCards b{display:block;font-size:14px;font-weight:600;margin-top:2px;font-variant-numeric:tabular-nums;white-space:nowrap}
.pnlBars{display:flex;align-items:flex-end;gap:2px;height:34px;margin-top:8px}
.pnlBars i{flex:1;min-width:2px;border-radius:1px;background:var(--bg3)}
.pnlBars i.up{background:var(--green)}
.pnlBars i.dn{background:var(--red)}
.pnlMeta{font-size:9.5px;color:var(--t3);margin-top:5px;line-height:1.55;word-break:break-word}
.pnlProg{height:3px;border-radius:2px;background:var(--bg3);margin-top:6px;overflow:hidden}
.pnlProg i{display:block;height:100%;border-radius:2px;background:var(--yellow)}
/* 逐笔复盘 */
.setupStats{display:grid;grid-template-columns:1fr 1fr;gap:5px;margin-bottom:8px}
.st{background:var(--bg2);border:1px solid var(--line);border-radius:6px;padding:5px 7px;font-size:9.5px;color:var(--t3);min-width:0}
.st b{display:block;font-size:10.5px;color:var(--t1);font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.st .stNet{float:right;font-weight:600;font-variant-numeric:tabular-nums}
.trades{border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--bg2)}
.trRow{padding:7px 8px;border-bottom:1px solid var(--line)}
.trRow:last-child{border-bottom:0}
.trTop{display:flex;align-items:center;gap:6px;min-width:0}
.trSym{font-size:11.5px;font-weight:600;white-space:nowrap}
.trTime{font-size:9.5px;color:var(--t3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.trPnl{margin-left:auto;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.trBot{display:flex;align-items:center;gap:6px;margin-top:4px;min-width:0}
.trPx{font-size:10px;color:var(--t2);white-space:nowrap}
.trAuto{font-size:9.5px;color:var(--t3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.tagSel{margin-left:auto;background:var(--bg3);color:var(--t1);border:1px solid var(--line);border-radius:4px;
  font:10px/1.2 inherit;font-family:inherit;padding:2px 3px;outline:none;max-width:90px;flex:0 0 auto}
/* 定价器 */
.priceCards{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.priceCards .card{padding:8px 9px}
.priceCards .v{font-size:17px}
.priceCards .skel{margin:0}
.tgtRow{display:flex;gap:6px}
.tgtRow input{flex:1;min-width:0;background:var(--bg2);color:var(--t1);border:1px solid var(--line);border-radius:6px;
  padding:7px 8px;font:13px/1.2 inherit;font-family:inherit;outline:none}
.tgtRow input:focus{border-color:rgba(252,213,53,.55)}
.tgtRow button{border:0;background:var(--yellow);color:#181a20;border-radius:6px;padding:7px 12px;
  font:600 12px/1.2 inherit;cursor:pointer}
.tgtOut{margin-top:8px;font-size:11.5px;line-height:1.7;color:var(--t2);min-height:18px}
.tgtOut b{color:var(--t1);font-weight:600}
.tgtOut .hl{color:var(--yellow);font-weight:600}
.lad{width:100%;border-collapse:collapse;font-size:11px}
.lad td{padding:3px 4px;border-bottom:1px solid var(--line);color:var(--t3)}
.lad tr:last-child td{border-bottom:0}
.lad td:last-child{text-align:right;color:var(--t1);font-weight:500;font-variant-numeric:tabular-nums}
.lad tr.now td{color:var(--yellow)}
.fills{border:1px solid var(--line);border-radius:8px;overflow:hidden}
.fill{display:flex;gap:8px;align-items:center;padding:5px 8px;border-bottom:1px solid var(--line);font-size:10.5px}
.fill:last-child{border-bottom:0}
.fill .fside{width:22px;font-weight:600;flex:0 0 auto}
.fill .ft{color:var(--t3);white-space:nowrap;flex:0 0 auto}
.fill .fp{color:var(--t1);font-weight:500;font-variant-numeric:tabular-nums}
.fill .fq{margin-left:auto;color:var(--t3);white-space:nowrap}
.empty{font-size:12px;color:var(--t3);line-height:1.7;padding:8px 0}
/* footer + rail */
.foot{height:32px;flex:0 0 32px;border-top:1px solid var(--line);display:flex;align-items:center;gap:6px;
  padding:0 12px;font-size:11px;color:var(--t3)}
.foot a{color:var(--t2);text-decoration:none;margin-left:auto}
.foot a:hover{color:var(--yellow)}
.rail{pointer-events:auto;width:44px;height:100vh;background:var(--bg);border-left:1px solid var(--line);
  display:flex;flex-direction:column;align-items:center;padding:10px 0;gap:10px;cursor:pointer}
.rail:hover{background:var(--bg2)}
.rail .vtext{writing-mode:vertical-rl;font-size:11px;letter-spacing:.22em;color:var(--t3);margin-top:4px}
/* hover card */
.pop{position:fixed;width:366px;background:var(--bg2);border:1px solid var(--line2);border-radius:10px;
  box-shadow:0 18px 48px rgba(0,0,0,.45);padding:12px 13px;pointer-events:auto;display:none;z-index:9}
.pop.on{display:block}
.pop .ph{display:flex;align-items:center;gap:6px;margin-bottom:9px}
.pop .ph b{font-size:16px;font-weight:600;font-variant-numeric:tabular-nums}
.pop .ph span{font-size:11px;color:var(--t3)}
.pop .ph .x{margin-left:auto;cursor:pointer;color:var(--t3);font-size:14px;padding:0 2px}
.pop .ph .x:hover{color:var(--t1)}
.pgrid{display:grid;grid-template-columns:1fr 1fr;gap:0}
.pcol{min-width:0;padding:0 11px}
.pcol:first-child{padding-left:0}
.pcol+.pcol{border-left:1px solid var(--line)}
.pcol .ps{display:flex;align-items:center;gap:5px;font-size:10px;font-weight:700;letter-spacing:.08em;margin-bottom:5px}
.pcol .ps:before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}
.pcol .ps.c{color:var(--yellow)}.pcol .ps.p{color:var(--blue)}
.pcol .ps em{font-style:normal;font-weight:600;font-size:9.5px;letter-spacing:0;margin-left:3px}
.pcol .ps em.cheap{color:var(--green)}
.pcol .ps em.rich{color:var(--red)}
.pcol .ps em.dim{color:var(--t3)}
.pverdict{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:9px}
.pv{font-size:10.5px;font-weight:600;padding:2px 7px;border-radius:4px;white-space:nowrap}
.pv.cheap{background:rgba(14,203,129,.14);color:var(--green)}
.pv.rich{background:rgba(246,70,93,.14);color:var(--red)}
.pv.dim{background:var(--bg3);color:var(--t2)}
.pbar{height:3px;border-radius:2px;background:var(--bg3);margin:4px 0 6px;overflow:hidden}
.pbar i{display:block;height:100%;border-radius:2px}
.pcol .greek{font-size:10px;line-height:1.6;color:var(--t3);margin-top:3px;white-space:normal}
.pcol .greek b{color:var(--t1);font-weight:500}
.kv{display:flex;justify-content:space-between;font-size:11.5px;line-height:1.8;color:var(--t3);gap:5px}
.kv b{color:var(--t1);font-weight:500;font-variant-numeric:tabular-nums}
.kv b i{font-style:normal;color:var(--t3);font-size:10px;margin-left:3px}
.kv b.red{color:var(--red)}
.pop .ptags{display:flex;gap:3px;flex-wrap:wrap;margin-top:6px}
.pop .ask{width:100%;margin-top:10px;border:1px solid rgba(252,213,53,.4);background:rgba(252,213,53,.08);
  color:var(--yellow);border-radius:6px;padding:6px;font:600 12px/1.2 inherit;cursor:pointer}
.pop .ask:hover{background:rgba(252,213,53,.16)}
`;
root.appendChild(style);

// 可读性覆盖层：整体字号上移一档 + 加深次级文字（亮色主题尤其重要）
const style2 = document.createElement('style');
style2.textContent = `
.wrap{--t2:#aab4c2;--t3:#7d8796}
.wrap[data-theme="light"]{--t1:#111418;--t2:#3c4552;--t3:#5b6675;--bg2:#f7f8fa;--bg3:#eceff3;
  --line:#d6dbe2;--line2:#b7c0cb;--yellow:#c08a00;--green:#0a9d63;--red:#d92d43;--blue:#2f6fbe}
.brand{font-size:15px}
.brand small{font-size:11px}
.ctx{font-size:13px}
.pill{font-size:13px}
.ctx .upd{font-size:12px}
.tabs button{font-size:14px}
.banner{font-size:13px}
.banner code{font-size:12px}
.banner button{font-size:12px}
.card .k{font-size:12px}
.card .v{font-size:21px}
.card .s{font-size:12px}
.sec b{font-size:13px}
.sec span{font-size:12px}
.side{font-size:11px}
.anom .strike{font-size:15px}
.tag{font-size:11px;line-height:15px;padding:0 5px}
/* 中国宏观块 */
.mCn{margin-top:7px;padding-top:6px;border-top:1px solid var(--line)}
.mCnTitle{font-size:10px;color:var(--t3);letter-spacing:.04em;margin-bottom:5px}
.mIdx.mIdx3{grid-template-columns:repeat(3,1fr)}
.zz-hbtn{margin-left:4px;padding:0 3px;height:13px;border-radius:3px;border:1px solid rgba(146,154,165,.45);
  background:transparent;color:#929aa5;font:700 9px/11px BinanceNova,-apple-system,sans-serif;cursor:pointer;vertical-align:1px}
.zz-hbtn:hover{border-color:rgba(252,213,53,.55)}
.zz-hbtn.on{color:#fcd535;border-color:rgba(252,213,53,.6);background:rgba(252,213,53,.1)}
.anom .iv b{font-size:14px}
.anom .iv span{font-size:11px}
.event{font-size:13px}
.event span{font-size:12px}
.legend{font-size:12px;line-height:1.9}
.empty{font-size:13px}
/* 对话 */
.msg{font-size:14.5px;line-height:1.7}
.msg.agent .who{font-size:11px}
.msg.agent .vd{font-size:15px}
.msg.agent .pts li{font-size:13.5px}
.msg.agent .risk{font-size:13px}
.msg .act button{font-size:12.5px}
.chips button{font-size:12.5px;padding:6px 12px}
.inbar textarea{font-size:14.5px;min-height:40px}
/* 报告 */
.rep .headline{font-size:14.5px}
.rep .rs h4{font-size:12.5px}
.rep .rs .verdict{font-size:14px}
.rep .rs li{font-size:13px}
.rep .meta{font-size:11.5px}
/* 持仓 */
.posSym{font-size:14px}
.posQty{font-size:12px}
.posRow{font-size:12.5px}
.pnlCards span{font-size:11px}
.pnlCards b{font-size:16px}
.pnlMeta{font-size:11px}
.st{font-size:10.5px}
.st b{font-size:12px}
.trSym{font-size:13px}
.trTime{font-size:10.5px}
.trPnl{font-size:13.5px}
.trPx{font-size:11px}
.trAuto{font-size:10.5px}
.tagSel{font-size:11px;padding:3px 4px;max-width:104px}
/* 日历 */
.calHead{font-size:11px}
.calHead b{font-size:12px}
.calWeek{font-size:10px}
.calCell{min-height:38px;font-size:10px}
.calCell b{font-size:10.5px}
/* 定价 */
.priceCards .v{font-size:19px}
.tgtRow input{font-size:14px}
.tgtRow button{font-size:13px}
.tgtOut{font-size:12.5px}
.lad{font-size:12px}
.fill{font-size:11.5px}
.pv{font-size:11.5px}
.pcol .ps{font-size:11px}
.kv{font-size:12.5px}
.pcol .greek{font-size:11px}
.pop .ask{font-size:13px}
/* 三要素 */
.pilH b{font-size:13px}
.pilH span{font-size:10.5px}
.pilMain b{font-size:22px}
.pilMain span{font-size:10.5px}
.pRow{font-size:11.5px}
.mRow{font-size:11px}
.mRow b{font-size:12px}
.obs{font-size:11.5px;line-height:1.8}
.chkRow{font-size:11.5px}
.chkSum{font-size:11px}
.ivLine{font-size:11px}
.tRow{font-size:11px}
.skew .sk{font-size:10.5px}
.skew .sk b{font-size:15px}
.skew .sk i{font-size:10px}
.mv .sym{font-size:12px}
.mv .iv{font-size:11px}
.mv .d{font-size:11.5px}
.mv .pct{font-size:10px}
.foot{font-size:12px}
.rail .vtext{font-size:12px}
/* 三要素结论 */
.pilMain b{font-size:26px;color:var(--red)}
.pilConc{font-size:15px;font-weight:700;color:var(--red);margin:2px 0 5px;letter-spacing:.02em}
/* 观察结构化 */
.obsGrid{display:flex;flex-direction:column;gap:5px}
.obsRow{display:flex;gap:7px;align-items:flex-start;font-size:11.5px;line-height:1.6;color:var(--t2);min-width:0}
.obsTag{flex:0 0 34px;text-align:center;font-size:10px;font-weight:600;border-radius:4px;padding:1px 0;margin-top:1px}
.obsTag.d{background:rgba(110,168,255,.14);color:var(--blue)}
.obsTag.t{background:rgba(247,147,26,.14);color:var(--orange)}
.obsTag.v{background:rgba(252,213,53,.14);color:var(--yellow)}
.obsRow b{color:var(--red);font-weight:700}
.obsRow em{font-style:normal;color:var(--t1);font-weight:600}
/* 资金概览 */
.capGrid{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px}
.capGrid>div{background:var(--bg2);border:1px solid var(--line);border-radius:7px;padding:7px 8px;min-width:0}
.capGrid span{display:block;font-size:10.5px;color:var(--t3);white-space:nowrap}
.capGrid b{display:block;font-size:15px;font-weight:600;margin-top:2px;font-variant-numeric:tabular-nums;white-space:nowrap}
/* 对话历史 */
.chatHist{display:flex;gap:4px;padding:8px 12px 0;flex-wrap:wrap;flex:0 0 auto}
.chatHist button{border:1px solid var(--line);background:transparent;color:var(--t3);border-radius:999px;padding:3px 9px;
  font-size:10.5px;cursor:pointer;font-family:inherit}
.chatHist button.on{border-color:rgba(252,213,53,.5);color:var(--yellow);background:rgba(252,213,53,.08)}
.chatHist button i{font-style:normal;color:var(--t3);font-size:9px;margin-left:3px}
/* agent 输出结构化 */
.vdWrap{display:flex;gap:6px;align-items:flex-start;margin-bottom:7px}
.vdTag{flex:0 0 auto;background:rgba(246,70,93,.12);color:var(--red);border-radius:4px;padding:1px 5px;font-size:10px;font-weight:700;margin-top:2px}
.msg.agent .vd{border-left:0;padding-left:0;margin-bottom:0;font-size:16px;color:var(--t1)}
.msg.agent .pts li b{color:var(--t1)}
.msg.agent .risk b{color:var(--orange);margin-right:4px}
.ptNo{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border-radius:50%;
  background:var(--bg3);color:var(--t2);font-size:9px;font-weight:700;margin-right:5px;vertical-align:1px}
/* 标的放大 */
.ctx{height:42px;flex:0 0 42px;font-size:15px}
.pill{font-size:16px;font-weight:700;padding:3px 10px}
.pill.exp{font-size:15px;font-weight:600}
.ctx .upd{font-size:11px}
.pill.kind{background:rgba(252,213,53,.14);color:var(--yellow);font-weight:600;font-size:15px}
/* 配置弹窗 */
.modal{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;z-index:50;pointer-events:auto}
.modal.on{display:flex}
.cfgBox{width:min(92vw,360px);max-height:86vh;overflow-y:auto;background:var(--bg);border:1px solid var(--line2);border-radius:10px;box-shadow:0 24px 60px rgba(0,0,0,.5)}
.cfgHead{display:flex;align-items:center;padding:10px 12px;border-bottom:1px solid var(--line)}
.cfgHead b{font-size:14px}
.cfgHead .iconbtn{margin-left:auto}
.cfgBody{padding:10px 12px}
.cfgSec{border:1px solid var(--line);border-radius:8px;padding:9px 10px;margin-bottom:9px;background:var(--bg2)}
.cfgTitle{font-size:11.5px;font-weight:600;color:var(--t1);margin-bottom:7px}
.cfgField{display:block;margin-bottom:6px}
.cfgField span{display:block;font-size:10.5px;color:var(--t3);margin-bottom:2px}
.cfgField input,.cfgField select{width:100%;box-sizing:border-box;background:var(--bg);color:var(--t1);
  border:1px solid var(--line);border-radius:5px;padding:6px 7px;font:12px/1.3 inherit;font-family:inherit;outline:none}
.cfgField input:focus,.cfgField select:focus{border-color:rgba(252,213,53,.55)}
.cfgCheck{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--t2);margin:4px 0}
.cfgRow{display:flex;align-items:center;gap:8px;margin-top:4px}
.cfgHint{flex:1;min-width:0;font-size:10.5px;color:var(--t3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cfgMini{border:1px solid var(--line2);background:transparent;color:var(--t2);border-radius:5px;padding:3px 8px;
  font-size:10.5px;cursor:pointer;font-family:inherit}
.cfgMini:hover{color:var(--t1);border-color:var(--t2)}
.cfgMsg{font-size:11px;line-height:1.5;min-height:16px;color:var(--t3)}
.cfgMsg.ok{color:var(--green)}
.cfgMsg.bad{color:var(--red)}
.cfgFoot{display:flex;align-items:center;gap:8px;padding:10px 12px;border-top:1px solid var(--line)}
.cfgFoot button{flex:1;border:0;background:var(--yellow);color:#181a20;border-radius:6px;padding:8px;
  font:600 12px/1 inherit;cursor:pointer}
.cfgFoot a{font-size:10.5px;color:var(--t3);text-decoration:none;white-space:nowrap}
.cfgFoot a:hover{color:var(--yellow)}
/* 宏观卡 */
.macroCard{background:var(--bg2);border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin-bottom:8px}
.mTop{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px}
.mChip{font-size:10.5px;color:var(--t3);background:var(--bg3);border-radius:4px;padding:2px 6px;white-space:nowrap}
.mChip b{color:var(--t1);font-size:12px;font-variant-numeric:tabular-nums}
.mChip em{font-style:normal;margin-left:1px}
.mIdx{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:7px}
.mIdxItem{display:flex;flex-direction:column;gap:1px;background:var(--bg3);border-radius:5px;padding:5px 7px;min-width:0}
.mIdxItem span{font-size:9.5px;color:var(--t3);letter-spacing:.04em}
.mIdxItem b{color:var(--t1);font-weight:600;font-variant-numeric:tabular-nums;font-size:13px}
.mIdxItem em{font-style:normal;font-size:10.5px;font-weight:600;white-space:nowrap}
.mCorr{margin-top:6px;padding-top:5px;border-top:1px solid var(--line);font-size:9.5px;color:var(--t3);line-height:1.55}
.mCorr b{color:var(--t1);font-weight:600}
/* 美股时钟 hero */
.usHero{display:flex;align-items:center;gap:10px;background:var(--bg3);border-radius:7px;padding:9px 11px;margin-bottom:7px}
.usLeft{display:flex;flex-direction:column;gap:2px;min-width:0}
.usName{font-size:10px;color:var(--t3);letter-spacing:.04em;display:inline-flex;align-items:center}
.usState{font-size:13px;font-weight:700;color:var(--t1);white-space:nowrap}
.usState.up{color:var(--green)}
.usClockWrap{margin-left:auto;text-align:right}
.usClock{display:block;font-size:26px;font-weight:700;line-height:1.1;color:var(--t1);
  font-variant-numeric:tabular-nums;letter-spacing:.02em}
.usClock.up{color:var(--green)}
.usTarget{display:block;font-size:10px;color:var(--t3);margin-top:1px}
/* 图例折叠 */
.legendBox{margin-top:10px;border-top:1px solid var(--line);padding-top:6px}
.legendBox summary{cursor:pointer;font-size:11px;color:var(--t3);list-style:none}
.legendBox summary::-webkit-details-marker{display:none}
.legendBox summary:before{content:"› ";color:var(--t3)}
.legendBox[open] summary{color:var(--t2);margin-bottom:6px}
.legendBox[open] summary:before{content:"⌄ "}
/* 核心数值放大 */
.mChip b{font-size:20px}
.mChip em{font-size:12px;font-weight:700}
.mIdxItem span{font-size:10px}
.mIdxItem b{font-size:14px}
.mIdxItem em{font-size:12px;font-weight:700}
.mCorr{font-size:10.5px}
.mCorr b{font-size:11.5px}
.obsRow{font-size:12px}
.obsRow b{font-size:14px}
.obsRow em{font-size:13px}
.chkSum{font-size:11.5px}
.chkSum b{font-size:13px}
/* ===== 字号分级（最终覆盖层——上方所有同类规则以这里为准）=====
   XL 26 hero 数字（美股时钟/三要素主数字）
   L1 20 主指标（恐贪/稳定币/卡片数值/结论）
   L2 15 次指标（指数格/Γ墙行/行权价）
   M  12.5 正文
   S  11 标签与辅助
   XS 10 微字 */
.usClock{font-size:26px}
.pilMain b{font-size:26px}
.pilConc{font-size:20px;line-height:1.35}
.mChip b{font-size:20px}
.mChip em{font-size:12px;font-weight:700}
.card .v{font-size:20px}
.card .k{font-size:11px}
.card .s{font-size:11px}
.pnlCards b{font-size:20px}
.pnlCards span{font-size:11px}
.mIdxItem b{font-size:15px}
.mIdxItem em{font-size:11px;font-weight:700}
.mIdxItem span{font-size:10px}
.skew .sk b{font-size:20px}
.skew .sk{font-size:10px}
.skew .sk i{font-size:10px}
.anom .iv b{font-size:15px}
.anom .strike{font-size:16px}
.kv{font-size:12px}
.kv b i{font-size:10px}
.pRow{font-size:12px}
.mRow{font-size:11.5px}
.mRow b{font-size:12.5px}
.tRow{font-size:11.5px}
.tRow b{font-size:12.5px}
.ivLine{font-size:11.5px}
.ivLine b{font-size:12.5px}
.mv .d{font-size:12px}
.mv .sym{font-size:12.5px}
.mv .iv{font-size:11.5px}
.mv .pct{font-size:10.5px}
.tag{font-size:11px;line-height:14px}
.trPnl{font-size:14px}
.posSym{font-size:13px}
.calCell b{font-size:11px}
.legend{font-size:11px}
.sec b{font-size:12.5px;letter-spacing:.02em}
.sec span{font-size:11px}
`;
root.appendChild(style2);

const wrap = document.createElement('div');
wrap.className = 'wrap';
wrap.dataset.theme = 'dark';
wrap.innerHTML = `
  <div class="resizer" title="拖动调整宽度"></div>
  <div class="panel">
    <div class="head">
      <div class="logo"><svg viewBox="0 0 128 128"><path d="M74 13 L36 71 H60 L52 115 L94 55 H68 Z" fill="#fcd535"/></svg></div>
      <div class="brand">期权 Agent<small>bn · local</small></div>
      <div class="dot" id="dot"></div>
      <div class="grow"></div>
      <button class="iconbtn" id="settings" title="配置 API">⚙</button>
      <button class="iconbtn" id="collapse" title="收起侧栏">»</button>
    </div>
    <div class="ctx">
      <span class="pill" id="und">—</span>
      <span class="pill exp" id="exp">—</span>
      <span class="pill kind" id="expKind" title="按剩余到期时间：≤1日=日到期，≤7日=周到期，≤35日=月到期，更长=季到期">—</span>
      <span class="upd" id="upd"></span>
    </div>
    <div class="tabs">
      <button data-tab="insight" class="on">洞察</button>
      <button data-tab="chat">对话</button>
      <button data-tab="positions">持仓</button>
      <button data-tab="price">定价</button>
      <button data-tab="report">报告</button>
    </div>
    <div class="body">
      <section class="pane on" data-pane="insight">
        <div class="banner" id="banner">
          连不上本机 agent（127.0.0.1:8501）。启动后会自动恢复，无需刷新。
          <code id="cmd">cd "AI 骑马人/bn-面板" &amp;&amp; docker compose up -d</code>
          <button id="copycmd">复制命令</button>
        </div>
        <div id="insightBody">
          <div class="skel"></div><div class="skel"></div><div class="skel"></div>
        </div>
      </section>
      <section class="pane" data-pane="chat">
        <div class="chat">
          <div class="chatHist" id="chatHist"></div>
          <div class="msgs" id="msgs"></div>
          <div class="chips">
            <button data-q="这个到期哪边相对贵？">这个到期贵吗</button>
            <button data-q="Γ 墙在哪，意味着什么？">Γ 墙在哪</button>
            <button data-q="哪边 IV 偏便宜，适合买方？">哪边偏便宜</button>
            <button id="chatClear" title="清空本地聊天记录">清空记录</button>
          </div>
          <div class="inbar">
            <textarea id="input" rows="1" placeholder="问点什么…（Enter 发送，Shift+Enter 换行）"></textarea>
            <button class="send" id="send" title="发送">↑</button>
          </div>
        </div>
      </section>
      <section class="pane" data-pane="positions">
        <div id="posBody"><div class="skel"></div><div class="skel"></div></div>
      </section>
      <section class="pane" data-pane="price">
        <div class="ctl">
          <select id="priceSym"></select>
        </div>
        <div class="priceCards" id="priceCards"><div class="skel"></div></div>
        <div class="sec"><b>目标价反推${q('输入你想挂的价格，反推需要的 IV（现货不变）或现货（IV 不变）条件。')}</b><span>你想挂的价</span></div>
        <div class="tgtRow">
          <input id="priceTarget" type="number" step="0.5" min="0" value="25">
          <button id="priceGo">反推</button>
        </div>
        <div class="tgtOut" id="tgtOut"></div>
        <div class="sec"><b>IV 阶梯${q('保持现货不变，只改变 IV 时的 BS 理论价格；当前 IV 一行高亮。')}</b><span>现货不变</span></div>
        <table class="lad" id="ivLad"></table>
        <div class="sec"><b>现货阶梯${q('保持当前 IV 不变，只改变现货时的理论价格。')}</b><span>当前 IV</span></div>
        <table class="lad" id="spotLad"></table>
        <div class="sec"><b>我的成交${q('该合约的全部历史成交（买/卖、价格、张数、已实现盈亏）。')}</b><span id="fillsMeta"></span></div>
        <div class="fills" id="fills"></div>
        <div class="empty" id="priceMeta"></div>
      </section>
      <section class="pane" data-pane="report">
        <div class="ctl">
          <select id="repSym"></select>
          <button id="repBtn">生成报告</button>
        </div>
        <div class="rep" id="repBody"><div class="empty">选一个合约，让 agent 基于链数据写一份完整分析。</div></div>
      </section>
    </div>
    <div class="foot"><span id="footDot">●</span><span id="footTxt">bn-面板</span><a href="http://127.0.0.1:8501" target="_blank" rel="noreferrer">打开面板 ↗</a></div>
  </div>
  <div class="rail" hidden>
    <div class="logo"><svg viewBox="0 0 128 128"><path d="M74 13 L36 71 H60 L52 115 L94 55 H68 Z" fill="#fcd535"/></svg></div>
    <div class="dot" id="dotRail"></div>
    <div class="vtext">期权 AGENT</div>
  </div>
  <div class="pop" id="pop"></div>
  <div class="tip" id="tip"></div>
  <div class="modal" id="cfgModal">
    <div class="cfgBox">
      <div class="cfgHead"><b>配置</b><button class="iconbtn" id="cfgClose" title="关闭">×</button></div>
      <div class="cfgBody">
        <div class="cfgSec">
          <div class="cfgTitle">Binance 只读 API${q('用于读取账户、持仓与成交；只需要只读权限，不要开交易权限。')}</div>
          <label class="cfgField"><span>API Key</span><input id="cfgBnKey" type="password" autocomplete="off" placeholder="留空 = 不修改"></label>
          <label class="cfgField"><span>Secret</span><input id="cfgBnSecret" type="password" autocomplete="off" placeholder="留空 = 不修改"></label>
          <div class="cfgRow"><span class="cfgHint" id="cfgBnHint">—</span><button class="cfgMini" id="cfgBnTest">测试</button></div>
        </div>
        <div class="cfgSec">
          <div class="cfgTitle">DeepSeek${q('用于对话与 AI 报告；未配置时退回规则引擎。')}</div>
          <label class="cfgField"><span>API Key</span><input id="cfgLlmKey" type="password" autocomplete="off" placeholder="留空 = 不修改"></label>
          <label class="cfgField"><span>模型</span><select id="cfgLlmModel"><option value="deepseek-flash">deepseek-flash</option><option value="deepseek-v4-pro">deepseek-v4-pro</option></select></label>
          <label class="cfgCheck"><input id="cfgLlmEnabled" type="checkbox"> 启用 AI 解读</label>
          <div class="cfgRow"><span class="cfgHint" id="cfgLlmHint">—</span><button class="cfgMini" id="cfgLlmTest">测试</button></div>
        </div>
        <div class="cfgMsg" id="cfgMsg"></div>
      </div>
      <div class="cfgFoot"><button id="cfgSave">保存</button><a href="http://127.0.0.1:8501" target="_blank" rel="noreferrer">打开完整面板 ↗</a></div>
    </div>
  </div>
`;
root.appendChild(wrap);

const $ = (sel) => root.querySelector(sel);
const el = {
  wrap, panel: $('.panel'), rail: $('.rail'), resizer: $('.resizer'),
  dot: $('#dot'), dotRail: $('#dotRail'), und: $('#und'), exp: $('#exp'), upd: $('#upd'),
  expKind: $('#expKind'),
  banner: $('#banner'), insight: $('#insightBody'), msgs: $('#msgs'), input: $('#input'),
  chatHist: $('#chatHist'),
  send: $('#send'), repSym: $('#repSym'), repBtn: $('#repBtn'), repBody: $('#repBody'),
  posBody: $('#posBody'),
  priceSym: $('#priceSym'), priceTarget: $('#priceTarget'), priceGo: $('#priceGo'),
  priceCards: $('#priceCards'), tgtOut: $('#tgtOut'), ivLad: $('#ivLad'),
  spotLad: $('#spotLad'), fills: $('#fills'), fillsMeta: $('#fillsMeta'), priceMeta: $('#priceMeta'),
  settingsBtn: $('#settings'),
  cfgModal: $('#cfgModal'), cfgClose: $('#cfgClose'),
  cfgBnKey: $('#cfgBnKey'), cfgBnSecret: $('#cfgBnSecret'), cfgBnHint: $('#cfgBnHint'), cfgBnTest: $('#cfgBnTest'),
  cfgLlmKey: $('#cfgLlmKey'), cfgLlmModel: $('#cfgLlmModel'), cfgLlmEnabled: $('#cfgLlmEnabled'),
  cfgLlmHint: $('#cfgLlmHint'), cfgLlmTest: $('#cfgLlmTest'),
  cfgSave: $('#cfgSave'), cfgMsg: $('#cfgMsg'),
  pop: $('#pop'), tip: $('#tip'), footDot: $('#footDot'), footTxt: $('#footTxt'),
};

// 版本号写在标题下
try {
  const ver = chrome.runtime && chrome.runtime.getManifest ? chrome.runtime.getManifest().version : '';
  const sm = root.querySelector('.brand small');
  if (sm) sm.textContent = 'bn · local' + (ver ? ' · v' + ver : '');
} catch (e) { /* 忽略 */ }

// 字段问号：悬停/点击显示解释（固定定位，不会被滚动容器裁切）
let tipTimer = null;
function showTip(target) {
  const txt = target.dataset.tip;
  if (!txt || !el.tip) return;
  el.tip.textContent = txt;
  el.tip.style.display = 'block';
  const r = target.getBoundingClientRect();
  const tw = el.tip.offsetWidth;
  const th = el.tip.offsetHeight;
  const x = clamp(r.left + r.width / 2 - tw / 2, 8, window.innerWidth - tw - 8);
  let y = r.bottom + 6;
  if (y + th > window.innerHeight - 8) y = Math.max(8, r.top - th - 6);
  el.tip.style.left = x + 'px';
  el.tip.style.top = y + 'px';
}
function hideTip() { if (el.tip) el.tip.style.display = 'none'; }
root.addEventListener('mouseover', (e) => {
  const t = e.target && e.target.closest ? e.target.closest('.zz-help') : null;
  if (t) { clearTimeout(tipTimer); showTip(t); }
});
root.addEventListener('mouseout', (e) => {
  const t = e.target && e.target.closest ? e.target.closest('.zz-help') : null;
  if (t) { tipTimer = setTimeout(hideTip, 120); }
});
root.addEventListener('scroll', hideTip, true);
root.addEventListener('click', (e) => {
  const t = e.target && e.target.closest ? e.target.closest('.zz-help') : null;
  if (t) { clearTimeout(tipTimer); showTip(t); tipTimer = setTimeout(hideTip, 3000); }
});

// 列头 V/Γ 开关：真实鼠标点击先触发 mousedown——只在 mousedown 拦截并切换一次。
// （不能同时监听 click：真实点击里 MD+click 会各切换一次，净效果为零。）
document.addEventListener('mousedown', (e) => {
  const b = e.target && e.target.closest ? e.target.closest('.zz-hbtn') : null;
  if (!b) return;
  e.stopPropagation();
  e.preventDefault();
  if (b.dataset.kind === 'V') S.showVpct = !S.showVpct;
  else S.showGpct = !S.showGpct;
  saveUi();
  scheduleScan();
}, true);

// ---------------------------------------------------------------- 配置弹窗（Binance 只读 + DeepSeek）
async function openConfig() {
  el.cfgModal.classList.add('on');
  el.cfgMsg.textContent = '读取配置…';
  el.cfgMsg.className = 'cfgMsg';
  el.cfgBnKey.value = '';
  el.cfgBnSecret.value = '';
  el.cfgLlmKey.value = '';
  el.cfgBnHint.textContent = '—';
  el.cfgLlmHint.textContent = '—';
  const s = await send({ type: 'ext:settings:get' });
  if (s && !s.error) {
    const bn = s.bn || {};
    el.cfgBnHint.textContent = bn.configured ? `只读凭据已配置 · 末4位 ${bn.key_hint || '****'}` : '未配置';
    el.cfgLlmHint.textContent = s.configured ? `已配置 · 末4位 ${s.key_hint || '****'}` : '未配置';
    el.cfgLlmModel.value = s.model || 'deepseek-flash';
    el.cfgLlmEnabled.checked = s.enabled !== false;
    el.cfgMsg.textContent = '';
  } else {
    el.cfgMsg.textContent = '读取失败：' + ((s && s.error && s.error.message) || '面板未连接');
    el.cfgMsg.className = 'cfgMsg bad';
  }
}

async function saveConfig() {
  el.cfgMsg.textContent = '保存中…';
  el.cfgMsg.className = 'cfgMsg';
  const body = {
    api_key: (el.cfgLlmKey.value || '').trim(),
    model: el.cfgLlmModel.value,
    enabled: el.cfgLlmEnabled.checked,
    bn_key: (el.cfgBnKey.value || '').trim() || null,
    bn_secret: (el.cfgBnSecret.value || '').trim() || null,
    clear_key: false,
    clear_bn: false,
  };
  const r = await send({ type: 'ext:settings:save', body });
  if (r && !r.error) {
    el.cfgMsg.textContent = '已保存';
    el.cfgMsg.className = 'cfgMsg ok';
    el.cfgLlmKey.value = '';
    el.cfgBnKey.value = '';
    el.cfgBnSecret.value = '';
    setTimeout(() => {
      el.cfgModal.classList.remove('on');
      if (r.bn && r.bn.configured) loadPositions(true);
    }, 800);
  } else {
    el.cfgMsg.textContent = '保存失败：' + ((r && r.error && r.error.message) || '未知错误');
    el.cfgMsg.className = 'cfgMsg bad';
  }
}

async function testLlm() {
  el.cfgLlmHint.textContent = '测试中…';
  const r = await send({
    type: 'ext:settings:test',
    body: { api_key: (el.cfgLlmKey.value || '').trim(), model: el.cfgLlmModel.value },
  });
  if (r && !r.error) el.cfgLlmHint.textContent = r.ok ? `连通正常 · ${r.latency_ms}ms` : (r.message || '失败');
  else el.cfgLlmHint.textContent = '测试失败：' + ((r && r.error && r.error.message) || '面板未连接');
}

async function testBn() {
  el.cfgBnHint.textContent = '测试中…';
  const r = await send({
    type: 'ext:settings:bn_test',
    body: { key: (el.cfgBnKey.value || '').trim(), secret: (el.cfgBnSecret.value || '').trim() },
  });
  if (r && !r.error) el.cfgBnHint.textContent = r.ok ? '只读凭据可用' : (r.message || '失败');
  else el.cfgBnHint.textContent = '测试失败：' + ((r && r.error && r.error.message) || '面板未连接');
}

el.settingsBtn.addEventListener('click', openConfig);
el.cfgClose.addEventListener('click', () => el.cfgModal.classList.remove('on'));
el.cfgModal.addEventListener('click', (e) => { if (e.target === el.cfgModal) el.cfgModal.classList.remove('on'); });
el.cfgSave.addEventListener('click', saveConfig);
el.cfgLlmTest.addEventListener('click', testLlm);
el.cfgBnTest.addEventListener('click', testBn);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && el.cfgModal.classList.contains('on')) el.cfgModal.classList.remove('on');
});

// ---------------------------------------------------------------- 状态持久化
function saveUi() {
  try {
    chrome.storage.local.set({ ui: {
      collapsed: S.collapsed, width: S.width, tab: S.tab, posTab: S.posTab,
      showVpct: S.showVpct, showGpct: S.showGpct,
    } });
  } catch (e) { /* 忽略 */ }
}
function loadUi() {
  try {
    chrome.storage.local.get({ ui: null }, (v) => {
      if (!v || !v.ui) return;
      if (isNum(v.ui.width)) S.width = clamp(v.ui.width, MIN_WIDTH, MAX_WIDTH);
      S.tab = v.ui.tab || 'insight';
      S.posTab = ['hold', 'pnl', 'trades'].includes(v.ui.posTab) ? v.ui.posTab : 'hold';
      S.showVpct = !!v.ui.showVpct;
      S.showGpct = !!v.ui.showGpct;
      S.collapsed = !!v.ui.collapsed;
      applyUi();
    });
  } catch (e) { /* 忽略 */ }
}
function applyUi() {
  el.wrap.style.setProperty('--w', S.width + 'px');
  el.panel.hidden = S.collapsed;
  el.rail.hidden = !S.collapsed;
  el.resizer.style.display = S.collapsed ? 'none' : 'block';
  root.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === S.tab));
  root.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.dataset.pane === S.tab));
  applyDock();
  saveUi();
}

// 侧栏常驻时把原页面整体让位（原页面侧移，而不是被覆盖）
// 让位宽度 = 侧栏宽度 + 拖动条/描边实测占用（+12px 兜底，避免 1-2px 压边）
function appRoot() {
  const app = document.getElementById('__APP');
  if (app) return app;
  // 兜底：Binance 若换根节点 id，取高度 >400 的最大 body 子 div
  return Array.from(document.body.children).find((e) => (
    e.tagName === 'DIV' && e.clientHeight > 400 && e.offsetWidth > 600
  )) || null;
}

function applyDock() {
  const app = appRoot();
  if (!app) return;
  if (S.collapsed) {
    if (app.style.getPropertyValue('width')) app.style.removeProperty('width');
    return;
  }
  const want = 'calc(100vw - ' + (S.width + 12) + 'px)';
  if (app.style.getPropertyValue('width') !== want) {
    app.style.setProperty('width', want, 'important');
  }
}

// 收起/展开
$('#collapse').addEventListener('click', () => { S.collapsed = true; applyUi(); });
el.rail.addEventListener('click', () => { S.collapsed = false; applyUi(); });
root.querySelectorAll('.tabs button').forEach((b) => {
  b.addEventListener('click', () => {
    S.tab = b.dataset.tab;
    applyUi();
    if (S.tab === 'report') populateReportSelect();
    if (S.tab === 'positions') loadPositions();
    if (S.tab === 'price') {
      populatePriceSelect();
      loadPrice();
    }
  });
});

// 拖宽
(() => {
  let dragging = false;
  let startX = 0;
  let startW = 0;
  el.resizer.addEventListener('pointerdown', (e) => {
    dragging = true;
    startX = e.clientX;
    startW = S.width;
    el.resizer.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  el.resizer.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    S.width = clamp(startW + (startX - e.clientX), MIN_WIDTH, MAX_WIDTH);
    el.wrap.style.setProperty('--w', S.width + 'px');
    applyDock();
  });
  el.resizer.addEventListener('pointerup', () => { dragging = false; saveUi(); });
})();

// 主题跟随页面
function detectTheme() {
  const next = document.body.classList.contains('dark') ? 'dark' : 'light';
  if (next !== S.theme) {
    S.theme = next;
    el.wrap.dataset.theme = next;
    // 页面内徽标/色条/字段角标是内联色，主题切换后清掉重建
    document.querySelectorAll('.zz-badges, .zz-strip').forEach((n) => n.remove());
    scheduleScan();
    return;
  }
  el.wrap.dataset.theme = next;
}

// 状态灯
function setStatus(kind, text) {
  el.dot.className = 'dot ' + (kind === 'on' ? 'on' : kind === 'off' ? 'off' : kind === 'load' ? 'load' : '');
  el.dotRail.className = 'dot ' + el.dot.className.split(' ').slice(1).join(' ');
  el.footDot.style.color = kind === 'on' ? 'var(--green)' : kind === 'off' ? 'var(--red)' : 'var(--t3)';
  if (text) el.footTxt.textContent = text;
  el.banner.classList.toggle('show', kind === 'off');
}

// ---------------------------------------------------------------- 数据加载
function ensureData(exp, force) {
  const hit = S.data.get(exp);
  if (!force && hit && Date.now() - hit.ts < REFRESH_MS) return;
  if (S.inflight.get(exp)) return;
  S.inflight.set(exp, true);
  setStatus('load');
  send({ type: 'ext:chain', underlying: S.underlying, expiry: exp }).then((resp) => {
    S.inflight.delete(exp);
    if (resp && !resp.error) {
      const real = resp.expiry || exp;
      S.data.set(real, { ts: Date.now(), d: resp });
      S.online = true;
      S.err = null;
      setStatus('on', 'bn-面板 已连接');
      scheduleScan();
      if (S.expiry === real) renderInsight();
    } else {
      S.online = false;
      S.err = (resp && resp.error) || { code: 'unknown', message: '未知错误' };
      const offline = S.err.code === 'offline' || S.err.code === 'network';
      setStatus(offline ? 'off' : 'on', offline ? 'agent 未连接' : 'bn-面板 已连接');
      if (S.expiry === exp) renderInsight();
    }
  });
}

function currentData() {
  const hit = S.expiry && S.data.get(S.expiry);
  return hit ? hit.d : null;
}

// ---------------------------------------------------------------- 洞察渲染
const IDX_NAMES = { '^GSPC': 'SPX', '^NDX': 'NDX', '^VIX': 'VIX', 'DX-Y.NYB': 'DXY' };
function fngCn(label) {
  const m = { 'Extreme Fear': '极度恐惧', Fear: '恐惧', Neutral: '中性', Greed: '贪婪', 'Extreme Greed': '极度贪婪' };
  return m[label] || label || '';
}
function fngClass(label) {
  if (!label) return '';
  if (/Fear/.test(label)) return 'dn';
  if (/Greed/.test(label)) return 'up';
  return '';
}

// 美股（NYSE）交易状态：开盘/盘前/盘后/收盘/周末 + 倒计时。用 ET 时区计算，自动处理冬夏令时。
function usMarketStatus(now) {
  try {
    const t = now || Date.now();
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit',
      second: '2-digit', hour12: false,
    });
    const p = {};
    for (const x of f.formatToParts(t)) p[x.type] = x.value;
    const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
    const cur = (Number(p.hour) % 24) * 3600 + Number(p.minute) * 60 + Number(p.second);
    const OPEN = 9 * 3600 + 30 * 60;
    const CLOSE = 16 * 3600;
    const AFTER = 20 * 3600;
    const weekday = wd >= 1 && wd <= 5;
    const clock = (s) => {
      s = Math.max(0, Math.round(s));
      const d = Math.floor(s / 86400);
      const h = String(Math.floor((s % 86400) / 3600)).padStart(2, '0');
      const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');
      return (d ? d + '天' : '') + h + ':' + m + ':' + ss;
    };
    if (weekday && cur >= OPEN && cur < CLOSE) {
      return { cls: 'up', label: '开盘中', target: '距收盘', clock: clock(CLOSE - cur) };
    }
    if (weekday && cur >= CLOSE && cur < AFTER) {
      const days = wd === 5 ? 3 : 1;
      return { cls: '', label: '盘后', target: '距开盘', clock: clock(days * 86400 + OPEN - cur) };
    }
    if (weekday && cur >= AFTER) {
      const days = wd === 5 ? 3 : 1;
      return { cls: '', label: '已收盘', target: '距开盘', clock: clock(days * 86400 + OPEN - cur) };
    }
    if (weekday) {
      return { cls: '', label: '盘前', target: '距开盘', clock: clock(OPEN - cur) };
    }
    const toMon = ((8 - wd) % 7) * 86400 + OPEN - cur;
    return { cls: 'dim', label: '周末休市', target: '距开盘', clock: clock(toMon) };
  } catch (e) {
    return null;
  }
}

// 秒级跳动：1s 一次只更新时钟文本与状态标签；元素被重渲染替换后自动停止
let usClockTimer = null;
function startUsClock() {
  if (usClockTimer) clearInterval(usClockTimer);
  usClockTimer = setInterval(() => {
    const c = root.querySelector('#usClock');
    if (!c || !c.isConnected) { clearInterval(usClockTimer); usClockTimer = null; return; }
    const us = usMarketStatus();
    if (!us) return;
    c.textContent = us.clock;
    const stEl = root.querySelector('#usState');
    if (stEl) stEl.textContent = us.label;
  }, 1000);
}
function fmtBig(v) {
  if (!isNum(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e12) return (v / 1e12).toFixed(2) + 'T';
  if (a >= 1e9) return (v / 1e9).toFixed(1) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(0) + 'M';
  return fmtNum(v, 2);
}

// 三要素共享计算：方向(Δ) / 时间(Θ) / 隐波(IV)。洞察页与三要素浮窗共用同一套口径。
function threeFactorCalc(d, iv) {
  const chain = (d && d.chain) || [];
  const spot = iv && iv.spot != null ? iv.spot : (d && d.spot);
  const rv = (iv && iv.rv) || {};
  const atm = (iv && iv.atm) || {};
  const tteRow = chain[0] ? (chain[0].call || chain[0].put) : null;
  const dteDays = tteRow && isNum(tteRow.tte_year) ? tteRow.tte_year * 365 : null;
  const dteText = dteDays == null ? '—'
    : dteDays < 1 ? (dteDays * 24).toFixed(1) + 'h'
      : dteDays < 10 ? dteDays.toFixed(1) + '天' : Math.round(dteDays) + '天';
  const cliff = dteDays == null ? '—' : dteDays <= 3 ? 'θ 悬崖（≤3天）' : dteDays <= 7 ? '最后一周' : '时间充裕';
  const deltaUsd = (r) => {
    if (!r) return null;
    if (isNum(r.delta_usd)) return r.delta_usd;
    if (isNum(r.delta) && isNum(spot)) return r.delta * spot * 0.01;
    return null;
  };
  let callD = 0;
  let putD = 0;
  for (const row of chain) {
    callD += deltaUsd(row.call) || 0;
    putD += deltaUsd(row.put) || 0;
  }
  const netD = callD + putD;
  const grossD = Math.abs(callD) + Math.abs(putD);
  const tilt = grossD ? netD / grossD : 0;
  const tiltText = Math.abs(tilt) < 0.2 ? '方向中性' : tilt > 0 ? 'Δ 偏多' : 'Δ 偏空';
  const maxD = Math.max(Math.abs(callD), Math.abs(putD), 1);
  const atmRow = chain.find((r) => r.strike === atm.strike)
    || (chain.length && isNum(spot)
      ? chain.reduce((a, b) => (Math.abs(b.strike - spot) < Math.abs(a.strike - spot) ? b : a))
      : null);
  const atmTs = [];
  if (atmRow) {
    for (const side of ['call', 'put']) {
      const r = atmRow[side];
      if (r && isNum(r.theta_usd) && isNum(r.mark) && r.mark > 0) {
        atmTs.push({ theta: r.theta_usd, pct: Math.abs(r.theta_usd) / r.mark, dUsd: deltaUsd(r) });
      }
    }
  }
  const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const atmTheta = avg(atmTs.map((x) => x.theta));
  const atmThetaPct = avg(atmTs.map((x) => x.pct));
  const beMove = avg(atmTs.filter((x) => isNum(x.dUsd) && x.dUsd !== 0)
    .map((x) => Math.abs(x.theta) / Math.abs(x.dUsd)));
  const thetaPicks = [];
  for (const row of chain) {
    if (!isNum(spot) || Math.abs(row.strike / spot - 1) > 0.08) continue;
    for (const side of ['call', 'put']) {
      const r = row[side];
      if (!r || !isNum(r.theta_usd) || !isNum(r.mark) || r.mark <= 0 || !isNum(r.delta)) continue;
      if (Math.abs(r.delta) < 0.15 || Math.abs(r.delta) > 0.85) continue;
      thetaPicks.push({ strike: row.strike, cp: r.cp, theta: r.theta_usd, pct: Math.abs(r.theta_usd) / r.mark });
    }
  }
  thetaPicks.sort((a, b) => Math.abs(b.theta) - Math.abs(a.theta));
  const topT = thetaPicks.slice(0, 3);
  const maxT = topT.length ? Math.abs(topT[0].theta) : 1;
  const atmDeltaC = atmRow && atmRow.call && isNum(atmRow.call.delta) ? atmRow.call.delta : null;
  const atmDeltaP = atmRow && atmRow.put && isNum(atmRow.put.delta) ? atmRow.put.delta : null;
  const combo = (S.review && S.review.combo && S.review.combo[S.underlying]) || null;
  const posTheta = combo && isNum(combo.theta) ? combo.theta : null;
  const deltaConc = tiltText;
  const thetaConc = dteDays == null ? '时间未知' : dteDays <= 3 ? 'θ 悬崖' : dteDays <= 7 ? '时间偏紧' : '时间充裕';
  const ivConc = isNum(rv.vrp) ? (rv.vrp <= -3 ? '买 IV' : rv.vrp >= 5 ? '卖 IV' : 'IV 中性') : 'IV 未知';
  // 环境检查（规则生成，非建议）
  const favored = [];
  const chk = [];
  if (chain.length) {
    if (Math.abs(tilt) < 0.2) {
      favored.push('区间', '双侧');
      chk.push({ ic: 'mid', name: '方向', txt: `中性：净 Δ ${fmtSigned(netD)} $/1%（上行 ${fmtNum(callD, 0)} / 下行 ${fmtNum(putD, 0)}）` });
    } else {
      favored.push(tilt > 0 ? '做多方向' : '做空方向', '波段');
      chk.push({ ic: 'ok', name: '方向', txt: `${tilt > 0 ? '偏多' : '偏空'}：净 Δ ${fmtSigned(netD)} $/1%，上行 ${fmtNum(callD, 0)} / 下行 ${fmtNum(putD, 0)}` });
    }
  }
  if (atmThetaPct != null) {
    const heavy = atmThetaPct > 0.6;
    const st = heavy ? 'bad' : atmThetaPct > 0.25 ? 'mid' : 'ok';
    if (heavy) favored.push('日内', '卖 Theta', '忌重仓过夜');
    else if (atmThetaPct <= 0.25) favored.push('买方持有');
    chk.push({
      ic: st, name: '时间',
      txt: `ATM 损耗 ${(atmThetaPct * 100).toFixed(1)}%/天${beMove != null ? ` · 打平需现货 ±${beMove.toFixed(2)}%/天` : ''}${dteDays != null && dteDays <= 3 ? ' · θ 悬崖' : ''}`,
      fav: heavy ? '利：日内 / 卖 Theta；忌买方过夜'
        : atmThetaPct <= 0.25 ? '利：买方持有（时间成本轻）' : '中性：时间成本可接受',
    });
  }
  if (isNum(rv.vrp)) {
    if (rv.vrp <= -3) {
      favored.push('买 IV', '做多波动率');
      chk.push({ ic: 'ok', name: '隐波', txt: `IV 偏便宜：IV−RV30 ${fmtSigned(rv.vrp)}pt（IV ${fmtIv(atm.iv)} vs RV30 ${fmtIv(rv.rv30)}）${isNum(atm.hist_pct) && atm.hist_pct <= 0.2 ? ' · 24h 低位' : ''}`, fav: '利：买 IV / 做多波动率' });
    } else if (rv.vrp >= 5) {
      favored.push('卖 IV', '收溢价');
      chk.push({ ic: 'ok', name: '隐波', txt: `IV 偏贵：IV−RV30 +${rv.vrp}pt（IV ${fmtIv(atm.iv)} vs RV30 ${fmtIv(rv.rv30)}）${isNum(atm.hist_pct) && atm.hist_pct >= 0.8 ? ' · 24h 高位' : ''}`, fav: '利：卖 IV / 高抛收溢价' });
    } else {
      chk.push({ ic: 'mid', name: '隐波', txt: `IV 与 RV30 接近：${fmtSigned(rv.vrp)}pt（IV ${fmtIv(atm.iv)}）` });
    }
  }
  const seen = new Set();
  const favoredTxt = favored.filter((x) => (seen.has(x) ? false : (seen.add(x), true))).join(' · ');
  return {
    chain, spot, rv, atm, dteDays, dteText, cliff,
    netD, callD, putD, grossD, tilt, tiltText, maxD, atmRow, atmTheta, atmThetaPct, beMove,
    topT, maxT, atmDeltaC, atmDeltaP, posTheta,
    deltaConc, thetaConc, ivConc, favored, chk, favoredTxt,
  };}

function renderInsight() {
  const d = currentData();
  const iv = S.iv && !S.iv.error ? S.iv : null;
  const err = (S.iv && S.iv.error) || S.err;
  if (!d && !iv) {
    if (err) {
      const offline = err.code === 'offline' || err.code === 'network';
      el.insight.innerHTML = '<div class="empty">' + (offline
        ? 'agent 未连接。启动本机 bn-面板 后，这里会自动出现洞察。'
        : '当前标的暂无数据：' + esc(err.message || '面板目前只覆盖 BTC / ETH 期权。')) + '</div>';
    } else {
      el.insight.innerHTML = '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
    }
    return;
  }
  if (!iv) {
    el.insight.innerHTML = '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
    return;
  }

  const atm = iv.atm || {};
  const term = iv.term || {};
  const skew = iv.skew || {};
  const rv = iv.rv || {};
  const fng = iv.fng || {};
  const st = iv.stables || {};
  const mac = iv.macro || {};
  const idxRows = (mac.indices || []).map((x) => ({
    name: IDX_NAMES[x.symbol] || x.name, price: x.price, chg: x.chg,
  }));
  const corrRows = (mac.corr || []).slice(0, 4);
  const stChg = st.chg1d;
  const us = usMarketStatus();
  // 中国宏观（akshare）
  const cn = iv.macroCn || {};
  const cnIdx = (cn.indices || []).map((x) => ({
    name: x.name, price: x.price, chg: x.chg,
  }));
  const spot = iv.spot != null ? iv.spot : (d && d.spot);
  const chg = d && d.change;
  const rows = term.rows || [];
  const tmin = term.lo;
  const tmax = term.hi;

  const posBar = (label, v) => `
    <div class="ivLine"><span>${label}</span>
      <div class="bar"><i style="width:${v == null ? 0 : clamp(v * 100, 2, 100)}%"></i></div>
      <b>${fmtPct(v, 0)}</b></div>`;
  const dPt = (v) => (isNum(v)
    ? `<b class="${v > 0 ? 'up' : v < 0 ? 'dn' : ''}">${v > 0 ? '+' : ''}${v.toFixed(1)}pt</b>`
    : '<b>—</b>');

  const termRows = rows.map((r) => {
    const w = (tmin != null && tmax != null && tmax > tmin)
      ? clamp(((r.atm_iv - tmin) / (tmax - tmin)) * 100, 4, 100) : 50;
    return `<div class="tRow ${r.current ? 'cur' : ''}">
      <span>${expToDate(r.expiry).slice(5)}</span>
      <div class="tBar"><i style="width:${w}%"></i></div>
      <b>${fmtIv(r.atm_iv)}</b></div>`;
  }).join('');

  const movers = (iv.movers || []).slice(0, 4).map((m) => {
    const v = isNum(m.d24h) ? m.d24h : m.d1h;
    const unit = isNum(m.d24h) ? '/24h' : '/1h';
    return `<div class="it" data-exp="${esc(iv.expiry)}" data-strike="${m.strike}" data-side="${m.cp === 'C' ? 'call' : 'put'}">
      <span class="side ${m.cp === 'C' ? 'c' : 'p'}">${m.cp}</span>
      <span class="sym">${fmtNum(m.strike, 0)}</span>
      <span class="iv">${fmtIv(m.iv)}</span>
      <span class="d ${isNum(v) ? (v > 0 ? 'up' : v < 0 ? 'dn' : '') : ''}">${isNum(v) ? (v > 0 ? '+' : '') + v.toFixed(1) + 'pt' : '—'}</span>
      <span class="pct">${isNum(m.pct) ? Math.round(m.pct * 100) + '%' : ''}${isNum(m.pct) ? ' · ' : ''}${unit.replace('/', '')}</span>
    </div>`;
  }).join('');

  const anoms = d ? anomalyList(d, 5) : [];
  const events = (iv.events || []).slice(0, 3);

  // ---- 三要素：方向 / 时间 / 隐波（计算提取为 threeFactorCalc，浮窗复用） ----
  const tf = threeFactorCalc(d, iv);
  const { chain, dteDays, dteText, cliff, netD, callD, putD, grossD, tilt, tiltText, maxD,
    atmTheta, atmThetaPct, beMove, thetaConc, deltaConc, ivConc, atmDeltaC, atmDeltaP,
    topT, maxT, favored, chk, favoredTxt, posTheta } = tf;
  const chkHtml = (chk.length ? `
    <div class="sec" style="margin-top:0"><b>今日环境检查${q('规则按方向/时间/隐波三要素生成，给出当前环境更匹配的打法，不构成交易建议。')}</b><span>规则生成 · 非建议</span></div>
    <div class="chk">
      ${chk.map((x) => `<div class="chkRow"><span class="chkIc ${x.ic}">${x.ic === 'bad' ? '✗' : x.ic === 'ok' ? '✓' : '—'}</span>
        <div class="chkBody"><span class="chkName">${esc(x.name)}</span><span class="chkTxt">${esc(x.txt)}</span>
        ${x.fav ? `<span class="chkFav">→ <b>${esc(x.fav)}</b></span>` : ''}</div></div>`).join('')}
      ${favoredTxt ? `<div class="chkSum">当前环境较匹配：<b>${esc(favoredTxt)}</b>（是否交易、仓位由你决定）</div>` : ''}
    </div>` : '');

  el.insight.innerHTML = `
    <div class="ivTopLine">
      <span>现货 <b>${fmtNum(spot, 1)}</b></span>
      <span style="color:${isNum(chg) && chg < 0 ? 'var(--red)' : 'var(--green)'}">${isNum(chg) ? (chg >= 0 ? '+' : '') + (chg * 100).toFixed(2) + '%' : ''}</span>
      <span>DTE <b>${dteText}</b></span>
      <span style="margin-left:auto">${esc(expToDate(iv.expiry))}</span>
    </div>

    ${(isNum(fng.value) || isNum(st.total) || idxRows.length || us) ? `<div class="macroCard">
      ${us ? `<div class="usHero">
        <div class="usLeft">
          <span class="usName">美股 NYSE${q('纽约交易所交易状态：09:30–16:00（美东）为开盘中；倒计时已自动处理冬夏令时。')}</span>
          <span class="usState ${us.cls}" id="usState">${esc(us.label)}</span>
        </div>
        <div class="usClockWrap">
          <b class="usClock ${us.cls}" id="usClock">${esc(us.clock)}</b>
          <span class="usTarget">${esc(us.target)}</span>
        </div>
      </div>` : ''}
      <div class="mTop">
        ${isNum(fng.value) ? `<span class="mChip">恐贪 <b class="${fngClass(fng.label)}">${fng.value}</b> <em class="${fngClass(fng.label)}">${esc(fngCn(fng.label))}</em>${q('加密恐惧与贪婪指数：0=极度恐惧，100=极度贪婪，反映市场情绪。')}</span>` : ''}
        ${isNum(st.total) ? `<span class="mChip">稳定币 <b>${fmtBig(st.total)}</b>${isNum(stChg) ? ` <em class="${stChg >= 0 ? 'up' : 'dn'}">${stChg >= 0 ? '+' : '-'}${fmtBig(Math.abs(stChg))}/24h</em>` : ''}${q('主流稳定币总供应量；日变化反映场内资金的流入/流出。')}</span>` : ''}
      </div>
      ${idxRows.length ? `<div class="mIdx">${idxRows.map((x) => `<div class="mIdxItem"><span>${esc(x.name)}</span><b>${fmtNum(x.price, 2)}</b><em class="${isNum(x.chg) && x.chg < 0 ? 'dn' : 'up'}">${isNum(x.chg) ? (x.chg >= 0 ? '+' : '') + (x.chg * 100).toFixed(2) + '%' : '—'}</em></div>`).join('')}</div>` : ''}
      ${corrRows.length ? `<div class="mCorr">关联（${mac.days || 30}日）：${corrRows.map((c) => `${esc(c.label)} <b>${isNum(c.value) ? c.value.toFixed(2) : '—'}</b>`).join(' · ')}${q('过去 N 日收益率的相关系数（-1~1），绝对值越高联动越强。')}</div>` : ''}
      ${(cnIdx.length || isNum(cn.usdcny)) ? `<div class="mCn">
        <div class="mCnTitle">中国${q('akshare 数据源：A 股指数（新浪）、人民币中间价（中行）、国债收益率（中债）、CPI/PMI（国家统计局）。缓存 10 分钟。')}</div>
        ${cnIdx.length ? `<div class="mIdx mIdx3">${cnIdx.map((x) => `<div class="mIdxItem"><span>${esc(x.name)}</span><b>${fmtNum(x.price, 2)}</b><em class="${isNum(x.chg) && x.chg < 0 ? 'dn' : 'up'}">${isNum(x.chg) ? (x.chg >= 0 ? '+' : '') + x.chg.toFixed(2) + '%' : '—'}</em></div>`).join('')}</div>` : ''}
        <div class="mTop">
          ${isNum(cn.usdcny) ? `<span class="mChip">USDCNY <b>${cn.usdcny.toFixed(4)}</b>${q('人民币中间价（中行，每 100 美元报价 ÷100）。')}</span>` : ''}
          ${isNum(cn.bond10y) ? `<span class="mChip">国债10Y <b>${cn.bond10y.toFixed(3)}%</b>${q('中债 10 年期国债到期收益率。')}</span>` : ''}
          ${isNum(cn.cpi_yoy) ? `<span class="mChip">CPI <b class="${cn.cpi_yoy >= 0 ? 'up' : 'dn'}">${cn.cpi_yoy >= 0 ? '+' : ''}${cn.cpi_yoy.toFixed(1)}%</b> <em>${esc(cn.cpi_month || '')}</em>${q('居民消费价格指数同比（国家统计局）。')}</span>` : ''}
          ${isNum(cn.pmi_mfg) ? `<span class="mChip">PMI <b class="${cn.pmi_mfg >= 50 ? 'up' : 'dn'}">${cn.pmi_mfg.toFixed(1)}</b> <em>${esc(cn.pmi_month || '')}</em>${q('制造业采购经理指数：≥50 扩张，&lt;50 收缩。')}</span>` : ''}
        </div>
      </div>` : ''}
    </div>` : ''}

    ${chkHtml}
    <div class="sec"><b>三要素</b><span>Delta · Theta · IV</span>
      <button type="button" class="tfOpen" id="tfOpen" title="在页面上浮动显示三要素评估（可拖动）">⇱ 浮窗</button></div>

    <div class="pil delta">
      <div class="pilH"><b>① 方向 · Delta</b><span>$/1% 敞口</span></div>
      <div class="pilConc">${esc(deltaConc)}</div>
      <div class="pilMain"><b>${netD >= 0 ? '+' : '-'}${fmtNum(Math.abs(netD), 0)}</b><span>$/1% 净 Δ${q('全链所有合约各 1 张的净 Delta × 现货 × 1%：标的涨 1% 时的合计美元盈亏。正=偏多，负=偏空。')}（全链 1 张/档）</span></div>
      <div class="mini">
        <div class="mRow"><span>上行 Δ${q('看涨侧每 1% 现货的美元 Delta 敞口。')}</span><div class="mBar"><i style="width:${clamp((Math.abs(callD) / maxD) * 100, 4, 100)}%;background:var(--blue)"></i></div><b>${callD >= 0 ? '+' : ''}${fmtNum(callD, 0)}</b></div>
        <div class="mRow"><span>下行 Δ${q('看跌侧每 1% 现货的美元 Delta 敞口（负值）。')}</span><div class="mBar"><i style="width:${clamp((Math.abs(putD) / maxD) * 100, 4, 100)}%;background:var(--red)"></i></div><b>${putD >= 0 ? '+' : ''}${fmtNum(putD, 0)}</b></div>
      </div>
      <div class="pilRows" style="margin-top:6px">
        <div class="pRow"><span>ATM Δ${q('平值 Call/Put 的 Delta：标的变动 1 单位，期权价约变动 Δ 单位。')}（C / P）</span><b>${atmDeltaC != null ? atmDeltaC.toFixed(2) : '—'} / ${atmDeltaP != null ? atmDeltaP.toFixed(2) : '—'}</b></div>
      </div>
    </div>

    <div class="pil theta">
      <div class="pilH"><b>② 时间 · Theta</b><span>ATM 时间成本</span></div>
      <div class="pilConc">${esc(thetaConc)}</div>
      <div class="pilMain"><b>${atmTheta != null ? '-' + fmtNum(Math.abs(atmTheta), 2) : '—'}</b><span>$/天 · ATM ${atmThetaPct != null ? (atmThetaPct * 100).toFixed(1) + '%' : '—'}${q('ATM 每张每天的权利金损耗（$）；百分比是损耗占当前权利金的比例，越大时间成本越贵。')}/天</span></div>
      <div class="pilRows">
        <div class="pRow"><span>打平需现货${q('|Θ| ÷ |Δ$|：标的每天需要动多少才能抵消时间损耗。')}</span><b>${beMove != null ? '±' + beMove.toFixed(2) + '%/天' : '—'}</b></div>
        ${posTheta != null ? `<div class="pRow"><span>你的持仓 Θ${q('你当前持仓的合计 Theta：每天的时间价值损耗（$）。')}</span><b class="${posTheta < 0 ? 'dn' : ''}">${posTheta > 0 ? '+' : ''}${fmtNum(posTheta, 1)}/天</b></div>` : ''}
        <div class="pRow"><span>θ 损耗 Top3${q('近 ATM（|Δ| 0.15–0.85）中每天损耗美元最多的 3 档合约。')}</span><b>|Δ| 0.15–0.85</b></div>
      </div>
      ${topT.length ? `<div class="mini">${topT.map((x) => `<div class="mRow"><span>${fmtNum(x.strike, 0)}${x.cp}</span><div class="mBar"><i style="width:${clamp((Math.abs(x.theta) / maxT) * 100, 4, 100)}%;background:var(--orange)"></i></div><b>${fmtNum(x.theta, 1)}/天</b></div>`).join('')}</div>` : ''}
    </div>

    <div class="pil iv">
      <div class="pilH"><b>③ 隐波 · IV</b><span>期限 ${fmtPct(term.pos, 0)} · 微笑 ${fmtPct(atm.iv_pos, 0)}</span></div>
      <div class="pilConc">${esc(ivConc)}</div>
      <div class="pilMain"><b>${fmtIv(atm.iv)}</b><span>ATM · RV30 ${fmtIv(rv.rv30)}</span></div>
      <div class="ivLines" style="margin-top:7px">
        ${posBar('微笑位置' + q('本到期 ATM IV 在整条微笑（最低~最高）中的位置：0%=最便宜，100%=最贵。'), atm.iv_pos)}
        ${posBar('期限位置' + q('本到期 ATM IV 在各到期中的位置：0%=最近端最便宜。'), term.pos)}
        ${posBar('24h 分位' + q('ATM IV 在过去 24 小时自身轨迹中的分位；样本不足时显示 —。'), atm.hist_pct)}
      </div>
      <div class="ivDelta">1h ${dPt(atm.d1h)} · 24h ${dPt(atm.d24h)} · IV−RV30${q('ATM IV 减 30 日已实现波动率：正=隐含贵于实际，负=偏便宜。')} ${dPt(rv.vrp)}</div>
      <div class="pilRows"><div class="pRow"><span>25Δ 偏斜${q('25Δ Put IV 减 25Δ Call IV：正值=看跌侧溢价（skew 偏陡）。')}（P/C）</span><b>${fmtIv(skew.p25_iv)} / ${fmtIv(skew.c25_iv)}（${isNum(skew.skew25) ? (skew.skew25 >= 0 ? '+' : '') + (skew.skew25 * 100).toFixed(1) + 'pt' : '—'}）</b></div></div>
    </div>

    <div class="sec"><b>观察</b><span>规则生成 · 非建议</span></div>
    <div class="obsGrid">
      <div class="obsRow"><span class="obsTag d">方向</span><div><b>${esc(deltaConc)}</b> · 净 Δ <em>${fmtSigned(netD)}</em> $/1%（上 ${fmtNum(callD, 0)} / 下 ${fmtNum(putD, 0)}）</div></div>
      <div class="obsRow"><span class="obsTag t">时间</span><div><b>${esc(thetaConc)}</b> · ATM 损耗 <em>${atmThetaPct != null ? (atmThetaPct * 100).toFixed(1) + '%' : '—'}</em>/天${beMove != null ? `，打平需现货 <em>±${beMove.toFixed(2)}%</em>/天` : ''}</div></div>
      <div class="obsRow"><span class="obsTag v">隐波</span><div><b>${esc(ivConc)}</b> · IV <em>${fmtIv(atm.iv)}</em> vs RV30 <em>${fmtIv(rv.rv30)}</em>${isNum(rv.vrp) ? `（${rv.vrp >= 0 ? '+' : ''}${rv.vrp}pt）` : ''}，期限 <em>${fmtPct(term.pos, 0)}</em></div></div>
      ${isNum(skew.skew25) ? `<div class="obsRow"><span class="obsTag v">偏斜</span><div><b>${skew.skew25 >= 0 ? '看跌溢价' : '看涨溢价'}</b> · 25Δ <em>${(Math.abs(skew.skew25) * 100).toFixed(1)}pt</em>（P ${fmtIv(skew.p25_iv)} / C ${fmtIv(skew.c25_iv)}）</div></div>` : ''}
    </div>

    <div class="sec"><b>期限结构${q('各到期的 ATM IV。近→远为正表示远月更贵（正挂），为负表示倒挂。')}</b><span>近→远 ${isNum(term.slope) ? (term.slope >= 0 ? '+' : '') + (term.slope * 100).toFixed(1) + 'pt' : '—'}</span></div>
    ${termRows ? `<div class="term">${termRows}</div>` : '<div class="empty">期限数据缺失。</div>'}

    <div class="sec"><b>偏斜 25Δ${q('25Δ Put IV 减 25Δ Call IV；正值表示看跌侧溢价更高。10Δ 是更外侧的翼端偏斜。')}</b><span>${isNum(skew.skew25)
      ? (skew.skew25 >= 0 ? '看跌溢价 +' : '看涨溢价 ') + Math.abs(skew.skew25 * 100).toFixed(1) + 'pt'
      : '—'}</span></div>
    <div class="skew">
      <div class="sk p"><span>P25</span><b>${fmtIv(skew.p25_iv)}</b><i>${fmtNum(skew.p25_strike, 0)}</i></div>
      <div class="sk"><span>ATM</span><b>${fmtIv(atm.iv)}</b><i>${fmtNum(atm.strike, 0)}</i></div>
      <div class="sk c"><span>C25</span><b>${fmtIv(skew.c25_iv)}</b><i>${fmtNum(skew.c25_strike, 0)}</i></div>
    </div>
    <div class="ivDelta" style="margin-top:6px">10Δ 翼端：P ${fmtIv(skew.p10_iv)} / C ${fmtIv(skew.c10_iv)}${
      isNum(skew.skew10) ? ' · 差 ' + (skew.skew10 >= 0 ? '+' : '') + (skew.skew10 * 100).toFixed(1) + 'pt' : ''}</div>

    <div class="sec"><b>IV 异动</b><span>按 1h/24h 变化</span></div>
    ${movers ? `<div class="mv">${movers}</div>` : '<div class="empty">IV 历史样本不足（面板运行一段时间后再看）。</div>'}

    <div class="sec"><b>IV 拥挤 / 低估</b><span>点击定位</span></div>
    ${anoms.length ? `<div class="anom">${anoms.map((a) => `
      <div class="it" data-exp="${a.exp}" data-strike="${a.strike}" data-side="${a.side}">
        <span class="side ${a.side === 'call' ? 'c' : 'p'}">${a.side === 'call' ? 'C' : 'P'}</span>
        <span class="strike">${fmtNum(a.strike, 0)}</span>
        <span class="tags">${a.tags.map((t) => `<span class="tag ${t.kind}">${esc(t.label)}</span>`).join('')}</span>
        <span class="iv"><b>${fmtIv(a.iv)}</b><span>分位 ${fmtPct(a.pct, 0)}</span></span>
      </div>`).join('')}</div>` : '<div class="empty">当前到期没有触发阈值的合约。</div>'}

    ${events.length ? `<div class="sec"><b>即将发生</b><span>宏观事件</span></div>
      <div class="events">${events.map((ev) => `<div class="event"><b>${esc(ev.name)}</b><span>${esc((ev.dt || '').slice(5, 16))}</span></div>`).join('')}</div>` : ''}

    <details class="legendBox">
      <summary>图例与口径说明${q('所有字段定义与计算口径。')}</summary>
      <div class="legend">
        <i>Δ $/1%</i> = 每 1% 现货的美元 Delta（1 张/档）<br>
        <i>Θ/天</i> = 每张每天权利金损耗；θ% = 占权利金比例<br>
        <i>打平需现货</i> = |Θ| / |Δ$|，抵消时间损耗所需的日波动<br>
        <i>微笑 / 期限 / 24h 分位</i> = IV 在本到期微笑、各到期、自身 24h 轨迹中的位置<br>
        <i>IV−RV30</i> = ATM IV 减 30 日已实现波动率（正=隐含贵于实际）<br>
        <i>25Δ 偏斜</i> = 25Δ Put IV 减 25Δ Call IV（看跌溢价）<br>
        <i>行内徽标</i> = C/P 侧 IV 的链内贵贱（≤25% 低，≥70% 拥）
      </div>
    </details>
    <div class="empty" style="padding-top:8px">数据 ${esc(String(iv.updated || '').slice(11, 19))} · 到期 ${esc(expToDate(iv.expiry))} · 样本 ${fmtNum(atm.samples, 0)}</div>
  `;

  el.insight.querySelectorAll('.it').forEach((node) => {
    node.addEventListener('click', () => {
      const exp = node.dataset.exp;
      const strike = Number(node.dataset.strike);
      S.selected = { exp, strike, side: node.dataset.side };
      flashStrike(exp, strike);
    });
  });
  startUsClock();
  const tfBtn = root.querySelector('#tfOpen');
  if (tfBtn) tfBtn.addEventListener('click', () => toggleTfWin());
}

// IV 引擎数据（按到期取，缓存 12s）
function loadIV(exp, force) {
  if (!exp) return;
  if (S.iv && S.iv.expiry === exp && !force && Date.now() - S.ivTs < 12000) {
    renderInsight();
    return;
  }
  if (S.ivInflight === exp) return;
  S.ivInflight = exp;
  send({ type: 'ext:iv', underlying: S.underlying, expiry: exp }).then((resp) => {
    if (S.ivInflight === exp) S.ivInflight = null;
    if (resp && !resp.error) {
      S.iv = resp;
      S.ivTs = Date.now();
    } else {
      S.iv = { error: (resp && resp.error) || { code: 'unknown', message: 'IV 数据加载失败' } };
      S.ivTs = 0;
    }
    if (S.expiry === exp) renderInsight();
  });
}

function anomalyList(d, limit) {
  const score = { iv_rich: 3, iv_cheap: 2, gamma_wall: 2, vol_spike: 2, spread_wide: 1 };
  const out = [];
  for (const row of d.chain || []) {
    for (const side of ['call', 'put']) {
      const r = row[side];
      if (!r || !r.flags || !r.flags.length) continue;
      const sc = r.flags.reduce((acc, f) => acc + (score[f.code] || 0), 0);
      if (!sc) continue;
      out.push({
        exp: d.expiry, strike: row.strike, side, iv: r.iv_mid, pct: r.iv_percentile,
        score: sc,
        tags: r.flags.map((f) => ({ label: f.label, kind: f.level === 'warn' ? 'rich' : f.level === 'good' ? 'cheap'
          : f.level === 'accent' ? 'wall' : f.level === 'hot' ? 'hot' : 'dim' })),
      });
    }
  }
  out.sort((a, b) => b.score - a.score || Math.abs(b.pct - 0.5) - Math.abs(a.pct - 0.5));
  return out.slice(0, limit);
}

// ---------------------------------------------------------------- 悬浮卡
let popHideTimer = null;

function cancelHide() {
  if (popHideTimer) { clearTimeout(popHideTimer); popHideTimer = null; }
}
function scheduleHide(ms) {
  cancelHide();
  popHideTimer = setTimeout(hidePop, ms == null ? 220 : ms);
}
function hidePop() {
  cancelHide();
  el.pop.classList.remove('on');
  S.hover = null;
}

// 单边结论：统一口径（<=0.15 低估 / >=0.85 拥挤 / 其余中性）
function sideVerdict(r) {
  if (!r || !isNum(r.iv_percentile)) return { label: '—', cls: 'dim', p: null };
  const p = r.iv_percentile;
  const cls = p >= 0.70 ? 'rich' : p <= 0.25 ? 'cheap' : 'dim';
  const label = p >= 0.70 ? '拥挤' : p <= 0.25 ? '低估' : '中性';
  return { label, cls, p };
}

function showPop(cell, exp, strike) {
  const row = S.rows.get(exp + '|' + strike);
  if (!row) return;
  const rect = cell.getBoundingClientRect();
  const spot = (currentData() || {}).spot;
  const dist = isNum(spot) && spot ? ((strike - spot) / spot) * 100 : null;
  const chips = ['call', 'put'].map((side) => {
    const r = row[side];
    const v = sideVerdict(r);
    const pct = v.p == null ? '' : ' ' + Math.round(v.p * 100) + '%';
    return `<span class="pv ${v.cls}">${side === 'call' ? 'CALL' : 'PUT'} · IV ${v.label}${pct}</span>`;
  }).join('');

  const sideBlock = (side) => {
    const r = row[side];
    const tag = side === 'call' ? 'c' : 'p';
    if (!r) return `<div class="pcol"><div class="ps ${tag}">${side === 'call' ? 'CALL' : 'PUT'}</div><div class="kv"><span>无数据</span><b>—</b></div></div>`;
    const v = sideVerdict(r);
    const pctTxt = r.pct_method === 'hist' ? '历史' : '链内';
    const flags = (r.flags || [])
      .filter((f) => f.code !== 'iv_rich' && f.code !== 'iv_cheap') // IV 结论已在顶部/列头展示，不重复
      .map((f) => `<span class="tag ${f.level === 'warn' ? 'rich' : f.level === 'good' ? 'cheap' : f.level === 'accent' ? 'wall' : f.level === 'hot' ? 'hot' : 'dim'}">${esc(f.label)}</span>`).join('');
    const barW = v.p == null ? 0 : clamp(v.p * 100, 2, 100);
    const barColor = v.cls === 'rich' ? 'var(--red)' : v.cls === 'cheap' ? 'var(--green)' : 'var(--yellow)';
    const vPct = isNum(r.iv_percentile) ? Math.round(r.iv_percentile * 100) + '%' : '—';
    const gPct = isNum(r.gamma_rank) ? Math.round(r.gamma_rank * 100) + '%' : '—';
    const vTagColor = r.zone_vega === '拥挤区' ? 'var(--red)' : r.zone_vega === '低估区' ? 'var(--green)' : 'var(--t3)';
    const gTagColor = isNum(r.gamma_rank) && r.gamma_rank >= 0.9 ? 'var(--yellow)' : 'var(--t3)';
    return `<div class="pcol">
      <div class="ps ${tag}">${side === 'call' ? 'CALL' : 'PUT'}<em class="${v.cls}">${v.label}</em></div>
      <div class="kv"><span>IV</span><b>${fmtIv(r.iv_mid)}<i>${pctTxt} ${fmtPct(v.p, 0)}</i></b></div>
      <div class="pbar"><i style="width:${barW}%;background:${barColor}"></i></div>
      <div class="kv"><span>Mark</span><b>${fmtQ(r.mark)}</b></div>
      <div class="kv"><span>价差</span><b>${isNum(r.spread_pct) ? r.spread_pct.toFixed(1) + '%' : '—'}</b></div>
      <div class="kv"><span>Δ</span><b>${isNum(r.delta) ? r.delta.toFixed(3) : '—'}</b></div>
      <div class="greek">
        Γ$ <b>${fmtQ(r.gamma_usd)}</b> · <span style="color:${gTagColor}">Γ${gPct} ${esc(r.zone_gamma || '')}</span><br>
        V$ <b>${fmtQ(r.vega_usd)}</b> · <span style="color:${vTagColor}">V${vPct} ${esc(r.zone_vega || '')}</span><br>
        Θ$ <b class="${isNum(r.theta_usd) && r.theta_usd < 0 ? 'red' : ''}">${fmtQ(r.theta_usd)}</b>
      </div>
      <div class="ptags">${flags}</div>
    </div>`;
  };
  el.pop.innerHTML = `
    <div class="ph"><b>${fmtNum(strike, 0)}</b><span>${dist == null ? '' : (dist >= 0 ? '+' : '') + dist.toFixed(2) + '% vs 现货'}</span><span class="x" title="关闭">×</span></div>
    <div class="pverdict">${chips}</div>
    <div class="pgrid">${sideBlock('call')}${sideBlock('put')}</div>
    <button class="ask">问 agent 这一档 →</button>
  `;
  el.pop.classList.add('on');
  const pw = 366;
  const ph = el.pop.offsetHeight || 300;
  let x = rect.left - pw - 10;
  if (x < 8) x = Math.min(window.innerWidth - pw - 8, rect.right + 10);
  let y = clamp(rect.top + rect.height / 2 - ph / 2, 8, window.innerHeight - ph - 8);
  el.pop.style.left = x + 'px';
  el.pop.style.top = y + 'px';

  el.pop.querySelector('.x').addEventListener('click', hidePop);
  el.pop.querySelector('.ask').addEventListener('click', () => {
    S.selected = { exp, strike, side: 'call' };
    hidePop();
    openChatWith('分析 ' + fmtNum(strike, 0) + ' 这一档：C 和 P 现在哪边相对贵？结合 IV 分位和 Γ 说明。');
  });
}

  const DEBUG = false; // 需要排查页面结构时改成 true
  const dbg = (...a) => { if (DEBUG) console.debug('[bn-agent]', ...a); };

// 几何兜底：现货胶囊等浮层可能盖住行权价格子，按 y 命中最近的单元格（实时 DOM，避免缓存失效）
function strikeAtPoint(sec, x, y) {
  for (const { cell, strike } of strikeCells(sec)) {
    const r = cell.getBoundingClientRect();
    if (y >= r.top && y < r.bottom && x >= r.left - 14 && x <= r.right + 14) {
      return { cell, strike };
    }
  }
  return null;
}

// 指针是否落在某个可标注的行权价上（直接命中或几何兜底）
function hitAt(target, x, y) {
  let hit = findStrikeCellFromEvent(target);
  if (hit) return hit;
  const t = target && target.nodeType === 1 ? target : target && target.parentElement;
  const sec = t && t.closest ? t.closest('.market-tables') : null;
  if (!sec) return null;
  const d = sectionDate(sec);
  if (!d) return null;
  return strikeAtPoint(sec, x, y);
}

document.addEventListener('mouseover', (e) => {
  if (e.target === host || (e.target && e.target.closest && e.target.closest('#bn-agent-host'))) {
    cancelHide();
    return;
  }
  const hit = hitAt(e.target, e.clientX, e.clientY);
  if (!hit) return;
  const sec = hit.cell.closest('.market-tables');
  const d = sec ? sectionDate(sec) : null;
  if (!d) return;
  const exp = dateToExpiryOf(d);
  if (!S.rows.get(exp + '|' + hit.strike)) {
    ensureData(exp); // 数据没到就拉，但不自动弹卡：等鼠标再次移到该行才显示
    return;
  }
  cancelHide();
  S.hover = { exp, strike: hit.strike };
  showPop(hit.cell, exp, hit.strike);
}, true);

// 指针移动时校验：只要不在行权价行上、也不在卡片上，就收起（移开即隐藏）
let mmRaf = 0;
document.addEventListener('mousemove', (e) => {
  if (!el.pop.classList.contains('on') || mmRaf) return;
  const x = e.clientX;
  const y = e.clientY;
  const t = e.target;
  mmRaf = requestAnimationFrame(() => {
    mmRaf = 0;
    if (t === host || (t && t.closest && t.closest('#bn-agent-host'))) {
      cancelHide();
      return;
    }
    if (hitAt(t, x, y)) cancelHide();
    else scheduleHide(200);
  });
}, true);

el.pop.addEventListener('mouseenter', cancelHide);
el.pop.addEventListener('mouseleave', () => scheduleHide(200));
document.addEventListener('scroll', () => { if (el.pop.classList.contains('on')) hidePop(); }, true);
document.addEventListener('click', () => { if (el.pop.classList.contains('on')) hidePop(); }, true);
document.addEventListener('mouseleave', () => { if (el.pop.classList.contains('on')) hidePop(); });

function dateToExpiryOf(d) {
  return dateToExp(d);
}

// ---------------------------------------------------------------- 对话（按期权标的分线程，持久化于 chrome.storage.local）
const CHAT_MAX = 60;

function ensureThread(key) {
  if (!S.chatThreads[key]) {
    S.chatThreads[key] = { underlying: key, expiry: '', msgs: [], updated: Date.now() };
  }
  return S.chatThreads[key];
}

function saveChat() {
  try {
    if (!S.chatThread) return;
    const th = ensureThread(S.chatThread);
    th.underlying = S.chatThread;
    if (S.chatThread === S.underlying && S.expiry) th.expiry = S.expiry;
    th.msgs = S.chat.slice(-CHAT_MAX).map((m) => ({
      role: m.role, content: m.content,
      verdict: m.verdict || '', points: m.points || [], risk: m.risk || '',
      actions: m.actions || [],
    }));
    th.updated = Date.now();
    chrome.storage.local.set({ chatThreads: S.chatThreads, chatActive: S.chatThread });
  } catch (e) { /* 存储不可用不影响对话 */ }
}

function loadChat() {
  try {
    chrome.storage.local.get({ chatThreads: null, chatHistory: null }, (v) => {
      const threads = (v && v.chatThreads && typeof v.chatThreads === 'object') ? v.chatThreads : {};
      // 旧版单线程迁移：并入当前标的线程
      if (!Object.keys(threads).length && v && Array.isArray(v.chatHistory) && v.chatHistory.length) {
        const key = S.underlying || 'ETHUSDT';
        threads[key] = { underlying: key, expiry: S.expiry || '', msgs: v.chatHistory, updated: Date.now() };
      }
      S.chatThreads = threads;
      const key = S.underlying || Object.keys(threads)[0] || 'ETHUSDT';
      ensureThread(key);
      S.chatThread = key;
      S.chat = ensureThread(key).msgs;
      renderChat();
    });
  } catch (e) { /* 同上 */ }
}

function switchThread(key) {
  if (!S.chatThreads[key] || key === S.chatThread) return;
  saveChat();
  S.chatThread = key;
  S.chat = S.chatThreads[key].msgs;
  renderChat();
}

function renderChat() {
  el.msgs.innerHTML = '';
  if (el.chatHist) {
    const keys = Object.keys(S.chatThreads || {}).sort();
    el.chatHist.innerHTML = keys.map((k) => {
      const n = (S.chatThreads[k].msgs || []).length;
      return `<button data-thread="${esc(k)}" class="${k === S.chatThread ? 'on' : ''}">${esc(k)}<i>${n}</i></button>`;
    }).join('');
    el.chatHist.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => switchThread(b.dataset.thread));
    });
  }
  if (!S.chat.length) {
    const intro = document.createElement('div');
    intro.className = 'msg agent';
    intro.innerHTML = '<div class="who">AGENT</div><div class="bubble">我可以基于本机 bn-面板 的链数据回答问题：IV 相对贵贱、Γ 墙、期限结构、成交异动。' +
      '当前页面切到哪个到期，我就用哪个到期的数据。只做分析，不下单。</div>';
    el.msgs.appendChild(intro);
  }
  for (const m of S.chat) {
    const div = document.createElement('div');
    div.className = 'msg ' + (m.role === 'user' ? 'user' : 'agent');
    if (m.role === 'user') {
      div.innerHTML = '<div class="bubble">' + esc(m.content) + '</div>';
    } else {
      const hasRich = !!(m.verdict || (m.points && m.points.length));
      const hlNums = (txt) => {
        const parts = String(txt == null ? '' : txt).split(/([+\-]?\d[\d,]*(?:\.\d+)?%?)/g);
        return parts.map((p) => (/^[+\-]?\d[\d,]*(?:\.\d+)?%?$/.test(p) ? '<b>' + esc(p) + '</b>' : esc(p))).join('');
      };
      const richHtml = hasRich
        ? (m.verdict ? '<div class="vdWrap"><span class="vdTag">结论</span><div class="vd">' + hlNums(m.verdict) + '</div></div>' : '') +
          (m.points && m.points.length
            ? '<ul class="pts">' + m.points.map((p, i) => '<li><span class="ptNo">' + (i + 1) + '</span>' + hlNums(p) + '</li>').join('') + '</ul>'
            : '') +
          (m.risk ? '<div class="risk"><b>风险</b>' + hlNums(m.risk) + '</div>' : '')
        : formatReply(m.content);
      div.innerHTML = '<div class="who">AGENT</div><div class="bubble">' + richHtml + '</div>' +
        (m.actions && m.actions.length ? '<div class="act"><button>定位 ' + m.actions.length + ' 个行权价</button></div>' : '');
      const btn = div.querySelector('.act button');
      if (btn) btn.addEventListener('click', () => {
        for (const a of m.actions) {
          for (const sym of a.symbols || []) {
            const parts = String(sym).split('-');
            if (parts.length >= 4) {
              const exp = parts[1];
              const strike = Number(parts[2]);
              flashStrike(exp, strike);
            }
          }
        }
      });
    }
    el.msgs.appendChild(div);
  }
  el.msgs.scrollTop = el.msgs.scrollHeight;
}

function formatReply(text) {
  const safe = esc(text || '');
  return safe
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code style="background:var(--bg3);padding:0 3px;border-radius:3px;font-size:11px">$1</code>');
}

function openChatWith(text) {
  S.tab = 'chat';
  applyUi();
  el.input.value = text;
  el.input.focus();
  el.input.dispatchEvent(new Event('input'));
}

async function sendChat() {
  const text = (el.input.value || '').trim();
  if (!text || S.sending) return;
  const d = currentData();
  if (!d) {
    S.chat.push({ role: 'assistant', content: '还没连上 bn-面板，稍后再试。' });
    renderChat();
    return;
  }
  const history = S.chat.slice(-6).map((m) => ({ role: m.role, content: m.content }));
  S.chat.push({ role: 'user', content: text });
  saveChat(); // 先落盘问题；回复到达后再补落
  el.input.value = '';
  el.input.style.height = 'auto';
  S.sending = true;
  el.send.disabled = true;
  renderChat();
  const typing = document.createElement('div');
  typing.className = 'msg agent';
  typing.innerHTML = '<div class="who">AGENT</div><div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div>';
  el.msgs.appendChild(typing);
  el.msgs.scrollTop = el.msgs.scrollHeight;

  const symbol = S.selected && S.selected.exp === S.expiry
    ? pickSymbol(S.selected) : null;
  const th = S.chatThreads[S.chatThread] || { underlying: S.underlying, expiry: S.expiry };
  const tUnd = th.underlying || S.underlying;
  const sameUnd = tUnd === S.underlying;
  const resp = await send({
    type: 'ext:chat',
    payload: {
      underlying: tUnd,
      expiry: sameUnd ? S.expiry : (th.expiry || null),
      symbol: sameUnd ? symbol : null,
      question: text,
      history,
    },
  });
  S.sending = false;
  el.send.disabled = false;
  typing.remove();
  if (resp && (resp.reply || resp.verdict)) {
    const plain = resp.reply || [resp.verdict || '']
      .concat(resp.points || [])
      .concat(resp.risk ? ['风险：' + resp.risk] : [])
      .filter(Boolean).join('\n');
    S.chat.push({
      role: 'assistant', content: plain,
      verdict: resp.verdict || '', points: resp.points || [], risk: resp.risk || '',
      actions: resp.actions || [],
    });
  } else {
    const err = (resp && resp.error) || { message: '未知错误' };
    S.chat.push({ role: 'assistant', content: '调用失败：' + (err.message || '未知错误') + '。' });
  }
  saveChat();
  renderChat();
}

function pickSymbol(sel) {
  const row = S.rows.get(sel.exp + '|' + sel.strike);
  if (!row) return null;
  const r = row[sel.side || 'call'] || row.call || row.put;
  return r ? r.symbol : null;
}

el.send.addEventListener('click', sendChat);
el.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendChat();
  }
});
el.input.addEventListener('input', () => {
  el.input.style.height = 'auto';
  el.input.style.height = Math.min(el.input.scrollHeight, 96) + 'px';
});
root.querySelectorAll('.chips button[data-q]').forEach((b) => {
  b.addEventListener('click', () => {
    el.input.value = b.dataset.q;
    el.input.focus();
  });
});
$('#chatClear').addEventListener('click', () => {
  S.chat = [];
  saveChat();
  renderChat();
});

// ---------------------------------------------------------------- 报告
function populateReportSelect() {
  const d = currentData();
  if (!d) return;
  const atm = (d.atm || {}).strike;
  const rows = (d.chain || []).filter((r) => isNum(r.strike));
  let list = rows;
  if (isNum(atm)) {
    rows.sort((a, b) => Math.abs(a.strike - atm) - Math.abs(b.strike - atm));
    list = rows.slice(0, 8).sort((a, b) => a.strike - b.strike);
  }
  const opts = [];
  for (const row of list) {
    for (const side of ['call', 'put']) {
      const r = row[side];
      if (r) opts.push({ sym: r.symbol, label: fmtNum(row.strike, 0) + ' ' + (side === 'call' ? 'C' : 'P') + ' · IV ' + fmtIv(r.iv_mid) });
    }
  }
  const prev = el.repSym.value;
  el.repSym.innerHTML = opts.map((o) => `<option value="${esc(o.sym)}">${esc(o.label)}</option>`).join('');
  if (prev && opts.some((o) => o.sym === prev)) el.repSym.value = prev;
  else if (S.selected) {
    const want = pickSymbol(S.selected);
    if (want && opts.some((o) => o.sym === want)) el.repSym.value = want;
  }
}

el.repBtn.addEventListener('click', async () => {
  const symbol = el.repSym.value;
  if (!symbol || S.reportBusy) return;
  S.reportBusy = true;
  el.repBtn.disabled = true;
  el.repBtn.textContent = '生成中…';
  el.repBody.innerHTML = '<div class="empty"><span class="typing"><i></i><i></i><i></i></span> 正在读取链数据并生成分析，约 5–20 秒…</div>';
  const resp = await send({ type: 'ext:report', symbol });
  S.reportBusy = false;
  el.repBtn.disabled = false;
  el.repBtn.textContent = '生成报告';
  if (!resp || resp.error) {
    const err = (resp && resp.error) || { message: '未知错误' };
    el.repBody.innerHTML = '<div class="empty">生成失败：' + esc(err.message || '未知错误') + (err.code === 'no_key' ? '（到面板「配置」页填 DeepSeek key）' : '') + '</div>';
    return;
  }
  const secs = (resp.sections || []).map((s, i) => `
    <div class="rs"><h4><i>${String(i + 1).padStart(2, '0')}</i>${esc(s.title)}</h4><div class="verdict">${esc(s.verdict || '')}</div>
      ${(s.facts || []).length ? '<ul>' + s.facts.map((f) => '<li>' + esc(f) + '</li>').join('') + '</ul>' : ''}
    </div>`).join('');
  el.repBody.innerHTML = '<div class="headline">' + esc(resp.headline || '') + '</div>' + secs +
    '<div class="meta">' + esc(resp.model || '') + ' · ' + esc(resp.generated_at || '') + ' · 分析仅供参考</div>';
});

// ---------------------------------------------------------------- 持仓（只读账户）
let posInflight = false;

function renderPositions() {
  if (!el.posBody) return;
  const p = S.pos;
  const pe = S.posErr;
  if (!p && !pe) {
    el.posBody.innerHTML = '<div class="skel"></div><div class="skel"></div>';
    return;
  }
  if (pe) {
    const msg = pe.code === 'offline'
      ? '连不上 bn-面板（127.0.0.1:8501）。'
      : (pe.message || '未配置 Binance 只读 API');
    el.posBody.innerHTML = '<div class="empty">' + esc(msg) +
      '<br><br>到面板「配置」页填 Binance 只读 key / secret 后，这里会显示持仓、组合 Greeks 与每笔盈亏。</div>';
    return;
  }
  const tab = ['hold', 'pnl', 'trades'].includes(S.posTab) ? S.posTab : 'hold';
  const tradesN = (p.trades || []).length;
  el.posBody.innerHTML = `
    <div class="subTabs">
      <button data-ptab="hold" class="${tab === 'hold' ? 'on' : ''}">持仓</button>
      <button data-ptab="pnl" class="${tab === 'pnl' ? 'on' : ''}">盈亏</button>
      <button data-ptab="trades" class="${tab === 'trades' ? 'on' : ''}">逐笔${tradesN ? ` <i>${tradesN}</i>` : ''}</button>
    </div>
    ${tab === 'pnl' ? renderDaily(p) : tab === 'trades' ? renderTradesTab(p) : renderHold(p)}
    <div class="empty">数据 ${esc(String(p.updated || '').slice(11, 19))} · 只读接口 · 10 秒缓存</div>
  `;
  el.posBody.querySelectorAll('.subTabs button').forEach((b) => {
    b.addEventListener('click', () => {
      S.posTab = b.dataset.ptab;
      saveUi();
      renderPositions();
    });
  });
  el.posBody.querySelectorAll('.posItem').forEach((n) => {
    n.addEventListener('click', () => {
      openChatWith('分析我的持仓 ' + n.dataset.sym + '：结合当前链的 IV 分位与组合 Greeks，给继续持有还是减仓的取舍。');
    });
  });
  el.posBody.querySelectorAll('.tagSel').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const key = sel.dataset.key;
      const setup = sel.value;
      sel.disabled = true;
      const resp = await send({ type: 'ext:tag', key, setup });
      sel.disabled = false;
      if (resp && resp.ok) {
        sel.blur();
        loadPositions(true);
      }
    });
  });
  // 点某笔交易 → 直接跳到定价器（同一合约）
  el.posBody.querySelectorAll('.trRow').forEach((n) => {
    n.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('.tagSel')) return;
      const sym = n.dataset.sym;
      if (!sym) return;
      S.tab = 'price';
      applyUi();
      populatePriceSelect();
      if (!Array.from(el.priceSym.options).some((o) => o.value === sym)) {
        const o = document.createElement('option');
        o.value = sym;
        o.textContent = sym;
        el.priceSym.appendChild(o);
      }
      el.priceSym.value = sym;
      S.price = null;
      loadPrice();
    });
  });
  // 每日盈亏日历：翻月 / 点日期筛选 / 清除
  el.posBody.querySelectorAll('.calPrev').forEach((b) => b.addEventListener('click', () => shiftCal(-1)));
  el.posBody.querySelectorAll('.calNext').forEach((b) => b.addEventListener('click', () => shiftCal(1)));
  el.posBody.querySelectorAll('.calNow').forEach((b) => b.addEventListener('click', () => {
    S.calMonth = ((p.summary && p.summary.today) || new Date().toISOString().slice(0, 10)).slice(0, 7);
    renderPositions();
  }));
  el.posBody.querySelectorAll('.calCell[data-day]').forEach((c) => {
    c.addEventListener('click', () => {
      const day = c.dataset.day;
      S.calDay = S.calDay === day ? null : day;
      S.posTab = 'trades';
      renderPositions();
    });
  });
  el.posBody.querySelectorAll('.calClear').forEach((b) => {
    b.addEventListener('click', () => {
      S.calDay = null;
      renderPositions();
    });
  });
}

function renderHold(p) {
  const acc = p.account || {};
  const combos = Object.entries(p.combo || {});
  const positions = p.positions || [];
  const upnl = acc.unrealized;
  const cls = (v) => (isNum(v) ? (v > 0 ? 'up' : v < 0 ? 'dn' : '') : '');
  const fee = p.summary && isNum(p.summary.fee) ? p.summary.fee : null;
  return `
    <div class="capGrid">
      <div><span>原始权益${q('转入期权账户的本金净额（划入 − 划出）。')}</span><b>${fmtNum(p.principal, 2)}</b></div>
      <div><span>总盈利${q('账户权益 − 原始权益，包含未实现盈亏。')}</span><b class="${cls(p.total_pnl)}">${fmtSigned(p.total_pnl)}</b></div>
      <div><span>总手续费${q('历史累计手续费（负值）。')}</span><b class="${fee != null && fee < 0 ? 'dn' : ''}">${fee != null ? fmtNum(fee, 2) : '—'}</b></div>
      <div><span>未实现盈亏${q('当前持仓按标记价计算的浮动盈亏，尚未落袋。')}</span><b class="${cls(upnl)}">${fmtSigned(upnl)}</b></div>
    </div>
    <div class="posRow" style="margin:0 0 10px">权益 <b>${fmtNum(acc.equity, 2)}</b> · 可用 <b>${fmtNum(acc.available, 2)}</b> · 保证金 <b>${fmtNum(acc.margin_balance, 2)}</b></div>
    ${combos.length ? '<div class="posCombo">' + combos.map(([n, g]) =>
      `<span class="c">${esc(n)}<b>Δ ${fmtQ(g.delta)}</b><b>Γ ${fmtQ(g.gamma)}</b><b>Θ ${fmtQ(g.theta)}</b><b>V ${fmtQ(g.vega)}</b></span>`).join('') + '</div>' : ''}
    <div class="sec"><b>持仓 ${positions.length}</b><span>点击问 agent</span></div>
    ${positions.length ? positions.map((it) => {
      const pnl = it.upnl;
      const cls = isNum(pnl) ? (pnl >= 0 ? 'up' : 'dn') : '';
      return `<div class="posItem" data-sym="${esc(it.symbol)}">
        <div class="posTop">
          <span class="side ${it.side === 'LONG' ? 'c' : 'p'}">${it.side === 'LONG' ? '多' : '空'}</span>
          <span class="posSym">${esc(it.symbol)}</span>
          <span class="posQty">${fmtQ(it.qty)} 张</span>
        </div>
        <div class="posRow">
          <span>成本 <b>${fmtQ(it.entry)}</b></span>
          <span>现价 <b>${fmtQ(it.mark)}</b></span>
          <span>uPnL <b class="${cls}">${isNum(pnl) ? (pnl >= 0 ? '+' : '') + fmtQ(pnl) : '—'}${isNum(it.pnl_pct) ? '（' + (it.pnl_pct * 100).toFixed(1) + '%）' : ''}</b></span>
          <span>IV <b>${fmtIv(it.iv_mark)}</b></span>
        </div>
        ${(it.verdict || []).length ? '<div class="ptags">' + (it.verdict || []).map((v) => `<span class="tag dim">${esc(v)}</span>`).join('') + '</div>' : ''}
      </div>`;
    }).join('') : '<div class="empty">暂无持仓。</div>'}
  `;
}

function renderTradesTab(p) {
  const filter = S.calDay;
  const all = p.trades || [];
  const n = filter ? all.filter((t) => dayKeyOf(t.exit_ts) === filter).length : all.length;
  return `${filter ? `<div class="filterBar">已筛选 <b>${esc(filter.slice(5))}</b> · ${n} 笔（仅平仓成交）
    <button class="calClear" data-clear="1">显示全部</button></div>` : ''}
    ${renderReview(p)}`;
}

const SETUP_NAMES = { iv: 'IV 定价', swing: '波段', range: '区间', scalp: '回弹' };

function renderDaily(p) {
  const s = p.summary || {};
  if (!s.today) return '';
  const daily = p.daily || {};
  // 默认显示「最近有成交的月份」：月初当月还没成交时，自动回到上月，而不是一片空
  const activeKeys = Object.keys(daily).filter((k) => (daily[k].n || 0) > 0).sort();
  const lastActive = activeKeys[activeKeys.length - 1];
  const month = (S.calMonth && /^\d{4}-\d{2}$/.test(S.calMonth))
    ? S.calMonth : (lastActive ? lastActive.slice(0, 7) : s.today.slice(0, 7));
  const [my, mm] = month.split('-').map(Number);
  const firstIdx = (new Date(my, mm - 1, 1).getDay() + 6) % 7; // 周一=0
  const dim = new Date(my, mm, 0).getDate();
  const vals = [];
  let monthNet = 0;
  let monthDays = 0;
  let maxAbs = 1;
  for (let d = 1; d <= dim; d += 1) {
    const key = month + '-' + String(d).padStart(2, '0');
    const rec = daily[key];
    const net = rec ? rec.net : null;
    if (isNum(net)) {
      monthNet += net;
      monthDays += 1;
      maxAbs = Math.max(maxAbs, Math.abs(net));
    }
    vals.push({ d, key, net });
  }
  let grid = '';
  for (let i = 0; i < firstIdx; i += 1) grid += '<div class="calCell"></div>';
  for (const v of vals) {
    const heat = v.net == null ? 0 : clamp(Math.abs(v.net) / maxAbs, 0.06, 1) * 0.3;
    const bg = v.net == null ? 'transparent' : v.net > 0
      ? 'rgba(14,203,129,' + heat.toFixed(2) + ')'
      : 'rgba(246,70,93,' + heat.toFixed(2) + ')';
    const short = v.net == null ? '' : (Math.abs(v.net) >= 1000
      ? (v.net / 1000).toFixed(1) + 'k' : Math.round(v.net).toString());
    grid += `<div class="calCell${v.key === s.today ? ' today' : ''}${S.calDay === v.key ? ' sel' : ''}" data-day="${v.key}" style="background:${bg}" title="${v.key} ${v.net == null ? '无成交' : (v.net >= 0 ? '+' : '') + fmtMoney(v.net)}">
      <span>${v.d}</span><b class="${v.net > 0 ? 'up' : v.net < 0 ? 'dn' : ''}">${short}</b></div>`;
  }
  const sign = (v) => fmtSigned(v);
  const cls = (v) => (isNum(v) ? (v > 0 ? 'up' : v < 0 ? 'dn' : '') : '');
  const avg7 = s.avg7 && isNum(s.avg7.avg) ? s.avg7.avg : 0;
  const goalPct = clamp(Math.round((avg7 / 200) * 100), 0, 100);
  return `
    <div class="sec"><b>每日盈亏${q('按 UTC+8 归日；净额 = 当日已实现盈亏 + 当日全部手续费（含开仓手续费）。')}</b><span>目标 $200/天</span></div>
    <div class="pnlCards">
      <div><span>今日</span><b class="${cls(s.today_net)}">${sign(s.today_net)}</b></div>
      <div><span>近7日日均</span><b class="${cls(s.avg7 && s.avg7.avg)}">${sign(s.avg7 && s.avg7.avg)}</b></div>
      <div><span>近30日日均</span><b class="${cls(s.avg30 && s.avg30.avg)}">${sign(s.avg30 && s.avg30.avg)}</b></div>
    </div>
    <div class="pnlProg"><i style="width:${goalPct}%"></i></div>
    <div class="calHead"><b>${esc(month)}</b>
      <span>${monthDays} 天 · 合计 <b class="${monthNet > 0 ? 'up' : monthNet < 0 ? 'dn' : ''}">${sign(monthNet)}</b>${monthDays ? q('每格为当日净盈亏，颜色深浅代表金额大小；点某天会跳到「逐笔」并只显示该日的平仓记录。') : ' · 本月暂无成交'}</span>
      <button class="calNow" title="回到本月">今月</button>
      <button class="calPrev" title="上个月">‹</button><button class="calNext" title="下个月">›</button></div>
    <div class="calWeek"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
    <div class="calGrid">${grid}</div>
    <div class="pnlMeta">达成 ${goalPct}% · 近7日交易 ${(s.avg7 && s.avg7.trade_days) || 0} 天 · 累计 ${sign(s.net)} · 费 ${fmtMoney(s.fee)}</div>
  `;
}

function shiftCal(delta) {
  const p = S.pos || {};
  const today = (p.summary && p.summary.today) || new Date().toISOString().slice(0, 10);
  const base = S.calMonth || today.slice(0, 7);
  const [y, m] = base.split('-').map(Number);
  const dt = new Date(y, m - 1 + delta, 1);
  S.calMonth = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
  renderPositions();
}

function dayKeyOf(ms) {
  if (!isNum(ms)) return '';
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function groupStats(list) {
  const g = {};
  for (const t of list) {
    const k = t.setup;
    const c = g[k] || (g[k] = { setup: k, name: SETUP_NAMES[k] || k, n: 0, wins: 0, net: 0 });
    c.n += 1;
    c.net += t.net;
    if (t.net > 0) c.wins += 1;
  }
  return Object.values(g).map((x) => ({
    ...x,
    win_rate: x.n ? x.wins / x.n : null,
    net: Math.round(x.net * 100) / 100,
  })).sort((a, b) => b.net - a.net);
}

function renderReview(p) {
  const filter = S.calDay;
  let rts = p.trades || [];
  if (filter) rts = rts.filter((t) => dayKeyOf(t.exit_ts) === filter);
  if (!rts.length) {
    return `<div class="sec"><b>逐笔复盘${q('每笔平仓成交一条；净盈亏已扣平仓手续费，并分摊了入场手续费。')}</b><span>按平仓成交归因</span></div>` +
      '<div class="empty">' + (filter ? '该日无平仓成交（可能只有开仓或手续费）。' : '还没有可归因的平仓成交。') + '</div>';
  }
  const statsSrc = filter ? groupStats(rts) : (p.by_setup || []);
  const stats = statsSrc.map((g) => `
    <div class="st"><b>${esc(g.name)} · ${g.n} 笔</b>
      <span class="stNet ${g.net > 0 ? 'up' : g.net < 0 ? 'dn' : ''}">${fmtSigned(g.net)}</span>
      胜率 ${g.win_rate == null ? '—' : Math.round(g.win_rate * 100) + '%'}
    </div>`).join('');
  const rows = rts.map((t) => {
    const exp = t.expiry && t.expiry.length === 6
      ? t.expiry.slice(2, 4) + '-' + t.expiry.slice(4, 6) : '';
    const sym = `${exp} ${fmtNum(t.strike, 0)}${t.cp || ''}`;
    const dir = t.side === 'SELL' ? '多' : '空';
    const pnlCls = t.net > 0 ? 'up' : t.net < 0 ? 'dn' : '';
    const hold = t.hold_h >= 48 ? (t.hold_h / 24).toFixed(1) + '天' : t.hold_h.toFixed(1) + 'h';
    const opts = [['', '自动'], ['iv', 'IV 定价'], ['swing', '波段'], ['range', '区间'], ['scalp', '回弹']]
      .map(([v, label]) => `<option value="${v}" ${t.setup_manual === v ? 'selected' : ''}>${label}</option>`).join('');
    return `<div class="trRow" data-sym="${esc(t.symbol)}">
      <div class="trTop">
        <span class="side ${t.side === 'SELL' ? 'c' : 'p'}">${dir}</span>
        <span class="trSym">${esc(sym)}</span>
        <span class="trTime">${fmtTs(t.entry_ts)}→${fmtTs(t.exit_ts)} · ${hold}</span>
        <span class="trPnl ${pnlCls}" title="已实现 ${t.realized} · 手续费 ${t.fee}">${fmtSigned(t.net)}</span>
      </div>
      <div class="trBot">
        <span class="trPx">${fmtQ(t.entry_px)} → ${fmtQ(t.exit_px)}</span>
        <span class="trAuto" title="${esc(t.setup_reason || '')}">自动：${esc(SETUP_NAMES[t.setup_auto] || '—')}</span>
        <select class="tagSel" data-key="${esc(t.key)}">${opts}</select>
      </div>
    </div>`;
  }).join('');
  return `<div class="sec"><b>逐笔复盘${q('每笔平仓成交一条；净盈亏已扣平仓手续费，并分摊了入场手续费。')}</b><span>自动建议 · 可改</span></div>
    <div class="setupStats">${stats}</div>
    <div class="trades">${rows}</div>`;
}

function fmtTs(ms) {
  if (!isNum(ms)) return '—';
  const d = new Date(ms);
  return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function loadPositions(force) {
  if (S.pos && !force && Date.now() - S.posTs < 10000) {
    renderPositions();
    return;
  }
  if (posInflight) return;
  posInflight = true;
  renderPositions();
  send({ type: 'ext:positions' }).then((resp) => {
    posInflight = false;
    if (resp && resp.error) {
      S.pos = null;
      S.posErr = resp.error;
      S.posTs = 0;          // 失败不缓存，下次进入/定时刷新时重试
    } else {
      S.pos = resp;
      S.review = resp;
      S.posErr = null;
      S.posTs = Date.now();
      if (S.tab === 'price' && !el.priceSym.options.length) {
        populatePriceSelect();
        loadPrice();
      }
    }
    renderPositions();
  });
}

// ---------------------------------------------------------------- 定价器（BS + 可调 IV）
function priceSymbols() {
  const set = new Set();
  for (const s of (S.review && S.review.symbols) || []) set.add(s);
  const d = currentData();
  if (d) {
    for (const row of d.chain || []) {
      if (row.call) set.add(row.call.symbol);
      if (row.put) set.add(row.put.symbol);
    }
  }
  return Array.from(set);
}

function populatePriceSelect() {
  const list = priceSymbols();
  if (!list.length) return;
  const prev = el.priceSym.value;
  el.priceSym.innerHTML = list.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  const prefer = 'ETH-261225-1400-P';
  if (prev && list.includes(prev)) el.priceSym.value = prev;
  else if (list.includes(prefer)) el.priceSym.value = prefer;
  else el.priceSym.value = list[0];
}

let priceBusy = false;
async function loadPrice() {
  const sym = el.priceSym.value;
  if (!sym || priceBusy) return;
  const target = Number(el.priceTarget.value) || null;
  if (S.price && S.price.symbol === sym && S.price.__target === target && !S.price.error) {
    renderPrice();
    return;
  }
  priceBusy = true;
  el.priceCards.innerHTML = '<div class="skel"></div><div class="skel"></div>';
  el.tgtOut.textContent = '';
  const resp = await send({ type: 'ext:price', symbol: sym, target });
  priceBusy = false;
  if (resp && !resp.error) {
    resp.__target = target;
    S.price = resp;
  } else {
    S.price = { error: (resp && resp.error) || { message: '加载失败' } };
  }
  renderPrice();
}

function renderPrice() {
  const p = S.price;
  if (!p) return;
  if (p.error) {
    el.priceCards.innerHTML = '<div class="empty">' + esc(p.error.message || '加载失败') + '</div>';
    el.tgtOut.textContent = '';
    el.ivLad.innerHTML = '';
    el.spotLad.innerHTML = '';
    el.fills.innerHTML = '';
    el.fillsMeta.textContent = '';
    el.priceMeta.textContent = '';
    return;
  }
  const isP = p.cp === 'P';
  const diff = (isNum(p.mark) && isNum(p.bs_market)) ? p.mark - p.bs_market : null;
  el.priceCards.innerHTML = `
    <div class="card"><div class="k">Mark / 公平价${q('Mark 为市场标记价；公平价是用当前 IV 和剩余期限算出的 BS 理论价。')}</div><div class="v">${fmtQ(p.mark)}</div>
      <div class="s">BS ${fmtQ(p.bs_market)}${diff == null ? '' : ' · 偏' + (diff >= 0 ? '高' : '低') + fmtNum(Math.abs(diff), 2)}</div></div>
    <div class="card"><div class="k">IV${q('当前隐含波动率；Bid / Ask 为市场买卖报价。')}</div><div class="v">${fmtIv(p.iv_market)}</div>
      <div class="s">Bid ${fmtQ(p.bid)} / Ask ${fmtQ(p.ask)}</div></div>
    <div class="card"><div class="k">Δ / Θ${q('Delta=方向敏感度；Theta=每天权利金损耗（$）；Vega=IV 每变 1 点的价格变化。')}</div><div class="v">${isNum(p.delta) ? p.delta.toFixed(3) : '—'}</div>
      <div class="s">Θ$ ${fmtQ(p.theta_usd)}/天 · V$ ${fmtQ(p.vega_usd)}</div></div>
    <div class="card"><div class="k">到期 / 现货${q('剩余到期天数，以及当前标的价格。')}</div><div class="v">${fmtNum(p.tte_days, 0)} 天</div>
      <div class="s">spot ${fmtNum(p.spot, 1)}</div></div>
  `;
  const t = p.target;
  if (t) {
    el.tgtOut.innerHTML = `目标 <b>${fmtQ(t.price)}</b> 需要 IV <span class="hl">${fmtPct(t.iv_need, 1)}</span>（现在 ${fmtPct(t.iv_now, 1)}）` +
      (t.spot_need ? `，或现货 <span class="hl">${fmtNum(t.spot_need, 1)}</span>（${t.spot_need_pct >= 0 ? '+' : ''}${t.spot_need_pct}%）` : '') +
      `<br>到期盈亏平衡 <b>${fmtNum(t.breakeven, 0)}</b> · 到期${isP ? '跌破' : '突破'}概率 ${fmtPct(t.prob, 1)}${q('按当前 IV 的风险中性概率：到期时标的价格越过盈亏平衡点（行权价∓权利金）的概率。')}`;
  } else {
    el.tgtOut.innerHTML = '输入你的心理价，反推需要的 IV / 现货条件。';
  }
  el.ivLad.innerHTML = (p.iv_ladder || []).map((x) => (
    `<tr class="${Math.abs(x.iv - p.iv_market) < 0.004 ? 'now' : ''}"><td>IV ${fmtPct(x.iv, 1)}</td><td>${fmtQ(x.price)}</td></tr>`
  )).join('');
  el.spotLad.innerHTML = (p.spot_ladder || []).map((x) => (
    `<tr class="${Math.abs(x.spot - p.spot) < 0.5 ? 'now' : ''}"><td>${fmtNum(x.spot, 1)}</td><td>${fmtQ(x.price)}</td></tr>`
  )).join('');
  el.fillsMeta.textContent = (p.fills || []).length + ' 笔';
  el.fills.innerHTML = (p.fills || []).map((f) => {
    const d = new Date(f.ts);
    const tstr = String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') +
      ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const col = f.side === 'BUY' ? 'var(--green)' : 'var(--red)';
    const rp = f.realized ? ` · ${f.realized >= 0 ? '+' : ''}${fmtNum(f.realized, 2)}` : '';
    return `<div class="fill"><span class="fside" style="color:${col}">${f.side === 'BUY' ? '买' : '卖'}</span>` +
      `<span class="ft">${tstr}</span><span class="fp">${fmtQ(f.price)}</span>` +
      `<span class="fq">${fmtQ(f.qty)} 张${rp}</span></div>`;
  }).join('') || '<div class="empty">暂无成交。</div>';
  el.priceMeta.textContent = `${p.symbol} · 数据 ${String(p.updated || '').slice(11, 19)} · r=${p.r}`;
}

el.priceGo.addEventListener('click', () => { S.price = null; loadPrice(); });
el.priceTarget.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { S.price = null; loadPrice(); }
});
el.priceSym.addEventListener('change', () => { S.price = null; loadPrice(); });

// ---------------------------------------------------------------- 扫描与上下文
let scanTimer = null;
let lastScanAt = 0;
const MIN_SCAN_GAP = 400; // 硬节流：Binance 每秒都在变，不设下限会把主线程吃满
function scheduleScan() {
  if (scanTimer) return;
  const wait = Math.max(180, MIN_SCAN_GAP - (Date.now() - lastScanAt));
  scanTimer = setTimeout(() => { scanTimer = null; lastScanAt = Date.now(); scan(); }, wait);
}

function expiryKind(exp) {
  if (!exp || exp.length !== 6) return '—';
  const y = 2000 + Number(exp.slice(0, 2));
  const m = Number(exp.slice(2, 4));
  const d = Number(exp.slice(4, 6));
  const expMs = Date.UTC(y, m - 1, d, 8, 0, 0); // Binance 期权 08:00 UTC 到期
  const days = (expMs - Date.now()) / 86400000;
  if (days <= 1.5) return '日到期';
  if (days <= 7.5) return '周到期';
  if (days <= 35) return '月到期';
  return '季到期';
}

function setExpiryContext(exp, dateStr) {
  if (S.expiry === exp) {
    if (!S.iv) loadIV(exp);   // 只补首次；失败由 15s 定时器重试
    return;
  }
  S.expiry = exp;
  el.exp.textContent = dateStr ? dateStr.slice(5) : expToDate(exp);
  el.expKind.textContent = expiryKind(exp);
  loadIV(exp);
  renderInsight();
  populateReportSelect();
}

  // ---------------------------------------------------------------- 三要素评估浮窗（可拖动）
  // 立体版：三根竖向柱（方向/时间/隐波）实时读数 + 三张结论卡 + 打法建议。
  // 数据与洞察页共用 threeFactorCalc，口径一致。
  let tfWin = null, tfStyleDone = false;
  function tfStyle() {
    if (tfStyleDone) return;
    tfStyleDone = true;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
#bn-tfwin{position:fixed;z-index:1400;width:332px;background:#12161c;border:1px solid #2f3742;border-radius:12px;
  box-shadow:0 16px 40px rgba(0,0,0,.6),0 0 0 1px rgba(255,255,255,.03) inset;color:#eaecef;
  font-size:12.5px;user-select:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;overflow:hidden}
#bn-tfwin.light{background:#fff;border-color:#dfe4ea;color:#111418;box-shadow:0 16px 40px rgba(16,24,40,.22),0 0 0 1px rgba(0,0,0,.02) inset}
#bn-tfwin .tfh{display:flex;align-items:center;gap:8px;padding:9px 12px;cursor:grab;
  background:linear-gradient(180deg,#1a2028,#151a21);border-bottom:1px solid #2b323c}
#bn-tfwin.light .tfh{background:linear-gradient(180deg,#f7f9fc,#eef2f7);border-bottom-color:#e2e7ee}
#bn-tfwin .tfh:active{cursor:grabbing}
#bn-tfwin .tfh b{font-size:13px}
#bn-tfwin .tfh .und{font-size:10.5px;color:#8b95a3;margin-left:auto;font-variant-numeric:tabular-nums}
#bn-tfwin .tfh .tfx{width:20px;height:20px;border-radius:5px;border:1px solid #39414d;background:transparent;color:#9aa4b2;
  font-size:13px;line-height:17px;text-align:center;padding:0;margin-left:6px}
#bn-tfwin .tfh .tfx:hover{color:#f6465d;border-color:#f6465d}
#bn-tfwin .tfb{padding:12px;max-height:calc(100vh - 120px);overflow-y:auto}
#bn-tfwin .tfb::-webkit-scrollbar{width:5px}
#bn-tfwin .tfb::-webkit-scrollbar-thumb{background:rgba(148,158,172,.35);border-radius:3px}
#bn-tfwin .tfgrid{display:flex;gap:8px;margin-bottom:11px}
#bn-tfwin .tfpil{flex:1;background:linear-gradient(160deg,#1b222b,#161b22);border:1px solid #2b323c;border-radius:9px;padding:9px 8px 8px;
  display:flex;flex-direction:column;align-items:center;gap:7px;position:relative;overflow:hidden}
#bn-tfwin.light .tfpil{background:linear-gradient(160deg,#f8fafd,#f1f5fa);border-color:#e4e9ef}
#bn-tfwin .tfpil .lab{font-size:10px;color:#8b95a3;letter-spacing:.08em}
#bn-tfwin .tfpil .col{width:26px;height:74px;border-radius:5px;background:rgba(255,255,255,.06);position:relative;overflow:hidden;display:flex;align-items:flex-end}
#bn-tfwin.light .tfpil .col{background:rgba(0,0,0,.07)}
#bn-tfwin .tfpil .col i{display:block;width:100%;border-radius:4px 4px 0 0;transition:height .5s ease}
#bn-tfwin .tfpil.d .col i{background:linear-gradient(0deg,#2f6fe4,#5b95ff)}
#bn-tfwin .tfpil.t .col i{background:linear-gradient(0deg,#c9302c,#f6465d)}
#bn-tfwin .tfpil.v .col i{background:linear-gradient(0deg,#b58700,#fcd535)}
#bn-tfwin .tfpil .val{font-size:15px;font-weight:700;font-variant-numeric:tabular-nums}
#bn-tfwin .tfpil .sub{font-size:9.5px;color:#8b95a3}
#bn-tfwin .tfpil .badge{position:absolute;top:5px;right:6px;font-size:9px;padding:1px 5px;border-radius:4px}
#bn-tfwin .tfpil .badge.ok{background:rgba(14,203,129,.16);color:#0ecb81}
#bn-tfwin .tfpil .badge.mid{background:rgba(240,185,11,.16);color:#f0b90b}
#bn-tfwin .tfpil .badge.bad{background:rgba(246,70,93,.16);color:#f6465d}
#bn-tfwin .tfRow{display:flex;justify-content:space-between;align-items:baseline;padding:4px 0;border-bottom:1px dashed rgba(255,255,255,.07)}
#bn-tfwin.light .tfRow{border-bottom-color:rgba(0,0,0,.07)}
#bn-tfwin .tfRow:last-child{border-bottom:none}
#bn-tfwin .tfRow span{color:#8b95a3;font-size:11px}
#bn-tfwin .tfRow b{font-variant-numeric:tabular-nums;font-size:12.5px}
#bn-tfwin .tfConc{margin-top:10px;padding:8px 10px;border-radius:8px;background:rgba(252,213,53,.09);border:1px solid rgba(252,213,53,.28);
  font-size:12px;line-height:1.5}
#bn-tfwin.light .tfConc{background:rgba(192,138,0,.08);border-color:rgba(176,130,0,.3)}
#bn-tfwin .tfConc .ck{font-size:10px;color:#8b95a3;display:block;margin-bottom:3px}
#bn-tfwin .tfConc b{color:#fcd535}
#bn-tfwin.light .tfConc b{color:#8a6400}
#bn-tfwin .tfNote{font-size:10px;color:#6f7987;margin-top:7px;text-align:center}
`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }

  function ensureTfWin() {
    if (tfWin && tfWin.isConnected) return tfWin;
    tfStyle();
    const w = document.createElement('div');
    w.id = 'bn-tfwin';
    w.innerHTML = `<div class="tfh"><b>三要素评估</b><span class="und"></span><button class="tfx" type="button" title="关闭">×</button></div>
      <div class="tfb"></div>`;
    document.body.appendChild(w);
    // 位置：默认右上（侧栏左侧），记忆拖动位置
    chrome.storage.local.get({ tfPos: null }, (v) => {
      const p = v && v.tfPos;
      const ww = 332, wh = 300;
      w.style.left = (p && isNum(p.x) ? clamp(p.x, 4, innerWidth - ww - 4) : Math.max(12, innerWidth - (S.collapsed ? 0 : S.width + 12) - ww - 16)) + 'px';
      w.style.top = (p && isNum(p.y) ? clamp(p.y, 4, innerHeight - wh - 4) : 96) + 'px';
    });
    // 拖动
    let drag = null;
    w.querySelector('.tfh').addEventListener('mousedown', (e) => {
      if (e.target.classList.contains('tfx')) return;
      const r = w.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const x = clamp(e.clientX - drag.dx, 4, innerWidth - w.offsetWidth - 4);
      const y = clamp(e.clientY - drag.dy, 4, innerHeight - w.offsetHeight - 4);
      w.style.left = x + 'px'; w.style.top = y + 'px';
    });
    document.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      try { chrome.storage.local.set({ tfPos: { x: parseInt(w.style.left, 10), y: parseInt(w.style.top, 10) } }); } catch (e) { /* 忽略 */ }
    });
    w.querySelector('.tfx').addEventListener('click', () => { w.style.display = 'none'; });
    w.style.display = 'none';
    tfWin = w;
    return w;
  }

  // 侧栏「报告」页签下的入口按钮 / 也支持快捷键；这里由洞察页三要素区按钮触发
  function toggleTfWin(force) {
    const w = ensureTfWin();
    const show = force != null ? force : w.style.display === 'none';
    w.style.display = show ? 'block' : 'none';
    if (show) renderTfWin();
  }

  function renderTfWin() {
    const w = tfWin;
    if (!w || !w.isConnected || w.style.display === 'none') return;
    const d = currentData();
    const iv = S.iv && !S.iv.error ? S.iv : null;
    if (!d && !iv) return;
    const tf = threeFactorCalc(d, iv);
    const rv = tf.rv || {};
    const atm = tf.atm || {};
    // 渲染签名：数据/主题/到期没变就不重建 DOM（每轮 innerHTML 重建会明显吃 CPU）
    const sig = [tf.netD, tf.atmThetaPct, rv.vrp, tf.dteText, tf.favoredTxt, S.theme, S.expiry, S.underlying].join('|');
    if (w.dataset.sig === sig) return;
    w.dataset.sig = sig;
    w.classList.toggle('light', S.theme === 'light');
    w.querySelector('.und').textContent = (S.underlying || '') + ' · ' + (S.expiry ? expToDate(S.expiry).slice(5) : '');
    // 三根柱：方向（|tilt| 幅度）、时间（损耗占比，越大越差）、隐波（|vrp| 偏离）
    const dPct = clamp(Math.abs(tf.tilt) * 100, 3, 100);
    const tPct = isNum(tf.atmThetaPct) ? clamp(tf.atmThetaPct * 100, 3, 100) : 3;
    const ivBase = isNum(rv.vrp) ? clamp(Math.abs(rv.vrp) * 8, 3, 100) : 3;
    const dBadge = Math.abs(tf.tilt) < 0.2 ? ['mid', '中性'] : (tf.tilt > 0 ? ['ok', '偏多'] : ['ok', '偏空']);
    const tBadge = !isNum(tf.atmThetaPct) ? ['mid', '—']
      : tf.atmThetaPct > 0.6 ? ['bad', '损耗重'] : tf.atmThetaPct > 0.25 ? ['mid', '中等'] : ['ok', '轻'];
    const ivBadge = !isNum(rv.vrp) ? ['mid', '—']
      : rv.vrp <= -3 ? ['ok', '便宜'] : rv.vrp >= 5 ? ['ok', '偏贵'] : ['mid', '中性'];
    w.querySelector('.tfb').innerHTML = `
      <div class="tfgrid">
        <div class="tfpil d"><span class="badge ${dBadge[0]}">${dBadge[1]}</span>
          <span class="lab">Δ 方向</span>
          <div class="col"><i style="height:${dPct}%"></i></div>
          <span class="val" style="color:${tf.netD >= 0 ? '#0ecb81' : '#f6465d'}">${tf.netD >= 0 ? '+' : '-'}${fmtNum(Math.abs(tf.netD), 0)}</span>
          <span class="sub">$/1% 净Δ</span></div>
        <div class="tfpil t"><span class="badge ${tBadge[0]}">${tBadge[1]}</span>
          <span class="lab">Θ 时间</span>
          <div class="col"><i style="height:${tPct}%"></i></div>
          <span class="val" style="color:#f6465d">${isNum(tf.atmThetaPct) ? (tf.atmThetaPct * 100).toFixed(1) + '%' : '—'}</span>
          <span class="sub">ATM 损耗/天</span></div>
        <div class="tfpil v"><span class="badge ${ivBadge[0]}">${ivBadge[1]}</span>
          <span class="lab">IV 隐波</span>
          <div class="col"><i style="height:${ivBase}%"></i></div>
          <span class="val" style="color:#fcd535">${isNum(rv.vrp) ? fmtSigned(rv.vrp) + 'pt' : '—'}</span>
          <span class="sub">IV−RV30</span></div>
      </div>
      <div class="tfRow"><span>DTE / 阶段</span><b>${esc(tf.dteText)} · ${esc(tf.cliff)}</b></div>
      <div class="tfRow"><span>ATM Δ（C/P）</span><b>${tf.atmDeltaC != null ? tf.atmDeltaC.toFixed(2) : '—'} / ${tf.atmDeltaP != null ? tf.atmDeltaP.toFixed(2) : '—'}</b></div>
      <div class="tfRow"><span>打平需现货</span><b>${tf.beMove != null ? '±' + tf.beMove.toFixed(2) + '%/天' : '—'}</b></div>
      <div class="tfRow"><span>ATM IV / 24h 分位</span><b>${fmtIv(atm.iv)}${isNum(atm.hist_pct) ? ' · ' + Math.round(atm.hist_pct * 100) + '%' : ''}</b></div>
      <div class="tfConc"><span class="ck">当前环境较匹配（规则生成·非建议）</span><b>${esc(tf.favoredTxt || '—')}</b></div>
      <div class="tfNote">拖动标题栏可移动 · 数据同洞察页口径</div>`;
  }
  let pgStyleDone = false;
  function pgStyle() {
    if (pgStyleDone) return;
    pgStyleDone = true;
    // 页面 CSP 会拦内容脚本插入的 <style> 元素（zz-* 全用内联样式同理）；
    // Constructable stylesheet 走 CSSOM 通道，不受 style-src 限制
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
.bn-pg-evbar{position:fixed;left:0;height:38px;display:flex;align-items:stretch;background:#12080a;border-bottom:1px solid rgba(246,70,93,.25);font-size:13.5px;z-index:750;color:#eaecef;user-select:none}
.bn-pg-evbar.light{background:#fff5f4;border-bottom-color:rgba(214,40,57,.18);color:#1a1d21}
.bn-pg-evbar .lab{flex:none;display:flex;align-items:center;gap:6px;padding:0 14px;border-right:1px solid rgba(246,70,93,.3);color:#f6465d;font-weight:700;font-size:13px;letter-spacing:.08em}
.bn-pg-evbar .scroll{flex:1;overflow:hidden;display:flex;align-items:center}
.bn-pg-evbar .scroll:hover .track{animation-play-state:paused}
.bn-pg-evbar .track{display:flex;align-items:center;flex:none;animation:bn-pg-mar linear infinite;will-change:transform}
@keyframes bn-pg-mar{from{transform:translateX(0)}to{transform:translateX(-50%)}}
.bn-pg-ev{display:flex;align-items:baseline;gap:7px;white-space:nowrap;cursor:default;padding:3px 8px;border-radius:4px;margin:0 16px}
.bn-pg-ev:hover{background:rgba(246,70,93,.14)}
.bn-pg-ev .k{color:#f0b90b;font-weight:700;font-size:14.5px}
.bn-pg-ev .t{color:#eaecef;font-variant-numeric:tabular-nums;font-size:13px}
.bn-pg-ev .cd{color:#f0b90b;font-size:13px;font-weight:600;font-variant-numeric:tabular-nums}
.bn-pg-ev.exp .k{color:#53aeff}
.bn-pg-ev.exp .t{color:#53aeff}
.bn-pg-ev.exp .cd{color:#53aeff}
.bn-pg-ev.hol .k{color:#848e9c}
.bn-pg-ev.hol .t{color:#848e9c}
.bn-pg-ev.hol .cd{color:#848e9c}
.bn-pg-ev.hot .k,.bn-pg-ev.hot .t,.bn-pg-ev.hot .cd{color:#f6465d}
.bn-pg-ev.hot{background:rgba(246,70,93,.14)}
.bn-pg-evbar.nn .lab{display:none}
.bn-pg-info.t4 .chip[data-p="4"]{display:none}
.bn-pg-info.t3 .chip[data-p="3"],.bn-pg-info.t3 .chip[data-p="4"]{display:none}
.bn-pg-info.t2 .chip[data-p="2"],.bn-pg-info.t2 .chip[data-p="3"],.bn-pg-info.t2 .chip[data-p="4"]{display:none}
.bn-pg-info.t1 .chip{display:none}
.bn-pg-info.sn .bn-pg-us .clk{font-size:15px}
.bn-pg-info.sn .bn-pg-us{padding:3px 10px;gap:5px}
.bn-pg-info.sn .bn-pg-us .to{display:none}
.bn-pg-info .chip.evnext{background:rgba(240,185,11,.1);border:1px solid rgba(240,185,11,.3);padding:2px 8px}
.bn-pg-info .chip.evnext .k{color:#f0b90b;font-weight:600}
.bn-pg-info .chip.evnext .cd{color:#fcd535;font-weight:600;font-variant-numeric:tabular-nums;font-size:12px}
.bn-pg-info .chip.evnext .cd.hot{color:#f6465d}
.bn-pg-info.light .chip.evnext{background:rgba(192,138,0,.1);border-color:rgba(176,130,0,.35)}
.bn-pg-info.light .chip.evnext .k{color:#8a6400}
.bn-pg-info.light .chip.evnext .cd{color:#8a6400}
.bn-pg-evbar .sep{width:1px;height:15px;background:rgba(246,70,93,.3);flex:none}
.bn-pg-tip{position:fixed;display:none;z-index:1200;background:#1e2026;border:1px solid #3a4149;border-radius:8px;padding:10px 13px;font-size:12.5px;color:#eaecef;box-shadow:0 8px 24px rgba(0,0,0,.5);pointer-events:none;max-width:340px;line-height:1.5}
.bn-pg-tip .tk{font-weight:700;font-size:13.5px;color:#fcd535}
.bn-pg-tip .tr{color:#b7bdc6;margin-top:3px}
.bn-pg-tip .tr b{color:#eaecef;font-variant-numeric:tabular-nums}
.bn-pg-tip .tn{color:#848e9c;margin-top:5px;font-size:11.5px}
.bn-pg-evbar.light .bn-pg-ev .k{color:#b45309}
.bn-pg-evbar.light .bn-pg-ev .t{color:#1a1d21}
.bn-pg-evbar.light .bn-pg-ev .cd{color:#b45309}
.bn-pg-evbar.light .bn-pg-ev.exp .k,.bn-pg-evbar.light .bn-pg-ev.exp .t,.bn-pg-evbar.light .bn-pg-ev.exp .cd{color:#0a66c2}
.bn-pg-info{position:absolute;right:14px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:1px;z-index:60;font-size:12px;user-select:none}
header > .bn-pg-info{padding-left:12px;border-left:1px solid rgba(148,158,172,.28)}
.bn-pg-info .chip{display:flex;align-items:baseline;gap:4px;padding:3px 7px;border-radius:4px;white-space:nowrap}
.bn-pg-info .chip:hover{background:rgba(252,213,53,.08)}
.bn-pg-info .chip .k{color:#848e9c;font-size:11px}
.bn-pg-info .chip .v{font-weight:600;font-variant-numeric:tabular-nums;color:#eaecef}
.bn-pg-info .chip .c{font-size:11px;font-variant-numeric:tabular-nums}
.bn-pg-us{display:flex;align-items:center;gap:9px;padding:5px 16px;margin-right:8px;border-radius:6px;border:1px solid rgba(240,185,11,.28);background:rgba(240,185,11,.09);white-space:nowrap}
.bn-pg-us .lamp{width:9px;height:9px;border-radius:50%;flex:none;background:#f0b90b;box-shadow:0 0 6px rgba(240,185,11,.8)}
.bn-pg-us .lamp.on{background:#0ecb81;box-shadow:0 0 6px rgba(14,203,129,.8)}
.bn-pg-us .st{color:#d1d4da;font-size:13.5px;font-weight:600}
.bn-pg-us .clk{font-weight:700;font-size:20px;color:#f0b90b;font-variant-numeric:tabular-nums;letter-spacing:.03em}
.bn-pg-us .to{font-size:11.5px;color:#848e9c}
.bn-pg-info .more{position:relative;font-size:11px;color:#848e9c;padding:3px 8px;cursor:default;border-radius:4px;flex:none}
.bn-pg-info .more:hover{color:#fcd535;background:rgba(252,213,53,.08)}
.bn-pg-pop{display:none;position:absolute;top:30px;right:0;width:min(470px,88vw);background:#1e2026;border:1px solid #3a4149;border-radius:8px;padding:14px;box-shadow:0 10px 28px rgba(0,0,0,.55);z-index:1300;color:#eaecef}
.bn-pg-info .more:hover .bn-pg-pop{display:block}
.bn-pg-pop .g{margin-bottom:12px}
.bn-pg-pop .g:last-child{margin-bottom:0}
.bn-pg-pop .gt{font-size:10.5px;color:#848e9c;letter-spacing:.1em;margin-bottom:7px}
.bn-pg-pop .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(100px,1fr));gap:7px}
.bn-pg-pop .it{background:#181a20;border:1px solid #2b3139;border-radius:6px;padding:6px 9px}
.bn-pg-pop .it .k{font-size:10.5px;color:#848e9c}
.bn-pg-pop .it .v{font-size:13px;font-weight:600;margin-top:2px;font-variant-numeric:tabular-nums;color:#eaecef}
.bn-pg-pop .it .s{font-size:10.5px;margin-left:3px}
.bn-pg-info.light .chip .k{color:#5b6675}
.bn-pg-info.light .chip .v{color:#111418}
.bn-pg-info.light .bn-pg-us{border-color:rgba(176,130,0,.3);background:rgba(192,138,0,.08)}
.bn-pg-info.light .bn-pg-us .st{color:#3c4552}
.bn-pg-info.light .bn-pg-us .clk{color:#8a6400}
.bn-pg-info.light .bn-pg-pop{background:#fff;border-color:#e6e9ed;box-shadow:0 8px 24px rgba(16,24,40,.18);color:#111418}
.bn-pg-info.light .bn-pg-pop .it{background:#f5f7fa;border-color:#e6e9ed}
.bn-pg-info.light .bn-pg-pop .it .v{color:#111418}
`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }

  function pgChg(x) {
    return isNum(x) ? `<span class="c ${x < 0 ? 'dn' : 'up'}">${x >= 0 ? '+' : ''}${x.toFixed(2)}%</span>` : '';
  }

  // 下单面板宽度：文本探测——面板必有「订单簿」字样；沿祖先找定位根，找不到按元素左缘。
  // （结构假设不可靠：真实面板可能嵌在全宽 fixed 容器里）
  function pgPanelW() {
    const hit = [...document.querySelectorAll('div')].find((e) => {
      const r = e.getBoundingClientRect();
      if (r.width < 180 || r.width > 700 || r.height < 260 || r.left < innerWidth * 0.4) return false;
      const t = e.textContent || '';
      return /订单簿/.test(t) && t.length < 8000;
    });
    if (!hit) return 0;
    let a = hit;
    while (a && a !== document.body) {
      const cs = getComputedStyle(a);
      if (cs.position === 'fixed' || cs.position === 'absolute' || cs.position === 'sticky') {
        return Math.min(700, Math.round(innerWidth - a.getBoundingClientRect().left));
      }
      a = a.parentElement;
    }
    return Math.min(700, Math.round(innerWidth - hit.getBoundingClientRect().left));
  }

  // 右侧净空探测：在视口高度 y 处从右往左逐点 elementFromPoint，
  // 跳过自己的元素，遇到 Binance 浮层（下单面板等）即返回其左缘——
  // 以最终渲染结果为准，不依赖面板的 DOM 结构，任何形式浮层都能测到
  function pgClearRightInset(y) {
    const base = S.collapsed ? 0 : S.width + 12;
    const dbg = [];
    for (let x = innerWidth - base - 6; x > 320; x -= 20) {
      const el = document.elementFromPoint(x, y);
      if (!el) { if (dbg.length < 3) dbg.push(x + ':null'); continue; }
      if (el.id === 'bn-pg-evbar' || el.closest && (el.closest('#bn-pg-evbar') || el.closest('.bn-pg-info') || el.closest('#bn-agent-host'))) { if (dbg.length < 3) dbg.push(x + ':own'); continue; }
      let a = el;
      while (a && a !== document.body) {
        const cs = getComputedStyle(a);
        if (cs.position === 'fixed' || cs.position === 'absolute') {
          const w = a.getBoundingClientRect().width;
          if (w >= 180 && w <= 720) {
            try { document.getElementById('bn-agent-host').dataset.pgProbe = 'y' + Math.round(y) + ' ' + dbg.join(',') + ' HIT@' + x + ' ' + (a.id || String(a.className).slice(0, 24)) + ' w' + Math.round(w); } catch (e) { /* 忽略 */ }
            return Math.round(innerWidth - a.getBoundingClientRect().left);
          }
          if (dbg.length < 3) dbg.push(x + ':brk' + Math.round(w));
          break;
        }
        a = a.parentElement;
      }
      if (dbg.length < 3) dbg.push(x + ':clear(' + (el.id || String(el.className).slice(0, 20)) + ')');
      try { document.getElementById('bn-agent-host').dataset.pgProbe = 'y' + Math.round(y) + ' ' + dbg.join(','); } catch (e) { /* 忽略 */ }
      return Math.round(innerWidth - x) + 20;
    }
    try { document.getElementById('bn-agent-host').dataset.pgProbe = 'y' + Math.round(y) + ' exhaust'; } catch (e) { /* 忽略 */ }
    return base;
  }

  // 顶部事件流条：fixed @ 页面最顶，#__APP 整体下移 32px 让位（不遮挡标的物行情行）
  function ensurePageBar(d) {
    pgStyle();
    let bar = document.getElementById('bn-pg-evbar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'bn-pg-evbar';
      bar.className = 'bn-pg-evbar';
      bar.innerHTML = '<span class="lab">◷ 事件流</span><span class="scroll"><span class="track"></span></span>';
      document.body.appendChild(bar);
    }
    bar.classList.toggle('light', S.theme === 'light');
    bar.style.top = '0px';
    const panelW = Math.max(pgPanelW(), pgClearRightInset(19) - (S.collapsed ? 0 : S.width + 12), 0);
    bar.style.right = ((S.collapsed ? 0 : S.width + 12) + panelW) + 'px';
    bar.classList.toggle('nn', bar.clientWidth > 0 && bar.clientWidth < 640);
    const app = document.getElementById('__APP');
    if (app) app.style.marginTop = Math.max(32, bar.offsetHeight || 38) + 'px';
    // 内容：仅事件（签名变化才重建，避免打断滚动动画）；按重要性分类配色
    const evs = (d && d.events) || [];
    const sig = evs.map((e) => e.dt + e.name).join('|');
    const track = bar.querySelector('.track');
    if (track && track.dataset.sig !== sig) {
      track.dataset.sig = sig;
      const clsOf = (nm) => /到期|交割/.test(nm) ? 'bn-pg-ev exp' : /休市|假期|假日/.test(nm) ? 'bn-pg-ev hol' : 'bn-pg-ev';
      const items = evs.length ? evs.map((e) => {
        const nm = e.name || '事件';
        return `<span class="${clsOf(nm)}" data-dt="${esc(e.dt || '')}" data-nm="${esc(nm)}" data-note="${esc(e.note || '')}"><span class="k">${esc(nm)}</span><span class="t">${esc(e.dt || '')}</span><span class="cd">—</span></span><span class="sep"></span>`;
      }) : '<span class="bn-pg-ev"><span class="k">暂无事件数据</span></span>';
      track.innerHTML = items + items; // 两份内容无缝循环
      track.style.animationDuration = Math.max(30, Math.round((track.scrollWidth || 2000) / 2 / 40)) + 's';
      pgTipInit();
      pgEvTick();
    }
  }

  // 事件详情卡：悬停具体事件时显示 名称/时间/倒计时/说明
  let pgTip = null;
  function pgTipInit() {
    if (pgTip) return;
    pgTip = document.createElement('div');
    pgTip.className = 'bn-pg-tip';
    document.body.appendChild(pgTip);
    document.addEventListener('mouseover', (e) => {
      const ev = e.target && e.target.closest ? e.target.closest('#bn-pg-evbar .bn-pg-ev') : null;
      if (!ev) { pgTip.style.display = 'none'; return; }
      const cd = ev.querySelector('.cd');
      pgTip.innerHTML = `<div class="tk">${esc(ev.dataset.nm || '事件')}</div>`
        + `<div class="tr">时间 <b>${esc(ev.dataset.dt || '')}</b></div>`
        + `<div class="tr">倒计时 <b>${esc(cd ? cd.textContent : '')}</b></div>`
        + (ev.dataset.note ? `<div class="tn">${esc(ev.dataset.note)}</div>` : '');
      pgTip.style.display = 'block';
      const r = ev.getBoundingClientRect();
      const tw = pgTip.getBoundingClientRect().width || 280;
      let left = Math.max(10, Math.min(r.left, innerWidth - tw - 14));
      pgTip.style.left = left + 'px';
      pgTip.style.top = (r.bottom + 6) + 'px';
    });
  }

  function pgEvTick() {
    const now = Date.now();
    document.querySelectorAll('#bn-pg-evbar .bn-pg-ev[data-dt]').forEach((el) => {
      const cdEl = el.querySelector('.cd');
      const s = el.getAttribute('data-dt');
      if (!cdEl || !s) return;
      const t = new Date(s.replace(' ', 'T') + '+08:00').getTime();
      if (!isNum(t)) { cdEl.textContent = ''; return; }
      const r = t - now;
      if (r <= 0) { cdEl.textContent = '已发生'; el.classList.add('hot'); return; }
      const days = Math.floor(r / 86400000);
      const hrs = Math.floor((r % 86400000) / 3600000);
      const min = Math.floor((r % 3600000) / 60000);
      cdEl.textContent = days >= 1 ? '剩 ' + days + '天' + hrs + '时' : '剩 ' + hrs + '时' + min + '分';
      el.classList.toggle('hot', r < 86400000);
    });
  }
  setInterval(() => { if (document.getElementById('bn-pg-evbar')) pgEvTick(); }, 30000);

  // 常驻信息板：放在筛选复选框行右侧的空白带（真正全空、宽 ~700px、零遮挡）。
  // 找不到筛选行时退回链表标题行方案，但右移 300px 避开「到期时间/看跌期权」原生文字。
  function ensureInfoBoard(sec) {
    pgStyle();
    // 锚点：顶部导航 header 里「更多」菜单之后的空白区（用户指定位置）。
    // header 是 flex 行，板子作为其子元素插进「更多」之后即可自然跟随布局，
    // 无需绝对定位与屏幕尺寸推算。
    const header = document.querySelector('header.header') || document.querySelector('#__APP header') || document.querySelector('header');
    const more = header && [...header.querySelectorAll('div,a')].find((e) => (e.textContent || '').trim() === '更多');
    if (!header || !more) {
      const old = document.getElementById('bn-pg-board');
      if (old) old.remove();
      return;
    }
    // 插在「更多」所在菜单块的后面（找不到块就用「更多」自身）
    let anchorEl = more;
    for (let i = 0; i < 3 && anchorEl.parentElement && anchorEl.parentElement !== header; i++) anchorEl = anchorEl.parentElement;
    if (anchorEl.parentElement !== header) anchorEl = more;
    let board = document.getElementById('bn-pg-board');
    if (!board) {
      board = document.createElement('div');
      board.className = 'bn-pg-info';
      board.id = 'bn-pg-board';
    }
    if (board.previousElementSibling !== anchorEl || board.parentElement !== header) {
      anchorEl.insertAdjacentElement('afterend', board);
    }
    document.querySelectorAll('.bn-pg-info').forEach((old) => { if (old !== board) old.remove(); });
    // header 内定位：静态流内、垂直居中，右侧让出登录/注册区
    board.style.position = 'static';
    board.style.marginLeft = '10px';
    board.style.transform = 'none';
    board.style.zIndex = 'auto';
    board.style.alignSelf = 'center';
    const headerLight = /light-them/.test(header.className || '');
    board.classList.toggle('light', headerLight);
    // 可用宽：header 内「更多」右缘到登录区左缘之间的空间
    const login = [...header.querySelectorAll('div,a,button')].find((e) => (e.textContent || '').trim() === '登录');
    const moreR = anchorEl.getBoundingClientRect().right;
    const loginL = login ? login.getBoundingClientRect().left : innerWidth - (S.collapsed ? 90 : S.width + 90);
    const avail = Math.max(240, Math.floor(loginL - moreR - 24));
    board.style.maxWidth = avail + 'px';
    try { document.getElementById('bn-agent-host').dataset.pgIns = String(avail); } catch (e) { /* 忽略 */ }
    const iv = S.iv && !S.iv.error ? S.iv : null;
    const fng = (iv && iv.fng) || {};
    const mac = (iv && iv.macro) || {};
    const cn = (iv && iv.macroCn) || {};
    const st = (iv && iv.stables) || {};
    const us = usMarketStatus();
    const idx = {};
    for (const x of mac.indices || []) idx[IDX_NAMES[x.symbol] || x.name] = x;
    const cnIdx = {};
    for (const x of cn.indices || []) cnIdx[x.name] = x;
    const corr = (mac.corr || [])[0] || {};
    // 值签名：数据值没变就不重建（不放 updated 时间戳——它每次刷新都变，会导致悬停浮层被重建打断）
    const sig = [S.theme, us && us.label, fng.value, idx.VIX && idx.VIX.price, idx.SPX && idx.SPX.price,
      corr.value, cnIdx['上证指数'] && cnIdx['上证指数'].price, cn.usdcny, cn.bond10y, cn.cpi_yoy, cn.pmi_mfg].join('|');
    if (board.dataset.sig === sig) {
      // 数据没变：仅在宽度变化时重新量测收敛，避免每轮读 scrollWidth 触发布局
      if (board.dataset.fitW !== String(innerWidth)) pgFitChips(board);
      return;
    }
    board.dataset.sig = sig;
    const chip = (k, v, p) => `<span class="chip"${p ? ` data-p="${p}"` : ''}><span class="k">${k}</span>${v}</span>`;
    const it = (k, v, s) => `<div class="it"><div class="k">${k}</div><div class="v">${v}${s || ''}</div></div>`;
    let html = '';
    if (us) {
      html += `<span class="bn-pg-us"><span class="lamp${us.cls === 'up' ? ' on' : ''}"></span><span class="st">${esc(us.label)}</span><span class="clk" id="bn-pg-usclk">${esc(us.clock)}</span><span class="to">${esc(us.target)}</span></span>`;
    }
    if (isNum(fng.value)) {
      const fc = fng.value >= 75 ? 'up' : fng.value <= 25 ? 'dn' : 'amp';
      html += chip('恐贪', `<span class="v" style="color:${fc === 'up' ? '#0ecb81' : fc === 'dn' ? '#f6465d' : '#f0b90b'}">${fng.value}</span><span class="c ${fc}">${esc(fngCn(fng.label) || '')}</span>`, 1);
    }
    if (idx.VIX) html += chip('VIX', `<span class="v">${fmtNum(idx.VIX.price, 2)}</span>${pgChg(idx.VIX.chg)}`, 2);
    if (cnIdx['上证指数']) html += chip('上证', `<span class="v">${fmtNum(cnIdx['上证指数'].price, 2)}</span>${pgChg(cnIdx['上证指数'].chg)}`, 3);
    if (isNum(cn.usdcny)) html += chip('USDCNY', `<span class="v">${cn.usdcny.toFixed(4)}</span>`, 4);
    // 临近事件倒计时（时间流里最近的一条；>1天显示天+时，<1天转红）
    const evsNow = (currentData() && currentData().events) || [];
    const evNext = evsNow.filter((e) => e && e.seconds != null && e.seconds > 0)
      .sort((a, b) => a.seconds - b.seconds)[0];
    if (evNext) {
      const sec = evNext.seconds;
      const days = Math.floor(sec / 86400);
      const hrs = Math.floor((sec % 86400) / 3600);
      const min = Math.floor((sec % 3600) / 60);
      const cd = days >= 1 ? `${days}天${hrs}时` : hrs >= 1 ? `${hrs}时${min}分` : `${min}分`;
      html += `<span class="chip evnext" data-p="0" data-evsec="${sec}"><span class="k">${esc(evNext.name || '事件')}</span><span class="cd${sec < 86400 ? ' hot' : ''}">剩 ${cd}</span></span>`;
    }
    // 完整宏观浮层（静态网格，悬停展开）
    const usGrid = ['SPX', 'NDX', 'VIX', 'DXY'].map((n) => idx[n]
      ? it(n, fmtNum(idx[n].price, 2), `<span class="s ${isNum(idx[n].chg) && idx[n].chg < 0 ? 'dn' : 'up'}">${isNum(idx[n].chg) ? (idx[n].chg >= 0 ? '+' : '') + idx[n].chg.toFixed(2) + '%' : ''}</span>`)
      : '').join('');
    const cnGrid = ['上证指数', '沪深300', '创业板指'].map((n) => cnIdx[n]
      ? it(n, fmtNum(cnIdx[n].price, 2), `<span class="s ${isNum(cnIdx[n].chg) && cnIdx[n].chg < 0 ? 'dn' : 'up'}">${isNum(cnIdx[n].chg) ? (cnIdx[n].chg >= 0 ? '+' : '') + cnIdx[n].chg.toFixed(2) + '%' : ''}</span>`)
      : '').join('')
      + (isNum(cn.usdcny) ? it('USDCNY 中间价', cn.usdcny.toFixed(4)) : '')
      + (isNum(cn.bond10y) ? it('国债 10Y', cn.bond10y.toFixed(3) + '%') : '')
      + (isNum(cn.cpi_yoy) ? it('CPI 同比', `<span style="color:${cn.cpi_yoy >= 0 ? '#f6465d' : '#0ecb81'}">${cn.cpi_yoy >= 0 ? '+' : ''}${cn.cpi_yoy.toFixed(1)}%</span>`, `<span class="s" style="color:#848e9c">${esc(cn.cpi_month || '')}</span>`) : '')
      + (isNum(cn.pmi_mfg) ? it('制造业 PMI', cn.pmi_mfg.toFixed(1), `<span class="s" style="color:#848e9c">${esc(cn.pmi_month || '')}</span>`) : '');
    const snGrid = (isNum(fng.value) ? it('恐贪指数', `<span style="color:${fng.value >= 75 ? '#0ecb81' : fng.value <= 25 ? '#f6465d' : '#f0b90b'}">${fng.value}</span>`, `<span class="s" style="color:#848e9c">${esc(fngCn(fng.label) || '')}</span>`) : '')
      + (isNum(st.total) ? it('稳定币总量', fmtBig(st.total), isNum(st.chg1d) ? `<span class="s ${st.chg1d >= 0 ? 'up' : 'dn'}">${st.chg1d >= 0 ? '+' : '-'}${fmtBig(Math.abs(st.chg1d))}/24h</span>` : '') : '')
      + (isNum(corr.value) ? it('BTC↔SPX ' + (mac.days || 30) + 'D', corr.value.toFixed(2)) : '')
      + ((mac.corr || [])[1] && isNum(mac.corr[1].value) ? it(esc(mac.corr[1].label || '相关'), mac.corr[1].value.toFixed(2)) : '');
    html += `<span class="more">宏观 ▾<span class="bn-pg-pop">
      <div class="g"><div class="gt">美股</div><div class="grid">${usGrid}</div></div>
      <div class="g"><div class="gt">中国 · akshare</div><div class="grid">${cnGrid}</div></div>
      <div class="g"><div class="gt">加密情绪</div><div class="grid">${snGrid}</div></div>
    </span></span>`;
    board.innerHTML = html;
    pgFitChips(board);
  }

  // 量测收敛：板子放不下时按 data-p 从低到高逐个收起 chip（「更多」和美股块永远保留）
  function pgFitChips(board) {
    if (!board || !board.isConnected) return;
    board.dataset.fitW = String(innerWidth);
    // 极窄档：缩小时钟并隐藏「距开盘」，保证美股块 + 更多 仍放得下
    board.classList.toggle('sn', board.clientWidth > 0 && board.clientWidth < 340);
    const chips = [...board.querySelectorAll('.chip')].sort((a, b) => (+b.dataset.p || 0) - (+a.dataset.p || 0));
    for (const c of chips) { if (board.scrollWidth <= board.clientWidth + 1) break; c.style.display = 'none'; }
    // 收起后空间富余则按优先级放回
    for (const c of [...chips].reverse()) {
      if (!(+c.dataset.p)) continue;
      const prev = c.style.display;
      c.style.display = '';
      if (board.scrollWidth > board.clientWidth + 1) c.style.display = prev || 'none';
    }
  }

  // 常驻板美股时钟 + 临近事件倒计时：1s 一次只更新文本；React 重建元素后 id 不变，自动恢复
  setInterval(() => {
    const c = document.getElementById('bn-pg-usclk');
    if (c) {
      const us = usMarketStatus();
      if (us) c.textContent = us.clock;
    }
    const ev = document.querySelector('#bn-pg-board .chip.evnext');
    if (ev) {
      const cdEl = ev.querySelector('.cd');
      let sec = Number(ev.dataset.evsec) || 0;
      if (sec > 0 && cdEl) {
        sec -= 1;
        ev.dataset.evsec = String(sec);
        const days = Math.floor(sec / 86400);
        const hrs = Math.floor((sec % 86400) / 3600);
        const min = Math.floor((sec % 3600) / 60);
        cdEl.textContent = '剩 ' + (days >= 1 ? `${days}天${hrs}时` : hrs >= 1 ? `${hrs}时${min}分` : `${min}分`);
        cdEl.classList.toggle('hot', sec < 86400);
      }
    }
  }, 1000);

function scan() {
  host.dataset.scanN = String((parseInt(host.dataset.scanN || '0', 10) || 0) + 1);
  detectTheme();
  const und = underlyingFromUrl();
  if (!und) return;
  if (und !== S.underlying) {
    const firstLoad = S.underlying === null;
    S.underlying = und;
    S.data.clear();
    S.inflight.clear();
    S.cells.clear();
    S.rows.clear();
    S.expiry = null;
    S.selected = null;
    S.iv = null;
    S.report = null;
    S.snapBySec.clear();
    clearBadges();
    if (!firstLoad) saveChat();
    ensureThread(und);
    S.chatThread = und;
    S.chat = ensureThread(und).msgs;
    renderChat();
    el.und.textContent = und;
    el.exp.textContent = '—';
    el.expKind.textContent = '—';
    setStatus('load');
  }
  const secs = sections();
  let current = null;
  let curSec = null;
  for (const sec of secs) {
    const dateStr = sectionDate(sec);
    if (!dateStr) continue;
    const exp = dateToExp(dateStr);
    ensureData(exp);
    ensureHeaderToggles(sec);
    annotateSection(sec, exp);
    if (!current) {
      const top = sec.getBoundingClientRect().top;
      if (top > -120) { current = { exp, date: dateStr }; curSec = sec; }
    }
  }
  if (current) setExpiryContext(current.exp, current.date);
  else if (secs.length) {
    const dateStr = sectionDate(secs[0]);
    if (dateStr) setExpiryContext(dateToExp(dateStr), dateStr);
  }
  const d = currentData();
  el.upd.textContent = d && d.updated ? '更新 ' + String(d.updated).slice(11, 19) : '';
  ensurePageBar(d);
  if (curSec) ensureInfoBoard(curSec);
  try { if (tfWin && tfWin.style.display !== 'none') renderTfWin(); } catch (e) { /* 忽略 */ }
  applyDock();
}

// SPA 导航 / 重渲染 / 主题切换
const mo = new MutationObserver(() => {
  if (location.href !== S.lastHref) {
    S.lastHref = location.href;
    scheduleScan();
  }
  scheduleScan();
});
mo.observe(document.documentElement, { childList: true, subtree: true });
window.addEventListener('popstate', scheduleScan);
window.addEventListener('scroll', () => scheduleScan(), { passive: true });
document.addEventListener('scroll', () => scheduleScan(), true); // 链表格内部滚动
window.addEventListener('resize', () => scheduleScan());

// 定时刷新（标签页不可见时跳过）
setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  if (S.expiry) {
    const hit = S.data.get(S.expiry);
    if (!hit || Date.now() - hit.ts >= REFRESH_MS) ensureData(S.expiry, true);
    if (!S.iv || S.iv.expiry !== S.expiry || Date.now() - S.ivTs >= REFRESH_MS) loadIV(S.expiry, true);
  }
  if (S.tab === 'positions') loadPositions();
  scheduleScan();
}, REFRESH_MS);

// 工具栏图标 / 消息
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'ui:toggle') {
    S.collapsed = !S.collapsed;
    applyUi();
  }
});

// ---------------------------------------------------------------- 启动
el.und.textContent = underlyingFromUrl() || '—';
loadUi();
renderChat();
loadChat();
setStatus('load');
setTimeout(scan, 400);
setTimeout(scan, 1600);
setTimeout(() => {
  if (S.tab === 'price') {
    populatePriceSelect();
    loadPrice();
  }
}, 2600);
console.debug('[bn-agent] ready on', location.pathname);
})();
