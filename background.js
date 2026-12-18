/* X 灵感雷达 · 后台 Service Worker
 *
 * 负责：
 * 1. 点击工具栏图标打开侧边栏
 * 2. 所有模型调用：默认内置模型（借已登录的 x.com 页面走页面脚本）或 OpenAI 兼容接口（自带 Key）
 * 3. 组装提示词、解析并规整模型返回的 JSON
 * 4. 评论区巡检：定时/手动读取通知、筛未回复候选、批量草拟回复、维护角标
 */

const DEFAULT_SETTINGS = {
  provider: 'xgrok',
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  rgWindowHours: 24,
  rgBatchLimit: 5,
  rgAuto: true,
};

/* ---------------------------------------------------------------- 侧边栏 */
const IS_EXTENSION = typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.id);

let RG = null;
if (typeof importScripts === 'function') {
  try {
    importScripts('reply-guard.js');
    RG = self.XReplyGuard || null;
  } catch (e) { /* 下面还有 Node 兜底 */ }
}
if (!RG && typeof require === 'function') {
  try {
    RG = require('./reply-guard.js');
  } catch (e) { /* 忽略 */ }
}

/* ---------------------------------------------------------------- 页内面板开关 */
async function togglePanelOnTab(tab) {
  if (!tab || !tab.id) return;
  const url = tab.url || '';
  if (!/^https:\/\/(x|twitter)\.com\//.test(url)) return;
  let res = await sendToTab(tab.id, { type: 'TOGGLE_PANEL' });
  if (res && res.ok) return;
  // 标签页里没有 content script（比如扩展刚重载），补注入后再切一次
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' });
  } catch (e) { /* 忽略 */ }
}

/* ---------------------------------------------------------------- 模型调用 */
async function getSettings() {
  const data = await chrome.storage.local.get('settings');
  const stored = data && data.settings ? data.settings : null;
  const merged = Object.assign({}, DEFAULT_SETTINGS, stored || {});
  // 旧版本只存了 baseUrl/apiKey/model，没有 provider：填过 Key 的继续走自定义接口，否则默认内置模型
  if (!stored || !stored.provider) merged.provider = stored && stored.apiKey ? 'openai-compatible' : 'xgrok';
  return merged;
}

function flattenMessages(messages) {
  const sys = [];
  const rest = [];
  for (const m of messages || []) {
    if (!m || !m.content) continue;
    if (m.role === 'system') sys.push(String(m.content));
    else rest.push(String(m.content));
  }
  if (sys.length && rest.length) return sys.join('\n\n') + '\n\n---\n\n' + rest.join('\n\n');
  return sys.concat(rest).join('\n\n');
}

async function findXTab() {
  try {
    const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
    if (!tabs || !tabs.length) return null;
    return tabs.find((t) => t.active) || tabs[0];
  } catch (e) {
    return null;
  }
}

async function sendToTab(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch (e) {
    // 扩展重载后旧标签页里没有 content script，补注入一次再试
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      return await chrome.tabs.sendMessage(tabId, msg);
    } catch (e2) {
      return null;
    }
  }
}

async function callGrokViaPage(messages, options) {
  const tab = await findXTab();
  if (!tab || !tab.id) throw new Error('内置模型需要一个已登录的 x.com 页面：先打开 X，再试一次');
  const timeoutMs = (options && options.timeoutMs) || 90000;
  const res = await sendToTab(tab.id, {
    type: 'PAGE_CALL',
    method: 'grok',
    params: { prompt: flattenMessages(messages), timeoutMs },
    timeout: timeoutMs + 8000,
  });
  if (!res || !res.ok) throw new Error((res && res.error) || '内置模型调用失败，刷新 X 页面后再试');
  const text = res.data && res.data.text;
  if (!text) throw new Error('内置模型没返回内容，稍后再试');
  return String(text);
}

async function callLLM(messages, options = {}) {
  const temperature = options.temperature === undefined ? 0.7 : options.temperature;
  const timeoutMs = options.timeoutMs || 90000;
  const s = Object.assign({}, await getSettings(), options.settings || {});
  if (s.provider === 'xgrok') return callGrokViaPage(messages, { temperature, timeoutMs });
  if (!s.apiKey) throw new Error('还没配置模型 API Key，点右上角齿轮设置，或改用内置模型');
  const base = String(s.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('模型接口地址为空，去设置里填');
  const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + s.apiKey,
      },
      body: JSON.stringify({ model: s.model, messages, temperature }),
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === 'AbortError') throw new Error('模型接口超时（' + Math.round(timeoutMs / 1000) + ' 秒），稍后再试');
    throw new Error('连不上模型接口：' + ((e && e.message) || e));
  }
  clearTimeout(timer);

  let data = null;
  try {
    data = await resp.json();
  } catch (e) {
    data = null;
  }
  if (!resp.ok) {
    const detail = data && data.error && (data.error.message || data.error);
    const text = typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : 'HTTP ' + resp.status;
    if (resp.status === 401) throw new Error('API Key 无效或未授权（401）');
    if (resp.status === 404) throw new Error('接口地址或模型名不对（404）');
    if (resp.status === 429) throw new Error('请求太频繁或额度用完（429）');
    throw new Error('模型接口报错：' + text);
  }
  const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!content) throw new Error('模型没有返回内容');
  return String(content);
}

function parseJSON(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return JSON.parse(s);
  } catch (e) {
    /* 继续尝试截取 */
  }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = s.slice(start, end + 1);
    try {
      return JSON.parse(sliced);
    } catch (e) {
      try {
        return JSON.parse(sliced.replace(/,\s*([}\]])/g, '$1'));
      } catch (e2) {
        /* 落到下面报错 */
      }
    }
  }
  throw new Error('模型返回的不是合法 JSON，请重试');
}

/* ---------------------------------------------------------------- 提示词：拆解帖子 */
const SYSTEM_ANALYZE = `你是一个帮中文内容创作者拆解 X 帖子的助手。给你一条帖子和它的评论区（可能为空），你要交出：
1. 总结：这帖说了什么、为什么值得看
2. 解读：作者的真实意图、言外之意、信息可信度
3. 评论区看点：共识、分歧、整体情绪
4. 创作灵感：3 个可以借势的切入角度，每个带一句开头钩子
5. 可直接发的草稿：2-3 条，每条 120 字内

写作规矩（违反就算失败）：
- 说人话，像跟朋友聊天，不写报告腔。
- 禁用词：首先、其次、再次、最后、综上、总的来说、值得注意的是、赋能、闭环、生态、抓手、维度、助力、打法、范式、底层逻辑。
- 句子短，一句说一件事。
- 不编造帖子或评论里没有的数据、案例、人名。不确定就写不确定。
- 草稿第一句必须是钩子：具体数字、反常识判断、或者一句大实话。结尾抛一个具体问题或二选一。
- 草稿里不要出现：求大佬指点、求真实经历、有没有过来人、大家怎么看、欢迎讨论、说说你的看法。
- 评论区相关的内容只写评论区里真实出现过的观点，没看到就留空数组。
- 只输出 JSON，不要任何解释。`;

function buildAnalyzeMessages(payload) {
  const tweet = (payload && payload.tweet) || {};
  const author = tweet.author || {};
  const m = tweet.metrics || {};
  const comments = Array.isArray(tweet.comments) ? tweet.comments.slice(0, 80) : [];
  const commentSection = comments.length
    ? '评论区（' + comments.length + ' 条，节选）：\n' + comments.map((c, i) => i + 1 + '. ' + c).join('\n')
    : '评论区：没有抓到（只根据正文分析，comment_highlights 里的数组留空，mood 写「未知」）';

  const user = `帖子作者：@${author.handle || 'unknown'}（${author.name || ''}）
互动数据：赞 ${m.likes || 0} / 转 ${m.reposts || 0} / 回复 ${m.replies || 0} / 查看 ${m.views || 0}
${tweet.created_at ? '发布时间：' + tweet.created_at : ''}
链接：${tweet.url || ''}

正文：
${tweet.text || ''}

${commentSection}

按这个结构输出 JSON：
{
  "title": "一句话说清这帖在讲什么，20 字内，口语",
  "summary": "2-3 句总结：这帖说了什么、为什么值得看",
  "interpretation": ["解读：作者的真实意图 / 言外之意 / 信息可信度，2-4 条"],
  "comment_highlights": {
    "consensus": ["评论区多数人怎么说"],
    "disagreements": ["评论区明显对立的说法"],
    "mood": "整体情绪一句话"
  },
  "angles": [{"angle": "切入角度名", "hook": "开头钩子，一句话"}],
  "drafts": [{"angle": "角度名", "text": "可直接发的帖子，120 字内"}]
}`;
  return [
    { role: 'system', content: SYSTEM_ANALYZE },
    { role: 'user', content: user },
  ];
}

function asList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v === null || v === undefined ? '' : v).trim()).filter(Boolean);
  if (value === null || value === undefined) return [];
  const s = String(value).trim();
  return s ? [s] : [];
}

function normalizeAnalyze(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const ch = r.comment_highlights && typeof r.comment_highlights === 'object' ? r.comment_highlights : {};
  const angles = (Array.isArray(r.angles) ? r.angles : [])
    .map((a) =>
      typeof a === 'string'
        ? { angle: a.trim(), hook: '' }
        : { angle: String((a && (a.angle || a.name)) || '').trim(), hook: String((a && a.hook) || '').trim() }
    )
    .filter((a) => a.angle || a.hook);
  const drafts = (Array.isArray(r.drafts) ? r.drafts : [])
    .map((d) =>
      typeof d === 'string'
        ? { angle: '', text: d.trim() }
        : { angle: String((d && d.angle) || '').trim(), text: String((d && (d.text || d.content)) || '').trim() }
    )
    .filter((d) => d.text);
  return {
    title: String(r.title || '').trim(),
    summary: String(r.summary || '').trim(),
    interpretation: asList(r.interpretation),
    comment_highlights: {
      consensus: asList(ch.consensus),
      disagreements: asList(ch.disagreements),
      mood: String(ch.mood || '').trim(),
    },
    angles: angles.slice(0, 5),
    drafts: drafts.slice(0, 4),
  };
}

/* ---------------------------------------------------------------- 提示词：热点灵感 */
const SYSTEM_TREND = `你是一个帮中文内容创作者做热点策划的助手。给你一条 X 上的热点（趋势话题，或者一条时间线上的高互动帖子），你要判断它为什么火、值不值得写，并给出可以直接开写的创作灵感。

写作规矩：
- 说人话，不写报告腔。禁用词：首先、其次、最后、综上、值得注意的是、赋能、闭环、抓手、维度、底层逻辑。
- 不编造热点里没有的事实、数字、人名。不确定就写不确定。
- 角度要具体到"从哪个点切进去"，不要写"多角度分析"这种废话。
- 每条 hook 是一句能直接当帖子第一句的话。
- sample_post 120 字内，第一句是钩子，结尾抛一个具体问题或二选一，不要话题标签。
- 只输出 JSON，不要任何解释。`;

function buildTrendMessages(payload) {
  const t = (payload && payload.trend) || {};
  let context;
  if (t.kind === 'tweet') {
    context = `这是一条时间线上的高互动帖子：
作者：@${t.handle || 'unknown'}
互动：赞 ${t.likes || 0} / 转 ${t.reposts || 0} / 回复 ${t.replies || 0}
正文：
${t.text || ''}`;
  } else {
    context = `这是 X 上的一个热点趋势：
名称：${t.name || ''}
类别：${t.category || '未知'}
讨论量：${t.posts || 0}`;
  }
  const user = `${context}

按这个结构输出 JSON：
{
  "why_hot": "为什么现在火，1-2 句",
  "fit": "值不值得写、适合什么样的账号写，1 句",
  "angles": [{"angle": "切入角度名", "hook": "开头钩子，一句话", "outline": ["提纲要点 1", "提纲要点 2"]}],
  "sample_post": "一条可直接发的帖子草稿，120 字内",
  "tags": ["3-5 个话题标签，不带 #"]
}`;
  return [
    { role: 'system', content: SYSTEM_TREND },
    { role: 'user', content: user },
  ];
}

function normalizeTrend(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const angles = (Array.isArray(r.angles) ? r.angles : [])
    .map((a) =>
      typeof a === 'string'
        ? { angle: a.trim(), hook: '', outline: [] }
        : {
            angle: String((a && (a.angle || a.name)) || '').trim(),
            hook: String((a && a.hook) || '').trim(),
            outline: asList(a && a.outline),
          }
    )
    .filter((a) => a.angle || a.hook);
  const tags = asList(r.tags).map((t) => t.replace(/^#+/, ''));
  return {
    why_hot: String(r.why_hot || '').trim(),
    fit: String(r.fit || '').trim(),
    angles: angles.slice(0, 5),
    sample_post: String(r.sample_post || '').trim(),
    tags: tags.slice(0, 6),
  };
}

/* ---------------------------------------------------------------- 提示词：账号数据诊断 */
const SYSTEM_PROFILE = `你是一个帮中文内容创作者看账号数据的助手。给你一个 X 账号的资料和最近一批帖子的互动数据（点赞 / 转推 / 回复 / 查看 / 发布时间）。你要从数据里找出规律并给出能执行的建议。

规矩：
- 所有结论必须能对应到给出的数据，带数字。不编造没给的数据。
- 说人话，不写报告腔。禁用词：首先、其次、最后、综上、值得注意的是、赋能、闭环、抓手、维度、底层逻辑。
- 建议要具体：发什么、怎么开头、什么时间发、发完做什么，不要写"提高内容质量"这种空话。
- 只输出 JSON，不要任何解释。`;

function buildProfileMessages(payload) {
  const p = (payload && payload.profile) || {};
  const tweets = Array.isArray(p.tweets) ? p.tweets.slice(0, 30) : [];
  const lines = tweets.map((t, i) => {
    const m = t.metrics || {};
    const when = t.created_at ? String(t.created_at).slice(0, 16).replace('T', ' ') : '时间未知';
    return `${i + 1}. [${when}] 赞 ${m.likes || 0} / 转 ${m.reposts || 0} / 回复 ${m.replies || 0} / 查看 ${m.views || 0}｜${String(t.text || '').replace(/\s+/g, ' ').slice(0, 100)}`;
  });
  const user = `账号：@${p.handle || ''}（${p.name || ''}）
粉丝 ${p.followers || 0} / 关注 ${p.following || 0}
简介：${p.bio || '（无）'}
${p.joined ? '加入时间：' + p.joined : ''}

最近 ${tweets.length} 条帖子数据：
${lines.join('\n') || '（没有抓到帖子数据）'}

按这个结构输出 JSON：
{
  "overview": "整体表现 1-2 句，带数字",
  "patterns": ["从数据里看出的规律，2-4 条，每条带数字"],
  "best_post": "表现最好的一条及原因，1-2 句",
  "suggestions": ["3 条具体可执行的改进建议"],
  "next_ideas": ["基于数据给 2 个下次发帖的选题"]
}`;
  return [
    { role: 'system', content: SYSTEM_PROFILE },
    { role: 'user', content: user },
  ];
}

function normalizeProfile(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    overview: String(r.overview || '').trim(),
    patterns: asList(r.patterns).slice(0, 6),
    best_post: String(r.best_post || '').trim(),
    suggestions: asList(r.suggestions).slice(0, 6),
    next_ideas: asList(r.next_ideas).slice(0, 4),
  };
}

/* ---------------------------------------------------------------- 消息入口 */
async function handleMessage(msg) {
  if (msg.type === 'LLM_PING') {
    await callLLM([{ role: 'user', content: '只回复 OK' }], {
      temperature: 0,
      timeoutMs: 30000,
      settings: msg.payload || {},
    });
    return { ok: true, data: { ok: true } };
  }
  if (msg.type === 'LLM_ANALYZE_TWEET') {
    const content = await callLLM(buildAnalyzeMessages(msg.payload), { temperature: 0.7 });
    return { ok: true, data: normalizeAnalyze(parseJSON(content)) };
  }
  if (msg.type === 'LLM_TREND_IDEA') {
    const content = await callLLM(buildTrendMessages(msg.payload), { temperature: 0.8 });
    return { ok: true, data: normalizeTrend(parseJSON(content)) };
  }
  if (msg.type === 'LLM_PROFILE_DIAGNOSE') {
    const content = await callLLM(buildProfileMessages(msg.payload), { temperature: 0.5 });
    return { ok: true, data: normalizeProfile(parseJSON(content)) };
  }
  return null;
}

/* ---------------------------------------------------------------- 评论区回复巡检 */
const RG_ALARM = 'xinsight-reply-guard';
const PROFILE_ALARM = 'xinsight-profile-sync';
let rgRunning = false;

async function getRG() {
  const data = await chrome.storage.local.get('replyGuard');
  const base = data && data.replyGuard ? data.replyGuard : {};
  return RG.ensureState(base);
}

async function updateBadge(rg) {
  try {
    if (!chrome.action || !chrome.action.setBadgeText) return;
    const n = RG.pendingCount(rg);
    await chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' });
    if (n > 0 && chrome.action.setBadgeBackgroundColor) {
      await chrome.action.setBadgeBackgroundColor({ color: '#e0245e' });
    }
    if (chrome.action.setTitle) {
      await chrome.action.setTitle({ title: n > 0 ? 'X 灵感雷达 · ' + n + ' 条回复草稿待看' : '打开 X 灵感雷达' });
    }
  } catch (e) {
    /* 角标失败不影响主流程 */
  }
}

async function saveRG(rg) {
  const state = RG.ensureState(rg);
  await chrome.storage.local.set({ replyGuard: state });
  await updateBadge(state);
  return state;
}

async function refreshBadge() {
  try {
    await updateBadge(await getRG());
  } catch (e) { /* 忽略 */ }
}

async function runReplyGuard(trigger) {
  if (rgRunning) return { ok: false, error: '正在巡检中，稍等一下' };
  rgRunning = true;
  const mode = trigger === 'auto' ? 'auto' : 'manual';
  try {
    const settings = await getSettings();
    const windowHours = Number(settings.rgWindowHours) || 24;
    const maxBatch = Number(settings.rgBatchLimit) || 5;
    const rg = await getRG();
    rg.lastTrigger = mode;
    rg.lastError = '';

    const tab = await findXTab();
    if (!tab || !tab.id) throw new Error('没有打开的 x.com 页面：先打开 X（保持登录）再巡检');

    const info = await sendToTab(tab.id, { type: 'PAGE_INFO' });
    const myHandle = (info && info.myHandle) || '';
    if (!myHandle) throw new Error('没读到你的 X 用户名：刷新一下 X 页面再试');

    const fetched = await sendToTab(tab.id, {
      type: 'PAGE_CALL',
      method: 'rgFetch',
      params: {},
      timeout: 30000,
    });
    if (!fetched || !fetched.ok) {
      throw new Error('读取通知失败：' + ((fetched && fetched.error) || '刷新 X 页面后再试'));
    }
    const tweets = RG.parseTweets(fetched.data && fetched.data.json);
    const stored = await chrome.storage.local.get('myPosts');
    const myPosts = Array.isArray(stored && stored.myPosts) ? stored.myPosts : [];

    const collected = RG.collectCandidates({
      tweets,
      myHandle,
      myPosts,
      rg,
      now: Date.now(),
      windowHours,
      maxBatch,
    });

    // 逐条核对对话，已经回过的记账跳过，并顺手补全原帖文字
    const verified = [];
    for (const cand of collected.candidates) {
      const item = Object.assign({}, cand);
      try {
        const ctx = await sendToTab(tab.id, {
          type: 'PAGE_CALL',
          method: 'tweetDetail',
          params: { tweetId: item.id },
          timeout: 15000,
        });
        if (ctx && ctx.ok && ctx.data && ctx.data.json) {
          const graphTweets = RG.parseTweets(ctx.data.json);
          if (RG.hasOwnReply(graphTweets, item.id, myHandle)) {
            RG.markReplied(rg, item.id);
            continue;
          }
          if (!item.parentText && item.inReplyToStatusId) {
            const parent = graphTweets.find((t) => String(t.id) === String(item.inReplyToStatusId));
            if (parent && parent.text) item.parentText = parent.text;
          }
        }
      } catch (e) { /* 核对失败就保留候选 */ }
      verified.push(item);
    }

    rg.lastScanAt = Date.now();
    rg.lastStats = {
      totalUnreplied: collected.totalUnreplied,
      filteredBlacklistCount: collected.filteredBlacklistCount,
      drafted: 0,
    };

    if (!verified.length) {
      rg.items = [];
      const saved = await saveRG(rg);
      return { ok: true, data: saved };
    }

    const messages = RG.buildReplyMessages({ candidates: verified, myHandle, myPosts });
    const raw = await callLLM(messages, { temperature: 0.6, timeoutMs: 90000 });
    const parsed = RG.parseBatchReply(raw, verified);
    rg.items = parsed.items;
    rg.lastStats.drafted = parsed.items.length;
    if (!parsed.parseOk) rg.lastError = '模型返回格式异常，草稿可能不可用，稍后可重新巡检';
    const saved = await saveRG(rg);
    return { ok: true, data: saved };
  } catch (e) {
    const message = String((e && e.message) || e);
    try {
      const rg = await getRG();
      rg.lastScanAt = Date.now();
      rg.lastError = message;
      rg.lastTrigger = mode;
      await saveRG(rg);
    } catch (e2) { /* 忽略 */ }
    return { ok: false, error: message };
  } finally {
    rgRunning = false;
  }
}

async function handleRGAction(payload) {
  const p = payload || {};
  const rg = await getRG();
  const item = rg.items.find((it) => String(it.id) === String(p.id));
  if (p.action === 'sent') {
    if (item) item.status = 'sent';
    if (p.id) RG.markReplied(rg, p.id);
  } else if (p.action === 'skip') {
    if (item) item.status = 'skipped';
    if (p.id) RG.markSkipped(rg, p.id);
  } else if (p.action === 'blacklist') {
    if (item) {
      item.status = 'blacklisted';
      RG.addBlacklist(rg, {
        handle: item.authorHandle,
        name: item.authorName,
        reason: item.risk === 'bot' ? 'bot' : item.risk === 'spam' ? 'spam' : 'skip',
      });
    }
  } else if (p.action === 'remove-blacklist') {
    RG.removeBlacklist(rg, p.handle);
  } else if (p.action === 'clear-done') {
    rg.items = rg.items.filter((it) => !it.status || it.status === 'new');
  } else if (p.action === 'restore') {
    if (item) item.status = 'new';
  } else {
    return { ok: false, error: '未知操作' };
  }
  const saved = await saveRG(rg);
  return { ok: true, data: saved };
}

function ensureRGAlarm() {
  try {
    if (chrome.alarms && chrome.alarms.create) chrome.alarms.create(RG_ALARM, { periodInMinutes: 15 });
  } catch (e) { /* 忽略 */ }
}

async function maybeAutoScan() {
  try {
    const settings = await getSettings();
    if (settings.rgAuto === false) return;
    const tab = await findXTab();
    if (!tab) return;
    await runReplyGuard('auto');
  } catch (e) { /* 自动巡检失败不打扰用户，错误已记入状态 */ }
}

if (IS_EXTENSION) {
  const onBoot = () => {
    ensureRGAlarm();
    ensureProfileAlarm();
    refreshBadge();
  };
  chrome.runtime.onInstalled.addListener(onBoot);
  chrome.runtime.onStartup.addListener(onBoot);
  ensureRGAlarm();
  ensureProfileAlarm();
  refreshBadge();
  if (chrome.action && chrome.action.onClicked) {
    chrome.action.onClicked.addListener((tab) => {
      togglePanelOnTab(tab).catch(() => {});
    });
  }
  if (chrome.alarms && chrome.alarms.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (!alarm) return;
      if (alarm.name === RG_ALARM) maybeAutoScan();
      else if (alarm.name === PROFILE_ALARM) syncMyProfile();
    });
  }
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;
    const type = String(msg.type);
    const fail = (err) => sendResponse({ ok: false, error: String((err && err.message) || err) });
    if (type === 'INJECT_PAGE_API') {
      const tabId = sender && sender.tab && sender.tab.id;
      if (!tabId) {
        sendResponse({ ok: false, error: 'no_tab' });
        return true;
      }
      chrome.scripting
        .executeScript({ target: { tabId }, files: ['page-api.js'], world: 'MAIN' })
        .then(() => sendResponse({ ok: true }))
        .catch(fail);
      return true;
    }
    if (type === 'RG_SCAN') {
      runReplyGuard('manual').then((res) => sendResponse(res || { ok: false, error: '巡检失败' })).catch(fail);
      return true;
    }
    if (type === 'RG_GET') {
      getRG()
        .then((rg) => sendResponse({ ok: true, data: rg }))
        .catch(fail);
      return true;
    }
    if (type === 'RG_ACTION') {
      handleRGAction(msg.payload)
        .then((res) => sendResponse(res || { ok: false, error: '操作失败' }))
        .catch(fail);
      return true;
    }
    if (type === 'RG_SEND') {
      const tabId = sender && sender.tab && sender.tab.id;
      sendReply(msg.payload, tabId)
        .then((res) => sendResponse(res || { ok: false, error: '发送失败' }))
        .catch(fail);
      return true;
    }
    if (type === 'FOLLOW_AUTHOR') {
      const tabId = sender && sender.tab && sender.tab.id;
      followAuthor(msg.payload, tabId)
        .then((res) => sendResponse(res || { ok: false, error: '关注失败' }))
        .catch(fail);
      return true;
    }
    if (type === 'FETCH_MY_PROFILE') {
      const tabId = sender && sender.tab && sender.tab.id;
      fetchMyProfileViaTab(msg.payload, tabId)
        .then((res) => sendResponse(res || { ok: false, error: '读取账号数据失败' }))
        .catch(fail);
      return true;
    }
    if (type.indexOf('LLM_') === 0) {
      handleMessage(msg)
        .then((res) => sendResponse(res || { ok: false, error: '未知请求' }))
        .catch(fail);
      return true;
    }
  });
}

/* 读取「我的」数据：借任意已登录 X 页面的会话调 X 自己的 GraphQL，无需打开个人主页 */
async function fetchMyProfileViaTab(payload, tabId) {
  const p = payload || {};
  let tab = tabId ? { id: tabId } : null;
  if (!tab) tab = await findXTab();
  if (!tab || !tab.id) {
    return { ok: false, error: '没找到打开的 X 页面，先打开 x.com 再试' };
  }
  let screenName = String(p.screenName || '').trim();
  // 没传用户名时，先从页面读取当前登录账号
  if (!screenName) {
    const info = await sendToTab(tab.id, { type: 'PAGE_INFO' });
    screenName = String((info && info.myHandle) || '').trim();
  }
  if (!screenName) {
    return { ok: false, error: '没读到你的 X 用户名，刷新一下 X 页面再试' };
  }
  const res = await sendToTab(tab.id, {
    type: 'PAGE_CALL',
    method: 'fetchMyProfile',
    params: { screenName },
    timeout: 40000,
  });
  if (!res || !res.ok) {
    return { ok: false, error: (res && res.error) || '读取账号数据失败，刷新 X 页面后再试' };
  }
  return res.data || { ok: false, error: '读取账号数据失败' };
}

/* 定时自动同步「我的」数据：有已登录 X 页面时每 15 分钟拉一次，写回本地缓存 */
function ensureProfileAlarm() {
  try {
    if (chrome.alarms && chrome.alarms.create) chrome.alarms.create(PROFILE_ALARM, { periodInMinutes: 15 });
  } catch (e) { /* 忽略 */ }
}

async function syncMyProfile() {
  try {
    const tab = await findXTab();
    if (!tab || !tab.id) return { ok: false, skipped: 'no_tab' };
    const stored = await chrome.storage.local.get('myProfile');
    const prev = stored && stored.myProfile;
    // 10 分钟内刚同步过（手动刷新 / 面板刚拉过）就跳过，避免无谓请求
    if (prev && prev.fetchedAt && Date.now() - prev.fetchedAt < 10 * 60 * 1000) {
      return { ok: true, skipped: 'fresh' };
    }
    const r = await fetchMyProfileViaTab({}, tab.id);
    if (!r || !r.ok || !r.handle || !r.isSelf) {
      return { ok: false, error: (r && r.error) || '读取账号数据失败' };
    }
    r.fetchedAt = Date.now();
    const patch = { myProfile: r };
    if (Array.isArray(r.tweets) && r.tweets.length) {
      patch.myPosts = r.tweets.slice(0, 60).map((t) => ({
        text: t.text,
        created_at: t.created_at,
        url: t.url,
        metrics: t.metrics,
      }));
    }
    await chrome.storage.local.set(patch);
    return { ok: true, profile: r };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/* 一键关注作者：通过页面主环境的 Follow 接口直接关注，成功则不再打开主页 */
async function followAuthor(payload, tabId) {
  const p = payload || {};
  const screenName = String(p.screenName || 'FrankRenx').trim();
  let tab = null;
  if (tabId) tab = { id: tabId };
  else tab = await findXTab();
  if (!tab || !tab.id) return { ok: false, error: '没找到打开的 X 页面，先打开 x.com 再试', needOpen: true };
  const res = await sendToTab(tab.id, {
    type: 'PAGE_CALL',
    method: 'followUser',
    params: { screenName },
    timeout: 40000,
  });
  if (!res || !res.ok) {
    return { ok: false, error: (res && res.error) || '关注失败，请刷新 X 页面后再试', needOpen: true };
  }
  return res.data || { ok: false, error: '关注失败', needOpen: true };
}

/* 直接回复：通过页面主环境的 CreateTweet 接口发送，成功后写入回复账本 */
async function sendReply(payload, tabId) {
  const p = payload || {};
  const rg = await getRG();
  const item = (rg.items || []).find((it) => String(it.id) === String(p.id));
  if (!item) return { ok: false, error: '这条候选已经不存在了' };
  if (item.status === 'sent') return { ok: false, error: '这条已经回复过了' };
  const text = String(p.text != null ? p.text : item.replyText || '').trim();
  const tweetId = String(p.tweetId || item.id || '').trim();
  if (!text) return { ok: false, error: '回复内容为空' };
  if (!tweetId) return { ok: false, error: '缺少原帖 id，无法回复' };
  let tab = null;
  if (tabId) tab = { id: tabId };
  else tab = await findXTab();
  if (!tab || !tab.id) return { ok: false, error: '没找到打开的 X 页面，先打开 x.com 再试' };
  const res = await sendToTab(tab.id, {
    type: 'PAGE_CALL',
    method: 'replyTweet',
    params: { tweetId, text },
    timeout: 40000,
  });
  if (!res || !res.ok) {
    return { ok: false, error: (res && res.error) || '发送失败，请刷新 X 页面后再试' };
  }
  const data = res.data || {};
  item.status = 'sent';
  item.replyText = text;
  item.sentAt = Date.now();
  item.sentTweetId = data.tweetId || '';
  if (typeof RG.markReplied === 'function') RG.markReplied(rg, tweetId);
  else {
    rg.repliedIds = Array.isArray(rg.repliedIds) ? rg.repliedIds : [];
    if (!rg.repliedIds.includes(String(tweetId))) rg.repliedIds.push(String(tweetId));
  }
  const saved = await saveRG(rg);
  return { ok: true, data: saved, tweetId: item.sentTweetId };
}

/* 供本地 Node 测试使用（浏览器里没有 module） */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    DEFAULT_SETTINGS,
    callLLM,
    callGrokViaPage,
    flattenMessages,
    handleMessage,
    parseJSON,
    buildAnalyzeMessages,
    normalizeAnalyze,
    buildTrendMessages,
    normalizeTrend,
    buildProfileMessages,
    normalizeProfile,
    getRG,
    saveRG,
    runReplyGuard,
    handleRGAction,
    sendReply,
    followAuthor,
    fetchMyProfileViaTab,
    syncMyProfile,
    updateBadge,
  };
}
