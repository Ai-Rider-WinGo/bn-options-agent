/*
 * bn 期权 Agent —— 后台 service worker
 *
 * 职责：content script 与本机 bn-面板（127.0.0.1:8501）之间的唯一通道。
 * host_permissions 让这里的跨域请求不受 CORS 限制，服务端因此零改动。
 * 全部只读：只发 GET，以及 /api/ext/chat 的 POST（纯分析，不触发任何交易）。
 */

const DEFAULT_BASE = 'http://127.0.0.1:8501';
const CHAIN_TTL = 8000;   // 链数据缓存：页面滚动/重渲染会高频请求，靠这里挡住
const cache = new Map();  // key -> {ts, data}

let basePromise = chrome.storage.local.get({ base: DEFAULT_BASE })
  .then((v) => (v.base || DEFAULT_BASE).replace(/\/+$/, ''))
  .catch(() => DEFAULT_BASE);

async function base() {
  return await basePromise;
}

function withTimeout(ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(timer) };
}

async function getJson(path, timeoutMs = 10000) {
  const t = withTimeout(timeoutMs);
  try {
    const r = await fetch((await base()) + path, { signal: t.signal, cache: 'no-store' });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 交给下面统一报错 */ }
    if (!r.ok) {
      const msg = (data && (data.detail || data.message)) || ('HTTP ' + r.status);
      return { error: { code: 'http_' + r.status, message: String(msg).slice(0, 200) } };
    }
    if (data === null) return { error: { code: 'bad_response', message: '返回内容不是 JSON' } };
    return data;
  } catch (e) {
    const offline = e && (e.name === 'AbortError' || e instanceof TypeError);
    return {
      error: {
        code: offline ? 'offline' : 'network',
        message: offline ? '连不上本机 bn-面板（127.0.0.1:8501）' : '请求失败：' + String(e).slice(0, 120),
      },
    };
  } finally {
    t.done();
  }
}

async function postJson(path, body, timeoutMs = 60000) {
  const t = withTimeout(timeoutMs);
  try {
    const r = await fetch((await base()) + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: t.signal,
      cache: 'no-store',
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 同上 */ }
    if (!r.ok) {
      const msg = (data && (data.detail || data.message)) || ('HTTP ' + r.status);
      return { error: { code: 'http_' + r.status, message: String(msg).slice(0, 200) } };
    }
    if (data === null) return { error: { code: 'bad_response', message: '返回内容不是 JSON' } };
    return data;
  } catch (e) {
    const offline = e && (e.name === 'AbortError' || e instanceof TypeError);
    return {
      error: {
        code: offline ? 'offline' : 'network',
        message: offline ? '连不上本机 bn-面板（127.0.0.1:8501）' : '请求失败：' + String(e).slice(0, 120),
      },
    };
  } finally {
    t.done();
  }
}

async function chain(underlying, expiry) {
  const key = 'chain|' + underlying + '|' + (expiry || '');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < CHAIN_TTL) return hit.data;
  const q = '/api/ext/chain?underlying=' + encodeURIComponent(underlying) +
    (expiry ? '&expiry=' + encodeURIComponent(expiry) : '');
  const data = await getJson(q);
  // 只缓存成功结果，离线/报错不落缓存，恢复后立即能拿到新数据
  if (!data || !data.error) cache.set(key, { ts: Date.now(), data });
  return data;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg && msg.type) {
      case 'ext:chain': {
        sendResponse(await chain(msg.underlying, msg.expiry));
        break;
      }
      case 'ext:chat': {
        sendResponse(await postJson('/api/ext/chat', msg.payload, 60000));
        break;
      }
      case 'ext:report': {
        const q = '/api/ai/report?symbol=' + encodeURIComponent(msg.symbol) +
          (msg.force ? '&force=1' : '');
        sendResponse(await getJson(q, 90000));
        break;
      }
      case 'ext:positions': {
        sendResponse(await getJson('/api/ext/review?days=30', 25000));
        break;
      }
      case 'ext:review': {
        sendResponse(await getJson('/api/ext/review?days=30', 25000));
        break;
      }
      case 'ext:price': {
        const q = '/api/ext/price?symbol=' + encodeURIComponent(msg.symbol) +
          (msg.target ? '&target=' + encodeURIComponent(msg.target) : '');
        sendResponse(await getJson(q, 20000));
        break;
      }
      case 'ext:iv': {
        const q = '/api/ext/iv?underlying=' + encodeURIComponent(msg.underlying) +
          (msg.expiry ? '&expiry=' + encodeURIComponent(msg.expiry) : '');
        sendResponse(await getJson(q, 20000));
        break;
      }
      case 'ext:tag': {
        sendResponse(await postJson('/api/ext/tag', { key: msg.key, setup: msg.setup }, 10000));
        break;
      }
      case 'ext:settings:get': {
        sendResponse(await getJson('/api/settings', 10000));
        break;
      }
      case 'ext:settings:save': {
        sendResponse(await postJson('/api/settings', msg.body, 15000));
        break;
      }
      case 'ext:settings:test': {
        sendResponse(await postJson('/api/settings/test', msg.body, 30000));
        break;
      }
      case 'ext:settings:bn_test': {
        sendResponse(await postJson('/api/settings/bn_test', msg.body, 30000));
        break;
      }
      case 'ext:health': {
        sendResponse(await getJson('/api/health', 4000));
        break;
      }
      case 'ext:base': {
        sendResponse({ base: await base() });
        break;
      }
      default:
        sendResponse({ error: { code: 'unknown', message: '未知消息类型' } });
    }
  })();
  return true; // 异步响应
});

// 点击工具栏图标 = 收起/展开侧栏
chrome.action.onClicked.addListener((tab) => {
  if (!tab || !tab.id) return;
  chrome.tabs.sendMessage(tab.id, { type: 'ui:toggle' }).catch(() => { /* 非期权页，忽略 */ });
});
