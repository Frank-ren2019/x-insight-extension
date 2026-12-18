/* X 灵感雷达 · 侧边栏
 *
 * 独立运行，不依赖任何后端：
 * - 当前 X 页面内容由 content.js 读取
 * - 模型调用由 background.js 发往你自己配置的 OpenAI 兼容接口
 * - 拆解历史、灵感库、设置都存在本机 chrome.storage.local
 */
const $ = (id) => document.getElementById(id);

const PRESETS = {
  xgrok: null,
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  moonshot: { baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  siliconflow: { baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  dashscope: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  custom: null,
};

const DEFAULT_SETTINGS = {
  provider: 'xgrok',
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  rgWindowHours: 24,
  rgBatchLimit: 5,
  rgAuto: true,
};

const R = window.XRadar;
const RG = window.XReplyGuard;
const IN_PAGE = new URLSearchParams(location.search).get('inpage') === '1';
const REPO_URL = 'https://github.com/Frank-ren2019/x-insight-extension';
const AUTHOR_URL = 'https://x.com/FrankRenx';
const STAR_URL = 'https://github.com/Frank-ren2019/x-insight-extension/stargazers';

const state = {
  settings: null,
  tab: 'mine',
  page: { url: '', kind: 'other', myHandle: '', me: null },
  tweet: null,
  trends: [],
  timeline: [],
  radarPool: [],
  myPosts: [],
  creatorProfile: null,
  profile: null,
  analyses: [],
  inspirations: [],
  replyGuard: null,
  busy: false,
};

/* ---------------------------------------------------------------- 工具 */
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function fmtNum(n) {
  const v = Number(n) || 0;
  if (v >= 100000000) return (v / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (v >= 10000) return (v / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(v);
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  const pad = (x) => String(x).padStart(2, '0');
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function setStatus(id, text, kind) {
  const node = $(id);
  if (!node) return;
  node.textContent = text || '';
  node.className = 'status' + (kind ? ' ' + kind : '');
}

/* 扩展重载后，旧面板 iframe 里的 chrome.* 会抛 Extension context invalidated。
   统一兜底这些调用，避免控制台未捕获错误，并提示刷新页面。 */
function extensionAlive() {
  return typeof chrome !== 'undefined' && Boolean(chrome.runtime);
}

function isContextError(e) {
  const msg = String((e && e.message) || e || '');
  return /Extension context invalidated|message port closed|Invalid chrome runtime/i.test(msg);
}

function showStaleNotice() {
  if (document.getElementById('xsi-stale-notice')) return;
  const box = document.createElement('div');
  box.id = 'xsi-stale-notice';
  box.textContent = '扩展已更新，请刷新 X 页面后再操作';
  box.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;padding:8px 12px;border-radius:10px;background:#111827;color:#fff;font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.28)';
  (document.body || document.documentElement).appendChild(box);
}

const STALE_RESULT = { ok: false, error: '扩展已更新，请刷新 X 页面后再试' };

async function safeChrome(fn, fallback) {
  if (!extensionAlive()) {
    showStaleNotice();
    return fallback;
  }
  try {
    return await fn();
  } catch (e) {
    if (isContextError(e)) {
      showStaleNotice();
      return fallback;
    }
    throw e;
  }
}

const storageGet = (keys) => safeChrome(() => chrome.storage.local.get(keys), {});
const storageSet = (obj) => safeChrome(() => chrome.storage.local.set(obj), null);
const sendBg = (msg) => safeChrome(() => chrome.runtime.sendMessage(msg), STALE_RESULT);
const tabsQuery = (info) => safeChrome(() => chrome.tabs.query(info), []);
const tabsSend = (id, msg) => safeChrome(() => chrome.tabs.sendMessage(id, msg), STALE_RESULT);
const executeContent = (info) => safeChrome(() => chrome.scripting.executeScript(info), null);
const tabsCreate = (info) => safeChrome(() => chrome.tabs.create(info), null);
const tabsUpdate = (id, info) => safeChrome(() => chrome.tabs.update(id, info), null);

window.addEventListener('unhandledrejection', (ev) => {
  if (isContextError(ev.reason)) {
    showStaleNotice();
    ev.preventDefault();
  }
});
window.addEventListener('error', (ev) => {
  if (isContextError(ev.error || ev.message)) showStaleNotice();
});

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => {
      btn.textContent = old;
    }, 1500);
  } catch (e) {
    btn.textContent = '复制失败';
  }
}

/* ---------------------------------------------------------------- 设置 */
async function loadSettings() {
  const data = await storageGet('settings');
  const stored = data.settings || null;
  const merged = Object.assign({}, DEFAULT_SETTINGS, stored || {});
  // 旧版本设置没有 provider：填过 Key 的继续用自定义接口，没填过的默认内置模型
  if (!stored || !stored.provider) merged.provider = stored && stored.apiKey ? 'openai-compatible' : 'xgrok';
  state.settings = merged;
  updateConnDot();
  fillSettingsForm();
}

function isGrok() {
  return Boolean(state.settings && state.settings.provider === 'xgrok');
}

function hasKey() {
  return isGrok() || Boolean(state.settings && state.settings.apiKey);
}

function updateConnDot() {
  const dot = $('conn-dot');
  if (hasKey()) {
    dot.className = 'dot on';
    dot.title = isGrok() ? '模型：内置（开箱即用）' : '模型已配置：' + state.settings.model;
  } else {
    dot.className = 'dot off';
    dot.title = '还没配置模型：可用内置模型或填 API Key';
  }
  updateFootStatus();
}

/* 底部状态栏：同步中 / 已就绪（显示当前模型） */
let footSyncCount = 0;

function updateFootStatus() {
  const dot = $('foot-dot');
  const txt = $('foot-status-text');
  if (!dot || !txt) return;
  if (footSyncCount > 0) {
    dot.className = 'foot-dot sync';
    txt.textContent = '正在同步…';
    return;
  }
  if (!hasKey()) {
    dot.className = 'foot-dot off';
    txt.textContent = '未配置模型';
    return;
  }
  dot.className = 'foot-dot';
  txt.textContent = isGrok() ? '已就绪' : '已就绪 · ' + (state.settings.model || '自定义模型');
}

function syncProviderUI() {
  const grok = $('in-preset').value === 'xgrok';
  $('api-fields').classList.toggle('hidden', grok);
  $('xgrok-note').classList.toggle('hidden', !grok);
}

function fillSettingsForm() {
  const s = state.settings || DEFAULT_SETTINGS;
  $('in-base').value = s.baseUrl || '';
  $('in-key').value = s.apiKey || '';
  $('in-model').value = s.model || '';
  let matched = 'custom';
  if (s.provider === 'xgrok') {
    matched = 'xgrok';
  } else {
    for (const key of Object.keys(PRESETS)) {
      const p = PRESETS[key];
      if (p && p.baseUrl === s.baseUrl) {
        matched = key;
        break;
      }
    }
  }
  $('in-preset').value = matched;
  syncProviderUI();
  syncReplySettingsUI();
}

function readSettingsForm() {
  const preset = $('in-preset').value;
  const grok = preset === 'xgrok';
  return {
    provider: grok ? 'xgrok' : 'openai-compatible',
    baseUrl: grok ? (state.settings && state.settings.baseUrl ? state.settings.baseUrl : 'https://api.deepseek.com/v1') : $('in-base').value.trim().replace(/\/+$/, ''),
    apiKey: $('in-key').value.trim(),
    model: grok ? 'grok-3-latest' : $('in-model').value.trim(),
    rgWindowHours: Number($('rg-window').value) || 24,
    rgBatchLimit: Number($('rg-batch').value) || 5,
    rgAuto: $('rg-auto').checked,
  };
}

function openSettings(message) {
  $('view-settings').classList.remove('hidden');
  $('tabs').classList.add('hidden');
  document.querySelectorAll('#app > section.view').forEach((sec) => {
    if (sec.id !== 'view-settings') sec.classList.add('hidden');
  });
  syncReplySettingsUI();
  $('settings-msg').textContent = message || '';
  $('settings-msg').className = 'msg';
  $('view-settings').scrollTop = 0;
}

function closeSettings() {
  $('view-settings').classList.add('hidden');
  $('tabs').classList.remove('hidden');
  showTabView(state.tab);
}

function showTabView(name) {
  document.querySelectorAll('#app > section.view').forEach((sec) => {
    if (sec.id === 'view-settings') return;
    sec.classList.toggle('hidden', sec.id !== 'tab-' + name);
  });
}

function requestOriginPermission(baseUrl) {
  return new Promise((resolve) => {
    let origin = '';
    try {
      origin = new URL(baseUrl).origin + '/*';
    } catch (e) {
      resolve(false);
      return;
    }
    try {
      chrome.permissions.request({ origins: [origin] }).then(
        (granted) => resolve(Boolean(granted)),
        () => resolve(false)
      );
    } catch (e) {
      resolve(false);
    }
  });
}

async function saveSettings(silent) {
  const form = Object.assign({}, state.settings || {}, readSettingsForm());
  const grok = form.provider === 'xgrok';
  if (!grok && (!form.baseUrl || !form.model)) {
    $('settings-msg').textContent = '接口地址和模型名都要填';
    $('settings-msg').className = 'msg';
    return false;
  }
  if (!grok && form.baseUrl) await requestOriginPermission(form.baseUrl);
  await storageSet({ settings: form });
  state.settings = form;
  updateConnDot();
  if (!silent) {
    $('settings-msg').textContent = '已保存';
    $('settings-msg').className = 'msg ok';
  }
  return true;
}

async function pingModel() {
  const form = Object.assign({}, state.settings || {}, readSettingsForm());
  const grok = form.provider === 'xgrok';
  if (!grok && (!form.baseUrl || !form.apiKey || !form.model)) {
    $('settings-msg').textContent = '接口地址、API Key、模型名都要填';
    $('settings-msg').className = 'msg';
    return;
  }
  if (!grok) await requestOriginPermission(form.baseUrl);
  $('settings-msg').textContent = grok ? '正在通过当前 X 页面测试内置模型…' : '正在测试连接…';
  $('settings-msg').className = 'msg';
  try {
    const r = await sendBg({ type: 'LLM_PING', payload: form });
    if (r && r.ok) {
      $('settings-msg').textContent = grok ? '内置模型可用' : '连接成功，模型可用';
      $('settings-msg').className = 'msg ok';
    } else {
      $('settings-msg').textContent = (r && r.error) || '连接失败';
      $('settings-msg').className = 'msg';
    }
  } catch (e) {
    $('settings-msg').textContent = '连接失败：' + ((e && e.message) || e);
    $('settings-msg').className = 'msg';
  }
}

/* ---------------------------------------------------------------- 后台模型调用 */
async function llm(type, payload) {
  if (!hasKey()) {
    openSettings('先配置模型：可用内置模型或填 API Key');
    throw new Error('还没配置模型');
  }
  const r = await sendBg({ type, payload });
  if (!r || !r.ok) throw new Error((r && r.error) || '模型请求失败');
  return r.data;
}

/* ---------------------------------------------------------------- 页面读取 */
async function activeTab() {
  const [tab] = await tabsQuery({ active: true, currentWindow: true });
  return tab || null;
}

function isXUrl(url) {
  return /^https:\/\/(x|twitter)\.com\//.test(url || '');
}

async function tabGrab(type) {
  const tab = await activeTab();
  if (!tab || !tab.id || !isXUrl(tab.url)) return { ok: false, error: '当前标签页不是 X' };
  try {
    return await tabsSend(tab.id, { type });
  } catch (e) {
    try {
      await executeContent({ target: { tabId: tab.id }, files: ['content.js'] });
      return await tabsSend(tab.id, { type });
    } catch (e2) {
      return { ok: false, error: '读取页面失败，刷新一下 X 页面再试' };
    }
  }
}

/* ---------------------------------------------------------------- 拆解页 */
function renderTweetCard(tweet, message) {
  const author = $('tw-author');
  const meta = $('tw-meta');
  const text = $('tw-text');
  const source = $('tw-source');
  const btn = $('btn-analyze');

  if (!tweet) {
    author.textContent = '@-';
    meta.textContent = '';
    text.textContent = message || '当前页没有可拆解的帖子';
    text.classList.add('muted');
    source.textContent = '';
    btn.disabled = true;
    return;
  }
  const m = tweet.metrics || {};
  author.textContent = '@' + ((tweet.author && tweet.author.handle) || '-');
  meta.textContent = '赞 ' + fmtNum(m.likes) + ' · 转 ' + fmtNum(m.reposts) + ' · 回 ' + fmtNum(m.replies);
  text.textContent = tweet.text;
  text.classList.remove('muted');
  source.textContent = '正文与回复读自当前页面';
  btn.disabled = state.busy;
}

function updateCommentsUI() {
  const comments = (state.tweet && state.tweet.comments) || [];
  $('cm-label').textContent = '带入评论区（' + comments.length + ' 条）';
  $('cm-note').textContent = comments.length ? '拆解会参考这些回复' : '没有抓到回复，只按正文拆解';
  $('chk-comments').disabled = !comments.length;
}

async function grabTweet() {
  const r = await tabGrab('GRAB_TWEET');
  if (r && r.ok) {
    state.tweet = r;
    renderTweetCard(r);
  } else {
    state.tweet = null;
    renderTweetCard(null, (r && r.error) || '当前页不是单条帖子');
  }
  updateCommentsUI();
}

function setBusy(busy) {
  state.busy = busy;
  $('btn-analyze').disabled = busy || !state.tweet;
  $('btn-analyze').textContent = busy ? '拆解中…' : '拆解这条帖';
  $('btn-diag').disabled = busy;
}

function listBlock(title, items, ordered) {
  if (!items || !items.length) return null;
  const block = el('div', 'block');
  block.append(el('h3', '', title));
  const list = el(ordered ? 'ol' : 'ul');
  for (const item of items) list.append(el('li', '', item));
  block.append(list);
  return block;
}

function textBlock(title, value) {
  if (!value) return null;
  const block = el('div', 'block');
  block.append(el('h3', '', title));
  block.append(el('p', '', value));
  return block;
}

function postBlock(label, text) {
  const block = el('div', 'block');
  if (label) block.append(el('div', 'draft-angle', label));
  block.append(el('div', 'post-box', text));
  const actions = el('div', 'post-actions');
  const btn = el('button', 'link-btn', '复制');
  btn.type = 'button';
  btn.addEventListener('click', () => copyText(text, btn));
  actions.append(btn);
  block.append(actions);
  return block;
}

function renderAnalyzeResult(data, opts) {
  const box = $('analyze-result');
  box.replaceChildren();
  box.classList.remove('hidden');
  opts = opts || {};

  if (opts.fromHistory) {
    const banner = el('div', 'banner');
    const who = opts.meta && opts.meta.author ? '@' + opts.meta.author + ' · ' : '';
    banner.append(el('span', '', '历史拆解 · ' + who + fmtTime(opts.meta && opts.meta.time)));
    box.append(banner);
  }

  if (data.title) box.append(el('div', 'res-title', data.title));

  if (data.summary) {
    const block = el('div', 'block verdict');
    block.append(el('h3', '', '总结'));
    block.append(el('p', '', data.summary));
    box.append(block);
  }

  const interp = listBlock('解读', data.interpretation, false);
  if (interp) box.append(interp);

  const ch = data.comment_highlights || {};
  const hasComments = (ch.consensus && ch.consensus.length) || (ch.disagreements && ch.disagreements.length) || ch.mood;
  if (hasComments) {
    const block = el('div', 'block');
    block.append(el('h3', '', '评论区看点'));
    if (ch.mood) block.append(el('p', '', '整体情绪：' + ch.mood));
    if (ch.consensus && ch.consensus.length) {
      block.append(el('div', 'draft-angle', '共识'));
      const ul = el('ul');
      for (const c of ch.consensus) ul.append(el('li', '', c));
      block.append(ul);
    }
    if (ch.disagreements && ch.disagreements.length) {
      block.append(el('div', 'draft-angle', '分歧'));
      const ul = el('ul');
      for (const c of ch.disagreements) ul.append(el('li', '', c));
      block.append(ul);
    }
    box.append(block);
  } else {
    box.append(textBlock('评论区看点', '没有抓到评论区，只按正文分析'));
  }

  if (data.angles && data.angles.length) {
    const block = el('div', 'block');
    block.append(el('h3', '', '创作灵感（切入角度）'));
    for (const a of data.angles) {
      const item = el('div', 'angle-item');
      if (a.angle) item.append(el('div', 'angle-name', a.angle));
      if (a.hook) item.append(el('div', 'angle-hook', a.hook));
      block.append(item);
    }
    box.append(block);
  }

  if (data.drafts && data.drafts.length) {
    const block = el('div', 'block');
    block.append(el('h3', '', '可发草稿'));
    for (const d of data.drafts) {
      const wrap = el('div');
      wrap.style.marginBottom = '10px';
      if (d.angle) wrap.append(el('div', 'draft-angle', d.angle));
      wrap.append(el('div', 'post-box', d.text));
      const actions = el('div', 'post-actions');
      const btn = el('button', 'link-btn', '复制');
      btn.type = 'button';
      btn.addEventListener('click', () => copyText(d.text, btn));
      actions.append(btn);
      wrap.append(actions);
      block.append(wrap);
    }
    box.append(block);
  }

  if (!opts.fromHistory) {
    const foot = el('div', 'footer-row');
    foot.append(el('span', '', '已存入拆解历史'));
    box.append(foot);
  }
}

async function runAnalyze() {
  if (state.busy) return;
  if (!state.tweet) return;
  if (!hasKey()) {
    openSettings('先配置模型 API Key');
    return;
  }
  setBusy(true);
  setStatus('analyze-status', '正在拆解（约 15–40 秒）…', '');
  try {
    const tweet = state.tweet;
    const payload = {
      tweet: {
        url: tweet.url,
        author: tweet.author,
        text: tweet.text,
        created_at: tweet.created_at,
        metrics: tweet.metrics,
        comments: $('chk-comments').checked ? tweet.comments : [],
      },
    };
    const data = await llm('LLM_ANALYZE_TWEET', payload);
    renderAnalyzeResult(data, { fromHistory: false });
    setStatus('analyze-status', '拆解完成，已存入历史', 'ok');
    const entry = {
      id: Date.now(),
      url: tweet.url,
      author: tweet.author,
      text: String(tweet.text || '').slice(0, 1200),
      title: data.title || String(tweet.text || '').slice(0, 30),
      result: data,
      created_at: new Date().toISOString(),
    };
    state.analyses.unshift(entry);
    state.analyses = state.analyses.slice(0, 30);
    await storageSet({ analyses: state.analyses });
    renderHistory();
    renderUsage();
  } catch (e) {
    setStatus('analyze-status', (e && e.message) || String(e), 'warn');
  } finally {
    setBusy(false);
  }
}

/* ---------------------------------------------------------------- 历史 */
async function loadAnalyses() {
  const data = await storageGet('analyses');
  state.analyses = Array.isArray(data.analyses) ? data.analyses : [];
}

function renderHistory() {
  const list = $('history-list');
  list.replaceChildren();
  if (!state.analyses.length) {
    list.append(el('div', 'hint empty', '还没有拆解记录'));
    return;
  }
  for (const entry of state.analyses.slice(0, 8)) {
    const item = el('button', 'hist-item');
    item.type = 'button';
    const handle = (entry.author && entry.author.handle) || '-';
    item.append(el('div', 'hist-title', entry.title || '（无标题）'));
    item.append(el('div', 'hist-meta', '@' + handle + ' · ' + fmtTime(entry.created_at)));
    item.addEventListener('click', () => {
      renderAnalyzeResult(entry.result || {}, {
        fromHistory: true,
        meta: { author: handle, url: entry.url, time: entry.created_at },
      });
      $('analyze-result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    list.append(item);
  }
}

/* ---------------------------------------------------------------- 热点页 */
function renderTrends() {
  const list = $('trend-list');
  list.replaceChildren();
  if (!state.trends.length) {
    list.append(el('div', 'hint empty', '当前页没读到趋势。去 X 探索页（趋势标签）再点「读取当前页热点」'));
    return;
  }
  state.trends.forEach((t, i) => {
    const item = el('button', 'trend-item');
    item.type = 'button';
    item.dataset.name = t.name;
    item.append(el('span', 'trend-rank', String(i + 1)));
    const body = el('span', 'trend-body');
    body.append(el('div', 'trend-name', t.name));
    const meta = [t.category, t.posts ? fmtNum(t.posts) + ' 讨论' : ''].filter(Boolean).join(' · ');
    if (meta) body.append(el('div', 'trend-meta', meta));
    item.append(body);
    item.addEventListener('click', () => generateTrendIdea({ kind: 'trend', ...t }, item));
    list.append(item);
  });
}

function renderTimeline() {
  const list = $('timeline-list');
  list.replaceChildren();
  const onlyRel = $('chk-relevant').checked;
  const ranked = R.rankRadar(state.radarPool, state.creatorProfile, { onlyRelevant: onlyRel, now: Date.now() }).slice(0, 12);
  $('radar-hint').textContent = state.creatorProfile
    ? '24h 热帖池 ' + state.radarPool.length + ' 条 · 已按你的领域标「相关」' + (onlyRel ? '（已过滤）' : '')
    : '24h 热帖池 ' + state.radarPool.length + ' 条 · 在「我的」刷新一次，就能按你的领域标出「相关」热帖';

  if (!ranked.length) {
    list.append(
      el(
        'div',
        'hint empty',
        onlyRel
          ? '热帖池里暂时没有与你相关的内容，取消勾选看全部'
          : '还没读到帖子。在首页时间线或探索页再点「读取当前页热点」'
      )
    );
    return;
  }
  for (const t of ranked) {
    const item = el('button', 'tl-item');
    item.type = 'button';
    const r = t.radar || {};
    const badges = el('div', 'radar-badges');
    badges.append(el('span', 'badge badge-score', '热度 ' + (r.score || 0)));
    if (r.tier && R.TIER_LABEL[r.tier]) badges.append(el('span', 'badge badge-' + r.tier, R.TIER_LABEL[r.tier]));
    if (r.velocity) badges.append(el('span', 'badge badge-vel', R.formatVelocity(r.velocity)));
    if (t.relevance && t.relevance.isHighMatch) {
      const terms = (t.relevance.matchedTerms || []).slice(0, 2).join(' ');
      badges.append(el('span', 'badge badge-rel', '相关' + (terms ? ' · ' + terms : '')));
    }
    item.append(badges);
    item.append(el('div', 'tl-text', t.text));
    const handle = (t.author && t.author.handle) || '-';
    const m = t.metrics || {};
    item.append(
      el(
        'div',
        'tl-meta',
        '@' + handle +
          ' · 赞 ' + fmtNum(m.likes) +
          ' · 转 ' + fmtNum(m.reposts) +
          ' · 回 ' + fmtNum(m.replies) +
          (m.views ? ' · 看 ' + fmtNum(m.views) : '')
      )
    );
    item.addEventListener('click', () => generateTrendIdea({ kind: 'tweet', ...t }, item));
    list.append(item);
  }
}

function renderIdea(container, topic, data, opts) {
  opts = opts || {};
  container.replaceChildren();
  container.classList.remove('hidden');

  const banner = el('div', 'banner');
  const srcText = opts.source === 'tweet' ? '热帖灵感' : opts.source === 'trend' ? '趋势灵感' : '创作灵感';
  banner.append(el('span', '', srcText + (opts.time ? ' · ' + fmtTime(opts.time) : '')));
  if (opts.fromLibrary && opts.id) {
    const del = el('button', 'link-btn', '删除');
    del.type = 'button';
    del.addEventListener('click', async () => {
      await deleteInspiration(opts.id);
      container.classList.add('hidden');
    });
    banner.append(del);
  }
  container.append(banner);

  if (topic) container.append(el('div', 'res-title', topic));

  if (data.why_hot) {
    const block = el('div', 'block verdict');
    block.append(el('h3', '', '为什么火'));
    block.append(el('p', '', data.why_hot));
    container.append(block);
  }
  if (data.fit) container.append(textBlock('值不值得写', data.fit));

  if (data.angles && data.angles.length) {
    const block = el('div', 'block');
    block.append(el('h3', '', '创作角度'));
    for (const a of data.angles) {
      const item = el('div', 'angle-item');
      if (a.angle) item.append(el('div', 'angle-name', a.angle));
      if (a.hook) item.append(el('div', 'angle-hook', a.hook));
      if (a.outline && a.outline.length) {
        const ul = el('ul', 'angle-outline');
        for (const o of a.outline) ul.append(el('li', '', o));
        item.append(ul);
      }
      block.append(item);
    }
    container.append(block);
  }

  if (data.sample_post) {
    const block = el('div', 'block');
    block.append(el('h3', '', '可直接发的草稿'));
    block.append(el('div', 'post-box', data.sample_post));
    const actions = el('div', 'post-actions');
    const btn = el('button', 'link-btn', '复制');
    btn.type = 'button';
    btn.addEventListener('click', () => copyText(data.sample_post, btn));
    actions.append(btn);
    block.append(actions);
    if (data.tags && data.tags.length) {
      const tags = el('div', 'tags');
      for (const t of data.tags) tags.append(el('span', 'tag', '#' + t));
      block.append(tags);
    }
    container.append(block);
  }
}

async function generateTrendIdea(item, itemNode) {
  if (state.busy) return;
  if (!hasKey()) {
    openSettings('先配置模型 API Key');
    return;
  }
  state.busy = true;
  document.querySelectorAll('.trend-item.selected, .tl-item.selected').forEach((n) => n.classList.remove('selected'));
  if (itemNode) itemNode.classList.add('selected');
  const label = item.kind === 'tweet' ? '这条热帖' : '「' + item.name + '」';
  setStatus('hot-status', '正在为' + label + '生成创作灵感…', '');
  try {
    const trend =
      item.kind === 'tweet'
        ? {
            kind: 'tweet',
            handle: item.author && item.author.handle,
            text: item.text,
            likes: item.metrics && item.metrics.likes,
            reposts: item.metrics && item.metrics.reposts,
            replies: item.metrics && item.metrics.replies,
          }
        : { kind: 'trend', name: item.name, category: item.category, posts: item.posts };
    const data = await llm('LLM_TREND_IDEA', { trend });
    const topic =
      item.kind === 'tweet'
        ? '热帖：' + (item.author && item.author.handle ? '@' + item.author.handle + '：' : '') + String(item.text || '').slice(0, 36)
        : item.name;
    renderIdea($('hot-result'), topic, data, { source: item.kind === 'tweet' ? 'tweet' : 'trend', time: new Date().toISOString() });
    setStatus('hot-status', '已生成并存入灵感库', 'ok');
    $('hot-result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const entry = {
      id: Date.now(),
      source: item.kind === 'tweet' ? 'tweet' : 'trend',
      topic,
      data,
      created_at: new Date().toISOString(),
    };
    state.inspirations.unshift(entry);
    state.inspirations = state.inspirations.slice(0, 50);
    await storageSet({ inspirations: state.inspirations });
    renderIdeasList();
    renderUsage();
  } catch (e) {
    setStatus('hot-status', (e && e.message) || String(e), 'warn');
  } finally {
    state.busy = false;
  }
}

async function grabHot() {
  const trendsRes = await tabGrab('GRAB_TRENDS');
  const tlRes = await tabGrab('GRAB_TIMELINE');
  state.trends = (trendsRes && trendsRes.ok && trendsRes.trends) || [];
  const tweets = (tlRes && tlRes.ok && tlRes.tweets) || [];

  // 自己的帖子不进热帖池
  const myHandle = (state.page.myHandle || '').toLowerCase();
  const incoming = tweets.filter((t) => {
    const h = ((t.author && t.author.handle) || '').toLowerCase();
    return !(myHandle && h === myHandle);
  });
  state.radarPool = R.mergePool(state.radarPool, incoming, Date.now());
  await storageSet({ radarPool: state.radarPool });

  renderTrends();
  renderTimeline();
  if (!state.trends.length && !state.radarPool.length) {
    setStatus('hot-status', '当前页没读到趋势或帖子。去 X 探索页或首页时间线再点「读取当前页热点」', 'warn');
  } else {
    setStatus('hot-status', '趋势 ' + state.trends.length + ' 条 · 本页帖子 ' + tweets.length + ' 条 · 热帖池 ' + state.radarPool.length + ' 条', '');
  }
}

async function loadRadar() {
  const data = await storageGet(['radarPool', 'myPosts']);
  state.radarPool = R.mergePool(Array.isArray(data.radarPool) ? data.radarPool : [], [], Date.now());
  state.myPosts = Array.isArray(data.myPosts) ? data.myPosts : [];
  state.creatorProfile = R.extractProfile(state.myPosts);
}

/* ---------------------------------------------------------------- 灵感库 */
async function loadInspirations() {
  const data = await storageGet('inspirations');
  state.inspirations = Array.isArray(data.inspirations) ? data.inspirations : [];
}

function renderIdeasList() {
  const list = $('ideas-list');
  list.replaceChildren();
  $('ideas-count').textContent = state.inspirations.length ? state.inspirations.length + ' 条' : '';
  if (!state.inspirations.length) {
    list.append(el('div', 'hint empty', '还没有灵感。在「拆解」或「热点」里生成后会存到这里'));
    return;
  }
  for (const entry of state.inspirations) {
    const item = el('button', 'hist-item');
    item.type = 'button';
    item.append(el('div', 'hist-title', entry.topic || '（无标题）'));
    item.append(
      el('div', 'hist-meta', (entry.source === 'tweet' ? '热帖' : '趋势') + ' · ' + fmtTime(entry.created_at))
    );
    item.addEventListener('click', () => {
      renderIdea($('idea-detail'), entry.topic, entry.data || {}, {
        fromLibrary: true,
        id: entry.id,
        source: entry.source,
        time: entry.created_at,
      });
      $('idea-detail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    list.append(item);
  }
}

async function deleteInspiration(id) {
  state.inspirations = state.inspirations.filter((e) => e.id !== id);
  await storageSet({ inspirations: state.inspirations });
  renderIdeasList();
  renderUsage();
}

async function refreshIdeas() {
  await loadInspirations();
  renderIdeasList();
}

/* ---------------------------------------------------------------- 我的数据 */
function tweetScore(t) {
  const m = t.metrics || {};
  return (m.likes || 0) + (m.reposts || 0) * 2 + (m.replies || 0) * 2;
}

function renderAvatar(p) {
  const img = $('pf-avatar');
  const fb = $('pf-avatar-fallback');
  if (!img || !fb) return;
  const initial = String((p && (p.name || p.handle)) || 'X').trim().slice(0, 1).toUpperCase() || 'X';
  fb.textContent = initial;
  const showFallback = () => {
    img.classList.add('hidden');
    fb.classList.remove('hidden');
  };
  if (p && p.avatar) {
    img.onerror = showFallback;
    img.src = p.avatar;
    img.classList.remove('hidden');
    fb.classList.add('hidden');
  } else {
    showFallback();
  }
}

function updateHeaderAccount() {
  const box = $('hdr-account');
  if (!box) return;
  const me = state.page.me || {};
  const p = state.profile && state.profile.isSelf ? state.profile : null;
  const handle = (p && p.handle) || me.handle || state.page.myHandle || '';
  const avatar = (p && p.avatar) || me.avatar || '';
  if (!handle) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  $('hdr-handle').textContent = '@' + handle;
  const img = $('hdr-avatar');
  if (avatar) {
    img.src = avatar;
    img.classList.remove('hidden');
  } else {
    img.classList.add('hidden');
  }
}

function renderProfile(p) {
  $('pf-name').textContent = p.name || p.handle || '-';
  $('pf-handle').textContent = '@' + (p.handle || '-') + (p.isSelf ? '' : '（不是你的账号）');
  $('pf-bio').textContent = [p.bio, p.location, p.joined].filter(Boolean).join(' · ');
  renderAvatar(p);
  updateHeaderAccount();

  const tweets = p.tweets || [];
  const sum = (k) => tweets.reduce((acc, t) => acc + ((t.metrics && t.metrics[k]) || 0), 0);
  const scores = tweets.map(tweetScore);
  const avgScore = tweets.length ? Math.round(scores.reduce((a, b) => a + b, 0) / tweets.length) : 0;
  const maxLikes = tweets.reduce((mx, t) => Math.max(mx, (t.metrics && t.metrics.likes) || 0), 0);

  const stats = [
    ['粉丝', fmtNum(p.followers)],
    ['关注', fmtNum(p.following)],
    ['抓取帖子', String(tweets.length)],
    ['平均互动', fmtNum(avgScore)],
    ['最高赞', fmtNum(maxLikes)],
    ['总转推', fmtNum(sum('reposts'))],
  ];
  const grid = $('pf-stats');
  grid.replaceChildren();
  for (const [label, value] of stats) {
    const cell = el('div', 'stat');
    cell.append(el('span', 'stat-label', label));
    cell.append(el('span', 'stat-num', value));
    grid.append(cell);
  }

  // 互动最高的帖子
  const topBox = $('top-tweets');
  topBox.replaceChildren();
  const top = tweets
    .map((t, i) => ({ t, score: scores[i] }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (!top.length) {
    topBox.append(el('div', 'hint empty', '没读到帖子数据'));
  } else {
    top.forEach(({ t }, idx) => {
      const m = t.metrics || {};
      const item = el('button', 'tl-item');
      item.type = 'button';
      item.append(el('div', 'tl-text', '#' + (idx + 1) + ' ' + t.text));
      item.append(
        el(
          'div',
          'tl-meta',
          '赞 ' + fmtNum(m.likes) + ' · 转 ' + fmtNum(m.reposts) + ' · 回 ' + fmtNum(m.replies) + (m.views ? ' · 看 ' + fmtNum(m.views) : '')
        )
      );
      if (t.url) {
        item.addEventListener('click', () => tabsCreate({ url: t.url }));
      }
      topBox.append(item);
    });
  }

  // 最近帖子
  const recentBox = $('recent-tweets');
  recentBox.replaceChildren();
  if (!tweets.length) {
    recentBox.append(el('div', 'hint empty', '没读到帖子数据'));
  } else {
    for (const t of tweets.slice(0, 8)) {
      const m = t.metrics || {};
      const row = el('div', 'tl-item');
      row.append(el('div', 'tl-text', t.text));
      row.append(
        el(
          'div',
          'tl-meta',
          (t.created_at ? fmtTime(t.created_at) + ' · ' : '') +
            '赞 ' + fmtNum(m.likes) + ' · 转 ' + fmtNum(m.reposts) + ' · 回 ' + fmtNum(m.replies) + (m.views ? ' · 看 ' + fmtNum(m.views) : '')
        )
      );
      recentBox.append(row);
    }
  }
}

async function loadCachedProfile() {
  try {
    const data = await storageGet('myProfile');
    if (data && data.myProfile && data.myProfile.handle) {
      state.profile = data.myProfile;
      return data.myProfile;
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

function showCachedProfile(p) {
  $('mine-empty').classList.add('hidden');
  $('mine-content').classList.remove('hidden');
  renderProfile(p);
}

// 借任意已登录 X 页面的会话读自己的数据，不需要打开个人主页
const PROFILE_TTL_MS = 10 * 60 * 1000; // 10 分钟内的缓存视为新鲜，不重复请求
let mineSyncPromise = null;
let mineAutoTimer = null;

async function fetchProfileViaApi() {
  try {
    return await sendBg({
      type: 'FETCH_MY_PROFILE',
      payload: { screenName: state.page.myHandle || '' },
    });
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function profileSyncLabel(p) {
  const ts = p && p.fetchedAt;
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (x) => String(x).padStart(2, '0');
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return (sameDay ? '' : pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ') + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function setMineBusy(busy) {
  const grab = $('btn-mine-grab');
  if (grab) {
    if (!grab.dataset.label) grab.dataset.label = grab.textContent;
    grab.textContent = busy ? '刷新中…' : grab.dataset.label;
    grab.disabled = Boolean(busy);
  }
  const go = $('btn-go-me');
  if (go) {
    if (!go.dataset.label) go.dataset.label = go.textContent;
    go.textContent = busy ? '读取中…' : go.dataset.label;
    go.disabled = Boolean(busy);
  }
}

async function refreshMineView(opts) {
  const o = opts || {};
  const cached = await loadCachedProfile();
  if (cached) {
    showCachedProfile(cached);
    const age = cached.fetchedAt ? Date.now() - cached.fetchedAt : Infinity;
    if (!o.force && age < PROFILE_TTL_MS) {
      const label = profileSyncLabel(cached);
      if (label && !o.quiet) setStatus('mine-status', '已同步 · ' + label, '');
      updateHeaderAccount();
      return;
    }
  }
  // 任意 X 页面都能刷新；接口不可用时再按「当前是否主页」回退 DOM
  await grabMine({ auto: Boolean(cached) && !o.force, quiet: o.quiet, force: o.force });
  updateHeaderAccount();
}

async function grabMine(opts) {
  const o = opts || {};
  if (mineSyncPromise) {
    if (o.manual) setStatus('mine-status', '正在同步账号数据，请稍候…', '');
    return mineSyncPromise;
  }
  mineSyncPromise = (async () => {
    const hadCache = Boolean(state.profile && state.profile.handle);
    setMineBusy(true);
    if (o.manual || !hadCache) setStatus('mine-status', '正在读取账号数据…', '');
    else if (!o.quiet) setStatus('mine-status', '正在同步最新数据…', '');
    try {
      // 1) 优先走 X 会话接口（首页 / 探索 / 帖子页 / 通知页都可以）
      let r = await fetchProfileViaApi();
      let viaApi = Boolean(r && r.ok && r.handle);

      // 2) 接口失败时，回退到当前页 DOM（仅在个人主页能拿到数据）
      if (!viaApi) {
        if (state.page.kind === 'profile') {
          r = await tabGrab('GRAB_PROFILE');
          viaApi = Boolean(r && r.ok && r.handle);
        }
      }

      if (!viaApi) {
        const why = (r && r.error) || '没读到账号数据';
        if (state.profile && state.profile.handle) {
          showCachedProfile(state.profile);
          const label = profileSyncLabel(state.profile);
          if (o.auto && !o.manual) {
            // 自动同步失败不刷长错误，安静保留缓存
            setStatus('mine-status', '自动同步失败' + (label ? '，仍显示 ' + label + ' 的数据' : '，显示的是上次读取的内容'), '');
          } else {
            setStatus(
              'mine-status',
              '同步失败：' + why + (label ? '（显示 ' + label + ' 上次同步的内容）' : '（显示的是上次读取的内容）'),
              'warn'
            );
          }
        } else {
          state.profile = null;
          $('mine-content').classList.add('hidden');
          $('mine-empty').classList.remove('hidden');
          setStatus('mine-status', why, 'warn');
        }
        return;
      }

      r.fetchedAt = Date.now();
      state.profile = r;
      $('mine-empty').classList.add('hidden');
      $('mine-content').classList.remove('hidden');
      renderProfile(r);
      let note = '';
      let noteKind = '';
      if (!r.isSelf) {
        note = '这不是你的账号主页，只能看数据，不会保存为「我的」';
        noteKind = 'warn';
      } else if (r.tweetsError) {
        note = '资料已更新，但帖子列表没读到：' + r.tweetsError + '。稍后会自动重试，也可以点「刷新」。';
        noteKind = 'warn';
      } else {
        note = (o.auto && !o.manual ? '已自动同步 · ' : '已刷新 · ') + profileSyncLabel(r);
      }
      setStatus('mine-status', note, noteKind);

      if (r.isSelf) {
        await storageSet({ myProfile: r });
        if (Array.isArray(r.tweets) && r.tweets.length) {
          state.myPosts = r.tweets.slice(0, 60).map((t) => ({
            text: t.text,
            created_at: t.created_at,
            url: t.url,
            metrics: t.metrics,
          }));
          state.creatorProfile = R.extractProfile(state.myPosts);
          await storageSet({ myPosts: state.myPosts });
          if (state.tab === 'hot') renderTimeline();
        }
      }
    } catch (e) {
      if (state.profile && state.profile.handle) {
        showCachedProfile(state.profile);
        setStatus('mine-status', '同步失败：' + ((e && e.message) || e) + '（显示上次同步的内容）', 'warn');
      } else {
        setStatus('mine-status', '读取账号数据失败：' + ((e && e.message) || e), 'warn');
      }
    } finally {
      setMineBusy(false);
      mineSyncPromise = null;
    }
  })();
  return mineSyncPromise;
}

// 面板开着时每分钟检查一次：缓存超过 10 分钟就自动同步；后台也有 15 分钟一次的定时同步
function startMineAutoSync() {
  if (mineAutoTimer) clearInterval(mineAutoTimer);
  const tick = () => {
    if (state.tab !== 'mine' || mineSyncPromise) return;
    const p = state.profile;
    if (!p || !p.handle) return;
    const age = p.fetchedAt ? Date.now() - p.fetchedAt : Infinity;
    if (age >= PROFILE_TTL_MS) grabMine({ auto: true, quiet: true });
  };
  mineAutoTimer = setInterval(tick, 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') tick();
  });
}

async function runDiagnose() {
  if (state.busy || !state.profile) return;
  if (!hasKey()) {
    openSettings('先配置模型：可用内置模型或填 API Key');
    return;
  }
  const p = state.profile;
  if (!p.tweets || !p.tweets.length) {
    setStatus('mine-status', '没读到近期帖子数据，点「刷新」重试；仍失败可打开主页滚动后再刷新', 'warn');
    return;
  }
  setBusy(true);
  setStatus('mine-status', '正在分析近期数据（约 15–40 秒）…', '');
  try {
    const data = await llm('LLM_PROFILE_DIAGNOSE', {
      profile: {
        handle: p.handle,
        name: p.name,
        followers: p.followers,
        following: p.following,
        bio: p.bio,
        joined: p.joined,
        tweets: p.tweets.slice(0, 30).map((t) => ({
          text: t.text,
          created_at: t.created_at,
          metrics: t.metrics,
        })),
      },
    });
    renderDiagnose(data);
    setStatus('mine-status', '诊断完成', 'ok');
    $('diag-result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    setStatus('mine-status', (e && e.message) || String(e), 'warn');
  } finally {
    setBusy(false);
  }
}

function renderDiagnose(data) {
  const box = $('diag-result');
  box.replaceChildren();
  box.classList.remove('hidden');
  if (data.overview) {
    const block = el('div', 'block verdict');
    block.append(el('h3', '', '整体表现'));
    block.append(el('p', '', data.overview));
    box.append(block);
  }
  const patterns = listBlock('数据里的规律', data.patterns, false);
  if (patterns) box.append(patterns);
  if (data.best_post) box.append(textBlock('表现最好的一条', data.best_post));
  const suggestions = listBlock('改进建议', data.suggestions, true);
  if (suggestions) box.append(suggestions);
  const ideas = listBlock('下次发帖选题', data.next_ideas, false);
  if (ideas) box.append(ideas);
}

function renderUsage() {
  $('usage-line').textContent =
    '本机统计：拆解 ' + state.analyses.length + ' 次 · 灵感 ' + state.inspirations.length + ' 条（只存在本机浏览器）';
}

/* ---------------------------------------------------------------- 回复巡检 */
function pendingReplies(rg) {
  if (!rg) return 0;
  if (RG && typeof RG.pendingCount === 'function') return RG.pendingCount(rg);
  return (rg.items || []).filter((it) => it && it.decision === 'reply' && !it.status).length;
}

function updateReplyBadge() {
  const n = pendingReplies(state.replyGuard);
  const b = $('reply-badge');
  if (!b) return;
  b.textContent = n > 9 ? '9+' : String(n);
  b.classList.toggle('hidden', n <= 0);
}

function syncReplySettingsUI() {
  const s = state.settings || {};
  if ($('rg-window')) $('rg-window').value = String(s.rgWindowHours || 24);
  if ($('rg-batch')) $('rg-batch').value = String(s.rgBatchLimit || 5);
  if ($('rg-auto')) $('rg-auto').checked = s.rgAuto !== false;
}

async function saveReplySettings() {
  const merged = Object.assign({}, state.settings || {}, {
    rgWindowHours: Number($('rg-window').value) || 24,
    rgBatchLimit: Number($('rg-batch').value) || 5,
    rgAuto: $('rg-auto').checked,
  });
  state.settings = merged;
  await storageSet({ settings: merged });
}

async function loadReplyGuard() {
  try {
    const r = await sendBg({ type: 'RG_GET' });
    if (r && r.ok && r.data) state.replyGuard = r.data;
  } catch (e) { /* 忽略 */ }
  updateReplyBadge();
  syncReplySettingsUI();
}

function riskLabel(risk) {
  return { bot: '疑似机器人', spam: '广告引流', review: '需人工确认' }[risk] || '';
}

function fmtMs(ms) {
  return ms ? fmtTime(new Date(ms).toISOString()) : '';
}

function renderReply() {
  const rg = state.replyGuard || {};
  const list = $('rg-list');
  if (!list) return;
  list.replaceChildren();

  const stats = rg.lastStats || {};
  const meta = [];
  if (rg.lastScanAt) meta.push('上次巡检 ' + fmtMs(rg.lastScanAt) + (rg.lastTrigger === 'auto' ? '（自动）' : ''));
  if (stats.totalUnreplied) meta.push('未回 ' + stats.totalUnreplied + ' 条');
  if (stats.filteredBlacklistCount) meta.push('黑名单过滤 ' + stats.filteredBlacklistCount + ' 条');
  $('rg-meta').textContent = meta.join(' · ');

  if (rg.lastError) setStatus('rg-status', rg.lastError, 'warn');
  else if (!rg.items || !rg.items.length) setStatus('rg-status', '还没有待处理的回复草稿。点「立即巡检」或等自动巡检。', '');
  else setStatus('rg-status', '共 ' + rg.items.length + ' 条候选，' + pendingReplies(rg) + ' 条草稿待发', '');

  for (const it of rg.items || []) {
    const card = el('div', 'card rg-item' + (it.status && it.status !== 'new' ? ' done' : ''));
    const head = el('div', 'row between');
    head.append(
      el('span', 'author', '@' + it.authorHandle + (it.authorName && it.authorName !== it.authorHandle ? ' · ' + it.authorName : ''))
    );
    const right = el('span', 'rg-head-right');
    if (it.risk && it.risk !== 'none') right.append(el('span', 'badge badge-risk-' + it.risk, riskLabel(it.risk)));
    if (it.status === 'sent') right.append(el('span', 'badge badge-done', '已回复'));
    else if (it.status === 'skipped') right.append(el('span', 'badge badge-done', '已跳过'));
    else if (it.status === 'blacklisted') right.append(el('span', 'badge badge-done', '已拉黑'));
    head.append(right);
    card.append(head);
    if (it.createdAt) card.append(el('div', 'meta', fmtMs(it.createdAt)));
    if (it.parentText) card.append(el('div', 'rg-parent', '原帖：' + String(it.parentText).replace(/\s+/g, ' ').slice(0, 140)));
    card.append(el('div', 'rg-text', it.text));
    let draftEl = null;
    if (it.replyText) {
      card.append(el('div', 'rg-draft-label', '回复草稿（可直接修改）'));
      draftEl = el('div', 'post-box rg-draft-edit', it.replyText);
      draftEl.contentEditable = 'true';
      draftEl.spellcheck = false;
      card.append(draftEl);
    }
    if (it.riskNote) card.append(el('div', 'hint rg-note', it.riskNote));

    const actions = el('div', 'row gap rg-actions');
    if (it.replyText && it.decision === 'reply' && (!it.status || it.status === 'new')) {
      const replyBtn = el('button', 'primary', '直接回复');
      replyBtn.type = 'button';
      replyBtn.addEventListener('click', () => sendReplyFromPanel(it, draftEl ? draftEl.textContent : it.replyText, replyBtn));
      actions.append(replyBtn);
    }
    if (it.replyText) {
      const copyBtn = el('button', '', '复制草稿');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', () => copyText(draftEl ? draftEl.textContent.trim() : it.replyText, copyBtn));
      actions.append(copyBtn);
    }
    const openBtn = el('button', '', '打开原帖');
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => {
      if (it.url) tabsCreate({ url: it.url });
    });
    actions.append(openBtn);
    if (!it.status || it.status === 'new') {
      const sentBtn = el('button', '', '标为已回复');
      sentBtn.type = 'button';
      sentBtn.addEventListener('click', () => rgAction({ action: 'sent', id: it.id }));
      const skipBtn = el('button', '', '跳过');
      skipBtn.type = 'button';
      skipBtn.addEventListener('click', () => rgAction({ action: 'skip', id: it.id }));
      const blockBtn = el('button', '', '拉黑');
      blockBtn.type = 'button';
      blockBtn.addEventListener('click', () => rgAction({ action: 'blacklist', id: it.id }));
      actions.append(sentBtn, skipBtn, blockBtn);
    } else if (it.status === 'sent' || it.status === 'skipped' || it.status === 'blacklisted') {
      const restoreBtn = el('button', 'link-btn', '撤回状态');
      restoreBtn.type = 'button';
      restoreBtn.addEventListener('click', () => rgAction({ action: 'restore', id: it.id }));
      actions.append(restoreBtn);
    }
    card.append(actions);
    list.append(card);
  }

  const bl = $('rg-blacklist');
  bl.replaceChildren();
  const blacklist = rg.blacklist || [];
  if (!blacklist.length) {
    bl.append(el('div', 'hint empty', '黑名单为空。点卡片上的「拉黑」或让 AI 标记机器人后会出现在这里。'));
    return;
  }
  const reasonText = { bot: '机器人', spam: '广告', skip: '不想回' };
  for (const b of blacklist) {
    const row = el('div', 'row between bl-item');
    row.append(el('span', '', '@' + b.handle + (b.reason ? ' · ' + (reasonText[b.reason] || b.reason) : '')));
    const rm = el('button', 'link-btn', '移除');
    rm.type = 'button';
    rm.addEventListener('click', () => rgAction({ action: 'remove-blacklist', handle: b.handle }));
    row.append(rm);
    bl.append(row);
  }
}

async function rgAction(payload) {
  try {
    const r = await sendBg({ type: 'RG_ACTION', payload });
    if (r && r.ok && r.data) {
      state.replyGuard = r.data;
      updateReplyBadge();
      renderReply();
    } else {
      setStatus('rg-status', (r && r.error) || '操作失败', 'warn');
    }
  } catch (e) {
    setStatus('rg-status', String((e && e.message) || e), 'warn');
  }
}

async function runRGScan() {
  const btn = $('btn-rg-scan');
  if (btn.disabled) return;
  btn.disabled = true;
  setStatus(
    'rg-status',
    isGrok() ? '正在读取通知并起草回复（约 20–60 秒）…' : '正在读取通知并起草回复…',
    ''
  );
  try {
    const r = await sendBg({ type: 'RG_SCAN' });
    if (r && r.data) {
      state.replyGuard = r.data;
      renderReply();
      updateReplyBadge();
      if (!r.ok) setStatus('rg-status', r.error || '巡检失败', 'warn');
    } else if (r && !r.ok) {
      setStatus('rg-status', r.error || '巡检失败', 'warn');
    }
  } catch (e) {
    setStatus('rg-status', '巡检失败：' + ((e && e.message) || e), 'warn');
  } finally {
    btn.disabled = false;
  }
}

/* 直接回复：二次确认后经 background 调 X 的 CreateTweet 接口发送 */
async function sendReplyFromPanel(item, text, btn) {
  const clean = String(text || '').trim();
  if (!clean) {
    setStatus('rg-status', '回复内容为空', 'warn');
    return;
  }
  if (btn.dataset.confirm !== '1') {
    btn.dataset.confirm = '1';
    btn.classList.add('confirm');
    btn.textContent = '再点一次确认发送';
    setTimeout(() => {
      if (btn.isConnected && btn.dataset.confirm === '1') {
        delete btn.dataset.confirm;
        btn.classList.remove('confirm');
        btn.textContent = '直接回复';
      }
    }, 3500);
    return;
  }
  delete btn.dataset.confirm;
  btn.classList.remove('confirm');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '发送中…';
  try {
    const res = await sendBg({
      type: 'RG_SEND',
      payload: { id: item.id, tweetId: item.id, text: clean },
    });
    if (res && res.ok) {
      setStatus('rg-status', '已回复 @' + (item.authorHandle || '') + '，已记入回复账本', 'ok');
      if (res.data) state.replyGuard = res.data;
      else await loadReplyGuard();
      renderReply();
      updateReplyBadge();
    } else {
      btn.disabled = false;
      btn.textContent = old;
      setStatus('rg-status', (res && res.error) || '发送失败，请稍后重试', 'warn');
    }
  } catch (e) {
    btn.disabled = false;
    btn.textContent = old;
    setStatus('rg-status', '发送失败：' + ((e && e.message) || e), 'warn');
  }
}

/* ---------------------------------------------------------------- 页面与标签切换 */
async function refreshPage() {
  const info = await tabGrab('PAGE_INFO');
  if (!info || !info.ok) {
    state.page = { url: '', kind: 'other', myHandle: '', me: null };
    if (state.tab === 'analyze') {
      state.tweet = null;
      renderTweetCard(null, '当前标签页不是 X。打开一条帖子（x.com/…/status/…）后再看这里。');
      updateCommentsUI();
    } else if (state.tab === 'mine') {
      await refreshMineView();
    }
    return;
  }
  state.page = { url: info.url, kind: info.kind, myHandle: info.myHandle || '', me: info.me || null };

  if (state.tab === 'analyze') {
    if (info.kind === 'status') {
      await grabTweet();
    } else {
      state.tweet = null;
      const msg =
        info.kind === 'profile'
          ? '当前是主页，不是单条帖子。点开一条帖子再来拆解。'
          : '当前页不是单条帖子。点开一条 X 帖子再来拆解。';
      renderTweetCard(null, msg);
      updateCommentsUI();
    }
  } else if (state.tab === 'hot') {
    await grabHot();
  } else if (state.tab === 'mine') {
    await refreshMineView();
  }
}

async function refreshCurrentTab() {
  footSyncCount++;
  updateFootStatus();
  try {
    if (state.tab === 'ideas') {
      await refreshIdeas();
    } else if (state.tab === 'reply') {
      await loadReplyGuard();
      renderReply();
    } else {
      await refreshPage();
    }
  } finally {
    footSyncCount = Math.max(0, footSyncCount - 1);
    updateFootStatus();
  }
}

function switchTab(name) {
  state.tab = name;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  showTabView(name);
  refreshCurrentTab();
}

/* ---------------------------------------------------------------- 事件与启动 */
function bind() {
  document.querySelectorAll('.tab').forEach((b) => {
    b.addEventListener('click', () => switchTab(b.dataset.tab));
  });

  $('btn-settings').addEventListener('click', () => {
    if ($('view-settings').classList.contains('hidden')) openSettings('');
    else {
      closeSettings();
      refreshCurrentTab();
    }
  });

  $('in-preset').addEventListener('change', () => {
    const p = PRESETS[$('in-preset').value];
    if (p) {
      $('in-base').value = p.baseUrl;
      $('in-model').value = p.model;
    }
    syncProviderUI();
  });

  $('btn-save').addEventListener('click', async () => {
    const ok = await saveSettings(false);
    if (ok) {
      setTimeout(() => {
        if (!$('view-settings').classList.contains('hidden')) {
          closeSettings();
          refreshCurrentTab();
        }
      }, 600);
    }
  });
  $('btn-ping').addEventListener('click', pingModel);

  $('btn-grab').addEventListener('click', grabTweet);
  $('btn-analyze').addEventListener('click', runAnalyze);
  $('btn-history').addEventListener('click', async () => {
    await loadAnalyses();
    renderHistory();
  });

  $('btn-hot-grab').addEventListener('click', grabHot);
  $('chk-relevant').addEventListener('change', renderTimeline);
  $('btn-go-explore').addEventListener('click', async () => {
    const tab = await activeTab();
    if (tab && tab.id) tabsUpdate(tab.id, { url: 'https://x.com/explore/tabs/trending' });
  });

  $('btn-mine-grab').addEventListener('click', () => grabMine({ manual: true }));
  $('btn-diag').addEventListener('click', runDiagnose);
  $('btn-go-me').addEventListener('click', async () => {
    // 任意 X 页面直接读，无需跳主页；缓存也能在失败时兜底
    await grabMine({ manual: true });
  });

  const openExternal = (id, url) => {
    const el = $(id);
    if (el) el.addEventListener('click', () => tabsCreate({ url }));
  };
  openExternal('foot-repo', REPO_URL);
  openExternal('foot-star', STAR_URL);

  // 关注作者：优先在当前登录会话里一键关注；失败（未登录/接口变动）再打开作者主页兜底
  const authorBtn = $('foot-author');
  if (authorBtn) {
    authorBtn.title = '在 X 上关注 @FrankRenx';
    authorBtn.addEventListener('click', async () => {
      const old = authorBtn.textContent;
      authorBtn.disabled = true;
      authorBtn.textContent = '关注中…';
      let followed = false;
      let err = '';
      try {
        const r = await sendBg({ type: 'FOLLOW_AUTHOR', payload: { screenName: 'FrankRenx' } });
        if (r && r.ok && r.data && r.data.ok) {
          followed = true;
          authorBtn.textContent = r.data.already ? '已关注 ✓' : '已关注 ✓';
          authorBtn.title = '已关注 @FrankRenx';
        } else {
          err = (r && (r.error || (r.data && r.data.error))) || '';
        }
      } catch (e) {
        err = String((e && e.message) || e);
      }
      authorBtn.disabled = false;
      if (followed) {
        setTimeout(() => { authorBtn.textContent = old; }, 2600);
        return;
      }
      // 兜底：打开作者主页手动关注，并短暂提示
      authorBtn.textContent = '未关注 · 打开主页';
      setTimeout(() => { authorBtn.textContent = old; }, 2600);
      tabsCreate({ url: AUTHOR_URL });
    });
  }

  $('btn-rg-scan').addEventListener('click', runRGScan);
  $('btn-rg-open').addEventListener('click', () => {
    tabsCreate({ url: 'https://x.com/notifications' });
  });
  $('btn-rg-settings').addEventListener('click', () => openSettings(''));
  $('btn-settings-back').addEventListener('click', () => {
    closeSettings();
    refreshCurrentTab();
  });
  $('btn-close').addEventListener('click', () => {
    if (IN_PAGE && window.parent !== window) {
      window.parent.postMessage({ source: 'xinsight-panel', type: 'close' }, '*');
    } else {
      window.close();
    }
  });
  if (IN_PAGE) {
    window.addEventListener('message', (ev) => {
      if (!ev.data || ev.data.source !== 'xinsight-host') return;
      if (ev.data.type === 'opened') {
        loadReplyGuard().then(renderReply).catch(() => {});
        refreshCurrentTab();
      } else if (ev.data.type === 'open-tab') {
        switchTab(ev.data.tab || 'reply');
      }
    });
  }
  try {
    if (extensionAlive() && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area && area !== 'local') return;
        if (changes.replyGuard && changes.replyGuard.newValue) {
          state.replyGuard = changes.replyGuard.newValue;
          updateReplyBadge();
          if (state.tab === 'reply') renderReply();
        }
        // 后台定时同步写回了更新的「我的」数据：面板开着时即时刷新
        if (changes.myProfile && changes.myProfile.newValue && changes.myProfile.newValue.handle) {
          const np = changes.myProfile.newValue;
          const curTs = (state.profile && state.profile.fetchedAt) || 0;
          if ((np.fetchedAt || 0) > curTs) {
            state.profile = np;
            if (state.tab === 'mine') {
              showCachedProfile(np);
              const label = profileSyncLabel(np);
              if (label) setStatus('mine-status', '已自动同步 · ' + label, '');
            }
            updateHeaderAccount();
          }
        }
        if (changes.myPosts && Array.isArray(changes.myPosts.newValue)) {
          state.myPosts = changes.myPosts.newValue;
          state.creatorProfile = R.extractProfile(state.myPosts);
          if (state.tab === 'hot') renderTimeline();
        }
      });
    }

    let timer = null;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if ($('view-settings') && $('view-settings').classList.contains('hidden')) refreshPage();
      }, 700);
    };
    if (extensionAlive() && chrome.tabs && chrome.tabs.onActivated) chrome.tabs.onActivated.addListener(schedule);
    if (extensionAlive() && chrome.tabs && chrome.tabs.onUpdated) {
      chrome.tabs.onUpdated.addListener((tabId, info) => {
        if (info.status === 'complete' || info.url) schedule();
      });
    }
  } catch (e) {
    if (isContextError(e)) showStaleNotice();
    else throw e;
  }
}

async function init() {
  if (IN_PAGE) document.body.classList.add('inpage');
  await loadSettings();
  await loadRadar();
  bind();
  await loadAnalyses();
  await loadInspirations();
  await loadReplyGuard();
  renderHistory();
  renderIdeasList();
  renderUsage();
  if (IN_PAGE) $('btn-close').classList.remove('hidden');
  state.tab = 'mine';
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'mine'));
  showTabView('mine');
  await refreshCurrentTab();
  startMineAutoSync();
  if (!hasKey()) openSettings('');
  if (IN_PAGE && window.parent !== window) {
    try {
      window.parent.postMessage({ source: 'xinsight-panel', type: 'ready' }, '*');
    } catch (e) { /* 忽略 */ }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  init().catch((e) => {
    if (isContextError(e)) showStaleNotice();
    else console.error(e);
  });
});
