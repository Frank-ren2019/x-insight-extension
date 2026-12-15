/* 热帖雷达打分（思路参考 xguru 的 radar 评分，独立实现）
 *
 * 不调用模型，纯统计：
 * 1. scoreTweet     按曝光流速、互动率、转赞比、书签赞比打 0-100 分，并分三档势能
 * 2. extractProfile 从你自己发过的帖子提取关键词权重（做领域指纹）
 * 3. matchRelevance 判断一条热帖跟你的领域相关不相关
 * 4. mergePool      维护 24 小时滚动热帖池，跨页面累积去重
 * 5. rankRadar      合成最终排序结果
 */
(function (root) {
  const HOUR_MS = 3600000;
  const DAY_MS = 86400000;
  const POOL_MAX = 80;

  const EN_STOPWORDS = new Set([
    'the', 'and', 'for', 'that', 'with', 'this', 'you', 'your', 'are', 'was', 'were',
    'from', 'have', 'has', 'had', 'not', 'but', 'can', 'will', 'just', 'like', 'about',
    'what', 'when', 'how', 'why', 'who', 'all', 'out', 'more', 'one', 'use', 'using',
    'into', 'than', 'then', 'they', 'their', 'them', 'been', 'being', 'here', 'there',
    'http', 'https', 'com', 'www', 'its', 'also', 'get', 'got', 'make', 'made', 'our',
    'to', 'of', 'in', 'on', 'is', 'it', 'my', 'we', 'by', 'at', 'an', 'as', 'or', 'be',
    'do', 'if', 'so', 'no', 'up', 'me', 'he', 'us', 'am', 'go', 'ok', 'vs', 'via',
  ]);

  // 含这些虚词/代词的二字组合基本是跨词噪声（如「了一」「个自」），直接丢掉
  const ZH_NOISE_CHARS = new Set(
    '了的在是我你他她它们这那就也都很吗呢吧啊呀哦嘛着过得地么个不没'
  );

  const ZH_STOPWORDS = new Set([
    '这个', '那个', '我们', '你们', '他们', '自己', '就是', '不是', '可以', '一个', '一种',
    '还是', '因为', '所以', '如果', '但是', '然后', '或者', '已经', '现在', '今天', '最近',
    '其实', '真的', '觉得', '知道', '时候', '什么', '怎么', '为什么', '这样', '那样', '没有',
    '很多', '一些', '所有', '大家', '东西', '问题', '情况', '地方', '工作', '方式', '而且',
    '不过', '比较', '一直', '开始', '可能', '应该', '需要', '这种', '那种', '里面', '出来',
  ]);

  /* ---------------------------------------------------------------- 打分 */
  function scoreTweet(tweet, now) {
    const ts = Number.isFinite(now) ? now : Date.now();
    const created = tweet && tweet.created_at ? Date.parse(tweet.created_at) : NaN;
    let hours = Number.isFinite(created) ? Math.max((ts - created) / HOUR_MS, 0.1) : 1;
    if (hours > 72) hours = 72;

    const m = (tweet && tweet.metrics) || {};
    const views = Math.max(0, Number(m.views) || 0);
    const likes = Math.max(0, Number(m.likes) || 0);
    const reposts = Math.max(0, Number(m.reposts) || 0);
    const replies = Math.max(0, Number(m.replies) || 0);
    const bookmarks = Math.max(0, Number(m.bookmarks) || 0);

    const engagements = likes + reposts + replies;

    // 页面没给查看数时，用互动量估算一个兜底分，不让整条变 0
    if (!views) {
      const engVelocity = engagements / hours;
      const score = Math.min(100, Math.round(Math.log10(engagements + 1) * 35));
      const tier = engVelocity >= 1000 ? 'viral' : engVelocity >= 100 ? 'surging' : 'sprout';
      return { velocity: 0, engRate: 0, score, tier, fallback: true };
    }

    const velocity = views / hours;
    const velocityScore = Math.min(velocity / 50000, 1) * 40;
    const engRate = engagements / views;
    const engagementScore = Math.min(engRate / 0.1, 1) * 25;
    const rtRatio = likes > 0 ? reposts / likes : 0;
    const rtScore = Math.min(rtRatio / 0.5, 1) * 20;
    const bmRatio = likes > 0 ? bookmarks / likes : 0;
    const bmScore = Math.min(bmRatio / 0.3, 1) * 15;

    const score = Math.min(100, Math.round(velocityScore + engagementScore + rtScore + bmScore));
    const tier = velocity >= 10000 ? 'viral' : velocity >= 1000 ? 'surging' : 'sprout';
    return { velocity, engRate, score, tier, fallback: false };
  }

  const TIER_LABEL = {
    sprout: '刚发芽',
    surging: '起量中',
    viral: '核爆级',
  };

  function formatVelocity(v) {
    const n = Math.max(0, Number(v) || 0);
    if (n < 1000) return Math.round(n) + '/h';
    if (n < 1000000) {
      const k = n / 1000;
      const s = k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
      return s + 'k/h';
    }
    const m = n / 1000000;
    const s = m >= 100 ? String(Math.round(m)) : m.toFixed(1).replace(/\.0$/, '');
    return s + 'M/h';
  }

  /* ---------------------------------------------------------------- 领域指纹 */
  function tokenize(text) {
    const out = new Set();
    const s = String(text || '').toLowerCase();
    for (const w of s.match(/[a-z][a-z0-9_]{1,}/g) || []) {
      if (w.length >= 2 && !EN_STOPWORDS.has(w)) out.add(w);
    }
    for (const run of s.match(/[\u4e00-\u9fff]{2,}/g) || []) {
      for (let i = 0; i + 1 < run.length; i++) {
        const g = run.slice(i, i + 2);
        if (!ZH_STOPWORDS.has(g) && !ZH_NOISE_CHARS.has(g[0]) && !ZH_NOISE_CHARS.has(g[1])) out.add(g);
      }
    }
    return out;
  }

  function extractProfile(myPosts) {
    const posts = Array.isArray(myPosts) ? myPosts.slice(0, 60) : [];
    if (!posts.length) return null;
    const weights = {};
    for (const p of posts) {
      const m = (p && p.metrics) || {};
      const eng = (Number(m.likes) || 0) + (Number(m.reposts) || 0) * 2 + (Number(m.replies) || 0) * 2;
      const w = 1 + Math.min(Math.log10(eng + 1), 4);
      for (const tok of tokenize(p && p.text)) {
        weights[tok] = (weights[tok] || 0) + w;
      }
    }
    const entries = Object.entries(weights)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 80);
    if (!entries.length) return null;
    const maxW = entries[0][1] || 1;
    const keywordWeights = {};
    for (const [k, v] of entries) keywordWeights[k] = v / maxW;
    return { keywordWeights, size: posts.length };
  }

  function matchRelevance(tweet, profile) {
    if (!profile || !profile.keywordWeights) {
      return { matchScore: 0, isHighMatch: false, matchedTerms: [] };
    }
    const toks = tokenize(tweet && tweet.text);
    const matched = [];
    let weightSum = 0;
    for (const tok of toks) {
      const w = profile.keywordWeights[tok];
      if (!w) continue;
      weightSum += w;
      if (matched.length < 4 && !matched.some((x) => x.includes(tok) || tok.includes(x))) {
        matched.push(tok);
      }
    }
    const matchScore = Math.min(100, Math.round(weightSum * 25 + (matched.length >= 2 ? 10 : 0)));
    const isHighMatch = matched.length >= 2 || matchScore >= 20;
    return { matchScore, isHighMatch, matchedTerms: matched };
  }

  /* ---------------------------------------------------------------- 热帖池 */
  function poolKey(tweet) {
    if (tweet && tweet.url) return String(tweet.url);
    const handle = (tweet && tweet.author && tweet.author.handle) || '';
    return handle + '|' + String((tweet && tweet.text) || '').slice(0, 40);
  }

  function mergePool(prevPool, incoming, now) {
    const ts = Number.isFinite(now) ? now : Date.now();
    const cutoff = ts - DAY_MS;
    const map = new Map();
    for (const item of Array.isArray(prevPool) ? prevPool : []) {
      if (!item || !item.seenAt || item.seenAt < cutoff) continue;
      map.set(poolKey(item), item);
    }
    for (const t of Array.isArray(incoming) ? incoming : []) {
      if (!t || !t.text) continue;
      const key = poolKey(t);
      const prev = map.get(key);
      map.set(key, Object.assign({}, prev || {}, t, { seenAt: ts }));
    }
    return Array.from(map.values())
      .sort((a, b) => (b.seenAt || 0) - (a.seenAt || 0))
      .slice(0, POOL_MAX);
  }

  function rankRadar(tweets, profile, opts) {
    const o = opts || {};
    const now = Number.isFinite(o.now) ? o.now : Date.now();
    let rows = (Array.isArray(tweets) ? tweets : []).map((t) => {
      const radar = scoreTweet(t, now);
      const relevance = profile
        ? matchRelevance(t, profile)
        : { matchScore: 0, isHighMatch: false, matchedTerms: [] };
      return Object.assign({}, t, { radar, relevance });
    });
    if (o.onlyRelevant) rows = rows.filter((r) => r.relevance.isHighMatch);
    return rows.sort(
      (a, b) => b.radar.score - a.radar.score || b.relevance.matchScore - a.relevance.matchScore
    );
  }

  const api = {
    scoreTweet,
    formatVelocity,
    TIER_LABEL,
    tokenize,
    extractProfile,
    matchRelevance,
    mergePool,
    rankRadar,
    POOL_MAX,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.XRadar = api;
})(typeof window !== 'undefined' ? window : globalThis);
