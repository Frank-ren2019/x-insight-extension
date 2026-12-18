/* X 灵感雷达 · 页面主环境脚本（MAIN world）
 *
 * 运行在 x.com 页面里，复用当前登录态做四件事（隔离环境里的 content.js 不能直接做）：
 *   1. grok       用当前 X 账号自带的 Grok 额度生成内容（临时会话，不留聊天记录，不填 API Key）
 *   2. rgFetch    读取通知/提及（/i/api/2/notifications/mentions.json，失败回退 GraphQL NotificationsTimeline）
 *   3. tweetDetail 读取一条推文的对话（GraphQL TweetDetail），用于核对是否已回复、补全原帖文字
 *   4. replyTweet 用 GraphQL CreateTweet 发一条回复（只在用户明确点「直接回复」并二次确认后调用）
 *   5. followUser 用 GraphQL Follow 一键关注指定用户名（面板「关注作者」）
 *
 * 与扩展其它部分通过 window.postMessage 通信：
 *   收 { source: 'xinsight-page-req', id, method, params }
 *   发 { source: 'xinsight-page-res', id, ok, data | error }
 */
(() => {
  'use strict';
  if (window.__xinsightPageApi) return;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const GROK_URL = 'https://grok.x.com/2/grok/add_response.json';
  const GROK_PATH = '/2/grok/add_response.json';
  // X 网页端公开的客户端 Bearer（所有网页请求都用它，配合登录 cookie 才能代表当前账号）
  const WEB_BEARER =
    'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

  const GQL_FEATURES = {
    rweb_tipjar_consumption_enabled: true,
    responsive_web_graphql_exclude_directive_enabled: true,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    articles_preview_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    tweet_awards_web_tipping_enabled: false,
    creator_subscriptions_quote_tweet_preview_enabled: false,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    rweb_video_timestamps_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: true,
    responsive_web_enhance_cards_enabled: false,
    hidden_profile_subscriptions_enabled: true,
    subscriptions_verification_info_is_identity_verified_enabled: true,
    highlights_tweets_tab_ui_enabled: true,
    responsive_web_twitter_article_notes_tab_enabled: true,
    subscriptions_feature_can_gift_premium: true,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    rweb_video_screen_enabled: false,
  };

  /* ---------------------------------------------------------------- 基础工具 */
  function readCookie(name) {
    const re = new RegExp('(?:^|;\\s*)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]+)');
    const m = String(document.cookie || '').match(re);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function uuid() {
    try {
      if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    } catch (e) { /* 忽略 */ }
    return String(Date.now()) + '-' + Math.random().toString(36).slice(2);
  }

  function clientLang() {
    const raw = String((document.documentElement && document.documentElement.lang) || navigator.language || 'zh').toLowerCase();
    return raw.indexOf('zh') === 0 ? 'zh-cn' : raw;
  }

  function snowflakeId() {
    try {
      const sinceEpoch = BigInt(Date.now()) - 1288834974657n;
      const rand = BigInt(Math.floor(Math.random() * 4194304));
      return String((sinceEpoch << 22n) + rand);
    } catch (e) {
      return String(Date.now()) + String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
    }
  }

  /* ---------------------------------------------------------------- 请求签名（x-client-transaction-id）
   *
   * X 对网页接口要求 x-client-transaction-id 头，它由 X 自己前端包里的生成器结合页面动画帧算出。
   * 这里不打包 X 的代码，而是在页面里借用它已加载的 webpack 运行时拿到生成器：
   *   - 从首页 HTML 找到 ondemand.s 分块 id，用运行时加载它，取出生成器初始化函数
   *   - 把首页里的 loading-x-anim 动画帧临时挂到当前文档，生成器初始化时要读这些帧
   */
  const FRAME_SEL = '[id^="loading-x-anim-"]';
  let signerPromise = null;

  function webpackRuntime() {
    const chunks = window.webpackChunk_twitter_responsive_web;
    if (!Array.isArray(chunks)) throw new Error('X 页面还没加载完，刷新后再试');
    let runtime = null;
    const token = 'xinsight-' + Math.random().toString(36).slice(2);
    const entry = [[token], {}, (r) => { runtime = r; }];
    chunks.push(entry);
    const idx = chunks.indexOf(entry);
    if (idx >= 0) chunks.splice(idx, 1);
    if (!runtime || typeof runtime.e !== 'function') throw new Error('X 页面运行时不可用，刷新后再试');
    return runtime;
  }

  async function fetchHomeHtml() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await window.fetch.call(window, location.origin + '/', { credentials: 'include', signal: ctrl.signal });
      if (!res.ok) throw new Error('读取 X 首页失败（' + res.status + '）');
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  function cloneFrames(homeHtml) {
    const doc = new DOMParser().parseFromString(homeHtml, 'text/html');
    const frames = Array.from(doc.querySelectorAll(FRAME_SEL));
    if (frames.length < 4) throw new Error('没找到 X 的动画帧，刷新页面后再试');
    const host = document.createElement('div');
    host.hidden = true;
    for (let i = 0; i < 4; i++) {
      const src = frames[i];
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.id = 'loading-x-anim-' + i;
      svg.setAttribute('class', src.getAttribute('class') || '');
      const g = document.createElementNS(SVG_NS, 'g');
      for (const p of src.querySelectorAll('path')) {
        const c = document.createElementNS(SVG_NS, 'path');
        c.setAttribute('d', p.getAttribute('d') || '');
        g.appendChild(c);
      }
      svg.appendChild(g);
      host.appendChild(svg);
    }
    return host;
  }

  async function buildSigner() {
    const runtime = webpackRuntime();
    const homeHtml = await fetchHomeHtml();
    const m = homeHtml.match(/["']?(\d+)["']?\s*:\s*["']ondemand\.s["']/);
    if (!m) throw new Error('X 前端结构有变（没找到 ondemand.s）');
    const chunkId = Number(m[1]);
    await runtime.e(chunkId);
    const chunks = window.webpackChunk_twitter_responsive_web;
    const chunk = chunks.find((e) => Array.isArray(e && e[0]) && e[0].includes(chunkId));
    const modIds = Object.keys((chunk && chunk[1]) || {});
    if (modIds.length !== 1) throw new Error('X 前端结构有变（签名分块不止一个模块）');
    const mod = runtime(modIds[0]);
    const init = mod && mod.default;
    if (typeof init !== 'function') throw new Error('X 前端结构有变（签名初始化函数缺失）');
    const generate = init();
    if (typeof generate !== 'function') throw new Error('X 前端结构有变（签名生成器缺失）');
    const meta = document.querySelector('meta[name="twitter-site-verification"]');
    if (!meta || !meta.getAttribute('content')) throw new Error('缺少 X 站点校验信息，刷新页面');

    const host = cloneFrames(homeHtml);
    const existing = Array.from(document.querySelectorAll(FRAME_SEL));
    const saved = existing.map((n) => ({ id: n.id, cls: n.getAttribute('class') }));
    let warmup;
    try {
      existing.forEach((n, i) => {
        n.id = 'xinsight-saved-frame-' + i;
        n.removeAttribute('class');
      });
      (document.body || document.documentElement).appendChild(host);
      warmup = generate(GROK_PATH, 'POST');
    } finally {
      host.remove();
      existing.forEach((n, i) => {
        n.id = saved[i].id;
        if (saved[i].cls !== null) n.setAttribute('class', saved[i].cls);
      });
    }
    await warmup;
    return generate;
  }

  function getSigner() {
    if (!signerPromise) {
      signerPromise = buildSigner().catch((err) => {
        signerPromise = null;
        throw err;
      });
    }
    return signerPromise;
  }

  async function txIdFor(method, path) {
    const generate = await getSigner();
    return generate(path, String(method || 'GET').toUpperCase());
  }

  function resetSigner() {
    signerPromise = null;
  }

  /* ---------------------------------------------------------------- 通用 X 接口请求 */
  async function xRequest(url, opts) {
    const o = opts || {};
    const method = String(o.method || 'GET').toUpperCase();
    const ct0 = readCookie('ct0');
    if (!ct0) throw new Error('没检测到 X 登录会话，请先登录 x.com');
    let pathname = '/';
    try {
      pathname = new URL(url, location.origin).pathname;
    } catch (e) { /* 忽略 */ }
    let tx = null;
    try {
      tx = await txIdFor(method, pathname);
    } catch (e) {
      tx = null;
    }
    const headers = {
      authorization: WEB_BEARER,
      'x-csrf-token': ct0,
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-client-language': clientLang(),
    };
    if (tx) headers['x-client-transaction-id'] = tx;
    if (o.body) headers['content-type'] = 'application/json';
    const res = await (async () => {
      internalFetchDepth++;
      try {
        return await window.fetch.call(window, url, {
          method,
          credentials: 'include',
          headers,
          body: o.body || undefined,
        });
      } finally {
        internalFetchDepth--;
      }
    })();
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {
      json = null;
    }
    return { ok: res.ok, status: res.status, json, text };
  }

  /* ---------------------------------------------------------------- GraphQL 接口定位 */
  // 页面自己请求过的 GraphQL 接口（含真实 queryId / features / fieldToggles），优先复用
  const capturedOps = {};
  let internalFetchDepth = 0; // 扩展自己的请求不记入 capture，避免把自造的 features 当成 X 的真实值

  function captureGqlRequest(url, method, body) {
    try {
      const u = String(url || '');
      if (u.indexOf('/graphql/') < 0) return;
      let parsed;
      try {
        parsed = new URL(u, location.origin);
      } catch (e) {
        return;
      }
      const m = parsed.pathname.match(/\/graphql\/([^/]+)\/([^/]+)$/);
      if (!m) return;
      const opName = m[2];
      let features = null;
      let fieldToggles = null;
      try {
        const f = parsed.searchParams.get('features');
        if (f) features = JSON.parse(f);
      } catch (e) { /* 忽略 */ }
      try {
        const ft = parsed.searchParams.get('fieldToggles');
        if (ft) fieldToggles = JSON.parse(ft);
      } catch (e) { /* 忽略 */ }
      if (!features && body) {
        try {
          const b = typeof body === 'string' ? JSON.parse(body) : body;
          if (b && b.features && typeof b.features === 'object') features = b.features;
          if (b && b.fieldToggles && typeof b.fieldToggles === 'object') fieldToggles = b.fieldToggles;
        } catch (e) { /* 忽略 */ }
      }
      capturedOps[opName] = {
        queryId: m[1],
        origin: parsed.origin,
        prefix: '/i/api/graphql',
        featureKeys: features ? Object.keys(features) : [],
        fieldToggleKeys: fieldToggles ? Object.keys(fieldToggles) : [],
        features: features || null,
        fieldToggles: fieldToggles || null,
      };
    } catch (e) { /* 忽略 */ }
  }

  function opFromModule(fn, src) {
    const m = { exports: {} };
    const fakeReq = function () { return {}; };
    fakeReq.d = (target, defs) => {
      if (!target || !defs) return;
      for (const k of Object.keys(defs)) {
        if (Object.prototype.hasOwnProperty.call(target, k)) continue;
        try {
          Object.defineProperty(target, k, { enumerable: true, get: defs[k] });
        } catch (e) { /* 忽略 */ }
      }
    };
    fakeReq.r = (target) => {
      try {
        if (typeof Symbol !== 'undefined' && Symbol.toStringTag) {
          Object.defineProperty(target, Symbol.toStringTag, { value: 'Module' });
        }
        Object.defineProperty(target, '__esModule', { value: true });
      } catch (e) { /* 忽略 */ }
    };
    fakeReq.o = (obj, prop) => Object.prototype.hasOwnProperty.call(obj, prop);
    fakeReq.n = (mod) => {
      const getter = mod && mod.__esModule ? () => mod.default : () => mod;
      getter.a = getter;
      return getter;
    };
    try {
      // X 的 GraphQL 接口定义模块形如 (module, exports, require)，直接调用拿导出，失败再走正则兜底
      fn(m, m.exports, fakeReq);
    } catch (e) { /* 忽略 */ }
    const exp = m.exports || {};
    if (exp.queryId) {
      const features = exp.features && typeof exp.features === 'object' ? exp.features : null;
      const fieldToggles = exp.fieldToggles && typeof exp.fieldToggles === 'object' ? exp.fieldToggles : null;
      const featureKeys = exp.metadata && Array.isArray(exp.metadata.featureSwitches)
        ? exp.metadata.featureSwitches
        : Object.keys(features || {});
      const fieldToggleKeys = exp.metadata && Array.isArray(exp.metadata.fieldToggles)
        ? exp.metadata.fieldToggles
        : Object.keys(fieldToggles || {});
      return {
        queryId: String(exp.queryId),
        origin: location.origin,
        prefix: '/i/api/graphql',
        featureKeys,
        fieldToggleKeys,
        features,
        fieldToggles,
      };
    }
    const q = src.match(/queryId\s*:\s*["']([A-Za-z0-9_-]{10,})["']/);
    if (q) {
      return { queryId: q[1], origin: location.origin, prefix: '/i/api/graphql', featureKeys: [], fieldToggleKeys: [], features: null, fieldToggles: null };
    }
    return null;
  }

  function findGqlOp(opName) {
    // 0. 页面自己刚发过的同接口请求，queryId / features 最准确
    if (capturedOps[opName] && capturedOps[opName].queryId) {
      return Object.assign({}, capturedOps[opName]);
    }

    // 1. 最近加载过的同接口资源，直接复用它的 queryId 和 features
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const name = entries[i] && entries[i].name;
        if (!name || name.indexOf('/graphql/') < 0 || name.indexOf('/' + opName) < 0) continue;
        let u;
        try {
          u = new URL(name);
        } catch (e) {
          continue;
        }
        const m = u.pathname.match(/\/graphql\/([^/]+)\/([^/]+)/);
        if (!m || m[2] !== opName) continue;
        let features = null;
        let fieldToggles = null;
        try {
          features = JSON.parse(u.searchParams.get('features') || 'null');
        } catch (e) { /* 忽略 */ }
        try {
          fieldToggles = JSON.parse(u.searchParams.get('fieldToggles') || 'null');
        } catch (e) { /* 忽略 */ }
        return {
          queryId: m[1],
          origin: u.origin,
          prefix: u.pathname.indexOf('/i/api/') === 0 ? '/i/api/graphql' : '/graphql',
          featureKeys: features ? Object.keys(features) : [],
          fieldToggleKeys: fieldToggles ? Object.keys(fieldToggles) : [],
          features,
          fieldToggles,
        };
      }
    } catch (e) { /* 忽略 */ }

    // 2. 在 X 已加载的 webpack 模块里找声明了 operationName 的那个
    try {
      const chunks = window.webpackChunk_twitter_responsive_web;
      if (Array.isArray(chunks)) {
        const needle = 'operationName:"' + opName + '"';
        for (const entry of chunks) {
          const mods = entry && entry[1];
          if (!mods || typeof mods !== 'object') continue;
          for (const id of Object.keys(mods)) {
            const fn = mods[id];
            if (typeof fn !== 'function') continue;
            const src = String(fn);
            if (src.indexOf(needle) < 0) continue;
            const found = opFromModule(fn, src);
            if (found) return found;
          }
        }
      }
    } catch (e) { /* 忽略 */ }
    return null;
  }

  function gqlUrl(opName, variables) {
    const op = findGqlOp(opName);
    if (!op || !op.queryId) return null;
    const features = Object.assign({}, GQL_FEATURES, op.features || {});
    for (const k of op.featureKeys || []) {
      if (!Object.prototype.hasOwnProperty.call(features, k)) features[k] = true;
    }
    const qs = new URLSearchParams({
      variables: JSON.stringify(variables || {}),
      features: JSON.stringify(features),
    });
    if (op.fieldToggles && typeof op.fieldToggles === 'object' && Object.keys(op.fieldToggles).length) {
      qs.set('fieldToggles', JSON.stringify(op.fieldToggles));
    } else if (op.fieldToggleKeys && op.fieldToggleKeys.length) {
      const ft = {};
      for (const k of op.fieldToggleKeys) ft[k] = false;
      qs.set('fieldToggles', JSON.stringify(ft));
    }
    const prefix = op.prefix || '/i/api/graphql';
    return { url: (op.origin || location.origin) + prefix + '/' + op.queryId + '/' + opName + '?' + qs.toString() };
  }

  /* ---------------------------------------------------------------- 读取通知 / 提及 */
  async function rgFetch() {
    try {
      const ct0 = readCookie('ct0');
      if (!ct0) return { ok: false, error: '没检测到 X 登录会话，请先登录 x.com' };
      const params = new URLSearchParams({
        include_profile_interstitial_type: '1',
        include_blocking: '1',
        include_blocked_by: '1',
        include_followed_by: '1',
        include_want_retweets: '1',
        include_mute_edge: '1',
        include_can_dm: '1',
        include_can_media_tag: '1',
        include_ext_is_blue_verified: '1',
        include_ext_verified_type: '1',
        include_ext_profile_image_shape: '1',
        skip_status: '1',
        cards_platform: 'Web-12',
        include_cards: '1',
        include_ext_alt_text: 'true',
        include_ext_limited_action_results: 'true',
        include_quote_count: 'true',
        include_reply_count: '1',
        tweet_mode: 'extended',
        include_ext_views: 'true',
        count: '40',
      });
      const rest = await xRequest(location.origin + '/i/api/2/notifications/mentions.json?' + params.toString(), { method: 'GET' });
      if (rest.ok && rest.json) return { ok: true, op: 'NotificationsRest', json: rest.json };

      const spec = gqlUrl('NotificationsTimeline', { timeline_type: 'Mentions', count: 40 });
      if (spec) {
        const gql = await xRequest(spec.url, { method: 'GET' });
        if (gql.ok && gql.json) return { ok: true, op: 'NotificationsTimeline', json: gql.json };
        return { ok: false, status: gql.status, error: '读取通知失败（HTTP ' + gql.status + '），刷新 X 页面后再试' };
      }
      return { ok: false, status: rest.status, error: '读取通知失败（HTTP ' + rest.status + '），刷新 X 页面后再试' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  /* ---------------------------------------------------------------- 读取推文对话 */
  async function tweetDetail(tweetId) {
    try {
      const id = String(tweetId || '').trim();
      if (!id) return { ok: false, error: '缺少推文 id' };
      const spec = gqlUrl('TweetDetail', {
        focalTweetId: id,
        with_rux_injections: false,
        rankingMode: 'Relevance',
        includePromotedContent: false,
        withCommunity: true,
        withQuickPromoteEligibilityTweetFields: true,
        withBirdwatchNotes: true,
        withVoice: true,
      });
      if (!spec) return { ok: false, error: '没定位到 X 的 TweetDetail 接口，刷新页面后再试' };
      const res = await xRequest(spec.url, { method: 'GET' });
      if (res.ok && res.json) return { ok: true, json: res.json };
      return { ok: false, status: res.status, error: '读取推文对话失败（HTTP ' + res.status + '）' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  /* ---------------------------------------------------------------- 直接回复（CreateTweet） */
  let capturedCreateTweet = null;

  function captureCreateTweet(url, method, body) {
    try {
      if (capturedCreateTweet) return;
      const u = String(url || '');
      if (u.indexOf('/CreateTweet') < 0 || String(method || 'POST').toUpperCase() !== 'POST') return;
      let pathname = u;
      try {
        pathname = new URL(u, location.origin).pathname;
      } catch (e) { /* 忽略 */ }
      const m = pathname.match(/\/graphql\/([^/]+)\/CreateTweet/);
      if (!m) return;
      let features = null;
      try {
        const parsed = typeof body === 'string' ? JSON.parse(body) : null;
        if (parsed && parsed.features && typeof parsed.features === 'object') features = parsed.features;
      } catch (e) { /* 忽略 */ }
      capturedCreateTweet = { queryId: m[1], features };
    } catch (e) { /* 忽略 */ }
  }

  // 用户如果在页面上发过帖/回复，顺手记下 CreateTweet 的 queryId 和 features，发送时更稳
  function installCreateTweetTap() {
    try {
      if (window.__xinsightTweetTap) return;
      window.__xinsightTweetTap = true;
      const origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = function (input, init) {
          try {
            const url = typeof input === 'string' ? input : input && input.url;
            const method = (init && init.method) || (input && input.method) || 'GET';
            const body = init && typeof init.body === 'string' ? init.body : null;
            if (!internalFetchDepth) {
              if (url && String(url).indexOf('/CreateTweet') >= 0) captureCreateTweet(url, method, body);
              if (url && String(url).indexOf('/graphql/') >= 0) captureGqlRequest(url, method, body);
            }
          } catch (e) { /* 忽略 */ }
          return origFetch.apply(this, arguments);
        };
      }
      const XHR = window.XMLHttpRequest;
      if (XHR && XHR.prototype && XHR.prototype.open && XHR.prototype.send) {
        const origOpen = XHR.prototype.open;
        const origSend = XHR.prototype.send;
        XHR.prototype.open = function (method, url) {
          try { this.__xinsightCT = { method, url: String(url || '') }; } catch (e) { /* 忽略 */ }
          return origOpen.apply(this, arguments);
        };
        XHR.prototype.send = function (body) {
          try {
            const info = this.__xinsightCT;
            if (info && info.url.indexOf('/CreateTweet') >= 0) captureCreateTweet(info.url, info.method, typeof body === 'string' ? body : null);
            if (info && info.url.indexOf('/graphql/') >= 0) captureGqlRequest(info.url, info.method, typeof body === 'string' ? body : null);
          } catch (e) { /* 忽略 */ }
          return origSend.apply(this, arguments);
        };
      }
    } catch (e) { /* 忽略 */ }
  }

  function findCreateTweetOp() {
    if (capturedCreateTweet && capturedCreateTweet.queryId) {
      return {
        queryId: capturedCreateTweet.queryId,
        origin: location.origin,
        prefix: '/i/api/graphql',
        features: capturedCreateTweet.features || null,
        featureKeys: capturedCreateTweet.features ? Object.keys(capturedCreateTweet.features) : [],
      };
    }
    const op = findGqlOp('CreateTweet');
    if (op && op.queryId) return op;
    return null;
  }

  async function replyTweet(tweetId, text) {
    const cleanText = String(text || '').trim();
    const inReplyTo = String(tweetId || '').trim();
    if (!cleanText) return { ok: false, error: '回复内容为空' };
    if (!inReplyTo) return { ok: false, error: '缺少要回复的推文 id' };
    const op = findCreateTweetOp();
    if (!op || !op.queryId) {
      return { ok: false, error: '还没定位到 X 的发帖接口：先在 X 上点一下「回复」或发帖按钮，让页面加载发帖模块后再试' };
    }
    const features = Object.assign({}, GQL_FEATURES, op.features || {});
    for (const k of op.featureKeys || []) {
      if (!Object.prototype.hasOwnProperty.call(features, k)) features[k] = true;
    }
    const body = JSON.stringify({
      variables: {
        tweet_text: cleanText,
        reply: { in_reply_to_tweet_id: inReplyTo, exclude_reply_user_ids: [] },
        dark_request: false,
        media: { media_entities: [], possibly_sensitive: false },
        semantic_annotation_ids: [],
      },
      features,
      queryId: op.queryId,
    });
    const url = (op.origin || location.origin) + (op.prefix || '/i/api/graphql') + '/' + op.queryId + '/CreateTweet';
    let res = await xRequest(url, { method: 'POST', body });
    if (res.status === 404) {
      resetSigner();
      res = await xRequest(url, { method: 'POST', body });
    }
    if (!res.ok) {
      let msg = '发送失败（HTTP ' + res.status + '）';
      try {
        const e = res.json && Array.isArray(res.json.errors) && res.json.errors[0] && res.json.errors[0].message;
        if (e) msg = '发送失败：' + e;
      } catch (e) { /* 忽略 */ }
      if (res.status === 429) msg = '发送太频繁，被 X 限流了，稍后再试';
      if (res.status === 401 || res.status === 403) msg = 'X 登录态可能失效了，刷新页面后再试';
      return { ok: false, status: res.status, error: msg };
    }
    let postedId = '';
    try {
      const j = res.json || {};
      if (Array.isArray(j.errors) && j.errors[0] && j.errors[0].message && !(j.data && j.data.create_tweet)) {
        return { ok: false, error: '发送失败：' + j.errors[0].message };
      }
      const tw = j && j.data && j.data.create_tweet && j.data.create_tweet.tweet_results && j.data.create_tweet.tweet_results.result;
      if (tw && tw.rest_id) postedId = String(tw.rest_id);
    } catch (e) { /* 忽略 */ }
    return { ok: true, tweetId: postedId };
  }

  /* ---------------------------------------------------------------- 一键关注用户（面板「关注作者」） */
  async function followUser(screenName) {
    const name = String(screenName || '').replace(/^@/, '').trim();
    if (!name) return { ok: false, error: '缺少用户名', needOpen: true };
    const ct0 = readCookie('ct0');
    if (!ct0) return { ok: false, error: '没检测到 X 登录会话，请先登录 x.com', needOpen: true };

    // 1) 解析目标用户的 rest_id，并顺带判断是否已经关注
    let userId = '';
    let already = false;
    const userSpec = gqlUrl('UserByScreenName', {
      screen_name: name,
      withSafetyModeUserFields: true,
    });
    if (userSpec) {
      const res = await xRequest(userSpec.url, { method: 'GET' });
      if (res.ok && res.json) {
        try {
          const r = res.json && res.json.data && res.json.data.user && res.json.data.user.result;
          if (r) {
            userId = r.rest_id || (r.legacy && r.legacy.id_str) || '';
            already = Boolean(r.legacy && r.legacy.following);
          }
        } catch (e) { /* 忽略 */ }
      }
    }
    if (already) return { ok: true, already: true, screenName: name };
    if (!userId) return { ok: false, error: '没找到 @' + name + '，可能用户名不对或接口还没加载', needOpen: true };

    // 2) 调 Follow mutation
    const op = findGqlOp('Follow');
    if (!op || !op.queryId) return { ok: false, error: '没定位到 X 的关注接口，刷新页面后再试', needOpen: true };
    const features = Object.assign({}, GQL_FEATURES);
    for (const k of op.featureKeys || []) {
      if (!Object.prototype.hasOwnProperty.call(features, k)) features[k] = true;
    }
    const body = JSON.stringify({ variables: { user_id: userId }, features, queryId: op.queryId });
    const url = (op.origin || location.origin) + (op.prefix || '/i/api/graphql') + '/' + op.queryId + '/Follow';
    let res = await xRequest(url, { method: 'POST', body });
    if (res.status === 404) {
      resetSigner();
      res = await xRequest(url, { method: 'POST', body });
    }
    if (!res.ok) {
      let msg = '关注失败（HTTP ' + res.status + '）';
      try {
        const e = res.json && Array.isArray(res.json.errors) && res.json.errors[0] && res.json.errors[0].message;
        if (e) msg = '关注失败：' + e;
      } catch (e) { /* 忽略 */ }
      if (res.status === 429) msg = '操作太频繁，被 X 限流了，稍后再试';
      if (res.status === 401 || res.status === 403) msg = 'X 登录态可能失效了，刷新页面后再试';
      return { ok: false, error: msg, needOpen: true };
    }
    try {
      const j = res.json || {};
      if (Array.isArray(j.errors) && j.errors[0] && j.errors[0].message && !(j.data && j.data.follow)) {
        const m = String(j.errors[0].message);
        if (/already|已关注|following/i.test(m)) return { ok: true, already: true, screenName: name };
        return { ok: false, error: '关注失败：' + m, needOpen: true };
      }
    } catch (e) { /* 忽略 */ }
    return { ok: true, userId, screenName: name };
  }

  /* ---------------------------------------------------------------- 账号资料解析（纯函数，便于本地单测） */
  function formatJoined(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      return d.getFullYear() + '年' + (d.getMonth() + 1) + '月加入';
    }
    return s;
  }

  // UserByScreenName 的 data.user.result → 资料字段
  // 兼容两代结构：旧版全部在 legacy；2026 起 X 拆成 core / avatar / profile_bio /
  // location / relationship_counts 等子对象且不再返回 legacy
  function parseProfileUser(json) {
    const root = json && json.data && json.data.user && json.data.user.result;
    if (!root) return null;
    const r = root.tweet && root.tweet.rest_id ? root.tweet : root;
    const legacy = r.legacy || {};
    const core = r.core || {};
    const avatarObj = r.avatar || {};
    const bioObj = r.profile_bio || {};
    const rel = r.relationship_counts || {};
    const locRaw = r.location;
    const locNew = typeof locRaw === 'string' ? locRaw : String((locRaw && locRaw.location) || '');
    const handle = String(legacy.screen_name || core.screen_name || '').trim();
    if (!handle) return null;
    const avatarRaw = String(legacy.profile_image_url_https || avatarObj.image_url || '');
    const firstNum = (...vals) => {
      for (const v of vals) {
        if (v === null || v === undefined || v === '') continue;
        const n = Number(v);
        if (Number.isFinite(n)) return n;
      }
      return 0;
    };
    return {
      handle,
      restId: String(r.rest_id || legacy.id_str || ''),
      name: String(legacy.name || core.name || handle),
      bio: String(bioObj.description || legacy.description || core.description || ''),
      location: String(locNew || legacy.location || core.location || ''),
      joined: formatJoined(legacy.created_at || core.created_at),
      followers: firstNum(rel.followers, legacy.followers_count, legacy.normal_followers_count, core.followers_count),
      following: firstNum(rel.following, legacy.friends_count, core.friends_count),
      avatar: avatarRaw.replace(
        /_normal(\.(jpg|jpeg|png|gif|webp))$/i,
        '_400x400$1'
      ),
    };
  }

  // 单条推文 result → grabProfile 同构的 { text, created_at, url, metrics }
  function profileTweetNode(raw, handle) {
    if (!raw || typeof raw !== 'object') return null;
    const res = raw.tweet && raw.tweet.rest_id ? raw.tweet : raw;
    const legacy = res.legacy || {};
    const id = String(res.rest_id || legacy.id_str || '');
    if (!id) return null;
    const note = res.note_tweet && res.note_tweet.note_tweet_results && res.note_tweet.note_tweet_results.result;
    const text = String((note && note.text) || legacy.full_text || legacy.text || '')
      .replace(/\r/g, '')
      .trim();
    let views = 0;
    try {
      const v = res.views && res.views.count !== undefined ? res.views.count : legacy.ext && legacy.ext.views && legacy.ext.views.count;
      views = Number(v) || 0;
    } catch (e) { /* 忽略 */ }
    return {
      text: text.slice(0, 500),
      created_at: String(legacy.created_at || ''),
      url: 'https://x.com/' + String(handle || '') + '/status/' + id,
      metrics: {
        likes: Number(legacy.favorite_count) || 0,
        reposts: Number(legacy.retweet_count) || 0,
        replies: Number(legacy.reply_count) || 0,
        quotes: Number(legacy.quote_count) || 0,
        bookmarks: Number(legacy.bookmark_count) || 0,
        views: Number.isFinite(views) ? views : 0,
      },
    };
  }

  // UserTweets 的 timeline JSON → 推文数组（任意深度递归找 tweet_results.result）
  function parseProfileTweets(json, handle) {
    const out = [];
    const seenUrl = new Set();
    const seenObj = new Set();
    const walk = (obj) => {
      if (!obj || typeof obj !== 'object' || seenObj.has(obj)) return;
      seenObj.add(obj);
      if (Array.isArray(obj)) {
        for (const item of obj) walk(item);
        return;
      }
      const results = [];
      if (obj.tweet_results && obj.tweet_results.result) results.push(obj.tweet_results.result);
      if (obj.tweetResult && obj.tweetResult.result) results.push(obj.tweetResult.result);
      if (obj.tweetResults && obj.tweetResults.result) results.push(obj.tweetResults.result);
      for (const r of results) {
        const node = profileTweetNode(r, handle);
        if (!node || seenUrl.has(node.url)) continue;
        seenUrl.add(node.url);
        out.push(node);
      }
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (v && typeof v === 'object') walk(v);
      }
    };
    walk(json);
    return out.slice(0, 40);
  }

  function firstGqlError(json) {
    try {
      if (json && Array.isArray(json.errors) && json.errors.length) {
        const m = json.errors.map((e) => e && e.message).filter(Boolean)[0];
        if (m) return String(m).slice(0, 160);
      }
    } catch (e) { /* 忽略 */ }
    return '';
  }

  /* ---------------------------------------------------------------- 读取「我的」资料（任意已登录 X 页面） */
  async function fetchMyProfile(screenName) {
    const name = String(screenName || '').replace(/^@/, '').trim();
    if (!name) return { ok: false, error: '缺少你的 X 用户名' };
    const ct0 = readCookie('ct0');
    if (!ct0) return { ok: false, error: '没检测到 X 登录会话，请先登录 x.com' };
    try {
      // 1) 资料：UserByScreenName
      const userVars = { screen_name: name, withSafetyModeUserFields: true };
      let userSpec = gqlUrl('UserByScreenName', userVars);
      if (!userSpec) return { ok: false, error: '没定位到 X 的用户资料接口，刷新 X 页面后再试' };
      let userRes = await xRequest(userSpec.url, { method: 'GET' });
      if (userRes.status === 404) {
        resetSigner();
        userSpec = gqlUrl('UserByScreenName', userVars);
        if (userSpec) userRes = await xRequest(userSpec.url, { method: 'GET' });
      }
      if (!userRes.ok) {
        let msg = '读取账号资料失败（HTTP ' + userRes.status + '）';
        const gqlErr = firstGqlError(userRes.json);
        if (gqlErr) msg = '读取账号资料失败：' + gqlErr;
        if (userRes.status === 429) msg = '读取太频繁，被 X 限流了，稍后再试';
        if (userRes.status === 401 || userRes.status === 403) msg = 'X 登录态可能失效了，刷新 x.com 后再试';
        return { ok: false, status: userRes.status, error: msg };
      }
      const base = parseProfileUser(userRes.json);
      if (!base) {
        const gqlErr = firstGqlError(userRes.json);
        return {
          ok: false,
          error: gqlErr ? '没读到账号资料：' + gqlErr : '没读到账号资料，X 返回的数据结构和预期不一致',
        };
      }

      // 2) 近期帖子：UserTweets
      let tweets = [];
      let tweetsError = '';
      if (base.restId) {
        const tweetVars = {
          userId: base.restId,
          count: 40,
          includePromotedContent: false,
          withQuickPromoteEligibilityTweetFields: false,
          withVoice: true,
          withV2Timeline: true,
        };
        let tweetSpec = gqlUrl('UserTweets', tweetVars);
        if (tweetSpec) {
          let twRes = await xRequest(tweetSpec.url, { method: 'GET' });
          if (twRes.status === 404) {
            resetSigner();
            tweetSpec = gqlUrl('UserTweets', tweetVars);
            if (tweetSpec) twRes = await xRequest(tweetSpec.url, { method: 'GET' });
          }
          if (twRes.ok && twRes.json) tweets = parseProfileTweets(twRes.json, base.handle);
          else tweetsError = '帖子列表暂时没读到（HTTP ' + twRes.status + '）';
        } else {
          tweetsError = '没定位到 X 的帖子接口，刷新 X 页面后再试';
        }
      } else {
        tweetsError = '没读到账号 ID，无法读取帖子';
      }

      return {
        ok: true,
        handle: base.handle,
        name: base.name,
        avatar: base.avatar,
        bio: base.bio,
        location: base.location,
        joined: base.joined,
        followers: base.followers,
        following: base.following,
        tweets,
        myHandle: name,
        isSelf: base.handle.toLowerCase() === name.toLowerCase(),
        source: 'api',
        tweetsError,
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  /* ---------------------------------------------------------------- X Grok 免 Key 调用 */
  function grokBody(prompt) {
    return JSON.stringify({
      responses: [{ message: String(prompt || ''), sender: 1, promptSource: '', fileAttachments: [] }],
      systemPromptName: '',
      grokModelOptionId: 'grok-3-latest',
      modelMode: 'MODEL_MODE_FAST',
      conversationId: snowflakeId(),
      returnSearchResults: false,
      returnCitations: false,
      promptMetadata: { promptSource: 'NATURAL', action: 'INPUT' },
      imageGenerationCount: 0,
      requestFeatures: { eagerTweets: false, serverHistory: false },
      enableSideBySide: true,
      toolOverrides: {},
      modelConfigOverride: {},
      isTemporaryChat: true,
    });
  }

  function extractGrokChunk(raw) {
    let out = '';
    for (const line of String(raw || '').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || (t[0] !== '{' && t[0] !== '[')) continue;
      try {
        const obj = JSON.parse(t);
        const r = obj && (obj.result || obj);
        if (r && r.sender === 'ASSISTANT' && r.messageTag === 'final' && typeof r.message === 'string') {
          out += r.message;
        }
      } catch (e) { /* 忽略非 JSON 行 */ }
    }
    return out;
  }

  async function readGrokStream(res) {
    if (!res.body || !res.body.getReader) return extractGrokChunk(await res.text());
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const nl = pending.lastIndexOf('\n');
      if (nl < 0) continue;
      text += extractGrokChunk(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
    }
    if (pending.trim()) text += extractGrokChunk(pending);
    return text;
  }

  async function sendGrok(prompt, txId, signal) {
    const ct0 = readCookie('ct0');
    if (!ct0) throw new Error('没检测到 X 登录会话，请先登录 x.com');
    const headers = {
      authorization: WEB_BEARER,
      'content-type': 'text/plain;charset=UTF-8',
      accept: '*/*',
      'x-csrf-token': ct0,
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-client-language': clientLang(),
      'x-xai-request-id': uuid(),
      'x-client-transaction-id': txId,
    };
    return window.fetch.call(window, GROK_URL, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: grokBody(prompt),
      signal,
    });
  }

  async function grok(prompt, timeoutMs) {
    const ct0 = readCookie('ct0');
    if (!ct0) throw new Error('没检测到 X 登录会话，请先登录 x.com');
    const ctrl = new AbortController();
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : 60000;
    const timer = setTimeout(() => ctrl.abort(), limit);
    try {
      let txId = null;
      try {
        txId = await txIdFor('POST', GROK_PATH);
      } catch (e) {
        throw new Error('Grok 签名模块没准备好（' + ((e && e.message) || e) + '），刷新 X 页面后再试');
      }
      let res = await sendGrok(prompt, txId, ctrl.signal);
      if (res.status === 404) {
        try { if (res.body && res.body.cancel) res.body.cancel(); } catch (e) { /* 忽略 */ }
        resetSigner();
        txId = await txIdFor('POST', GROK_PATH);
        res = await sendGrok(prompt, txId, ctrl.signal);
      }
      if (!res.ok) {
        const status = res.status;
        try { if (res.body && res.body.cancel) res.body.cancel(); } catch (e) { /* 忽略 */ }
        if (status === 404) throw new Error('Grok 签名没通过：可打开一次 x.com/i/grok 发一句话，或切到自定义 API');
        if (status === 429) throw new Error('当前 X 账号的 Grok 额度已限流，稍后再试或切到自定义 API');
        if (status === 401 || status === 403) throw new Error('X 登录态可能失效了，刷新 x.com 后再试');
        throw new Error('Grok 请求失败（' + status + '），稍后再试或切到自定义 API');
      }
      const text = await readGrokStream(res);
      if (!text.trim()) throw new Error('Grok 没返回内容，稍后再试');
      return { text };
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('Grok 响应超时（' + Math.round(limit / 1000) + ' 秒），稍后再试');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---------------------------------------------------------------- 消息桥 */
  window.addEventListener('message', async (ev) => {
    if (ev.source !== window || !ev.data || ev.data.source !== 'xinsight-page-req') return;
    const { id, method, params } = ev.data;
    const reply = (payload) => {
      try {
        window.postMessage(Object.assign({ source: 'xinsight-page-res', id }, payload), location.origin);
      } catch (e) { /* 忽略 */ }
    };
    try {
      let data;
      if (method === 'grok') {
        data = await grok(params && params.prompt, params && params.timeoutMs);
      } else if (method === 'rgFetch') {
        data = await rgFetch();
      } else if (method === 'tweetDetail') {
        data = await tweetDetail(params && params.tweetId);
      } else if (method === 'replyTweet') {
        data = await replyTweet(params && params.tweetId, params && params.text);
      } else if (method === 'followUser') {
        data = await followUser(params && params.screenName);
      } else if (method === 'fetchMyProfile') {
        data = await fetchMyProfile(params && params.screenName);
      } else {
        return reply({ ok: false, error: 'unknown_method' });
      }
      reply({ ok: true, data });
    } catch (e) {
      reply({ ok: false, error: String((e && e.message) || e) });
    }
  });

  installCreateTweetTap();
  document.documentElement.dataset.xinsightPage = '1';
  window.__xinsightPageApi = {
    grok,
    rgFetch,
    tweetDetail,
    replyTweet,
    followUser,
    fetchMyProfile,
    txIdFor,
    resetSigner,
  };

  /* 供本地 Node 测试使用（浏览器里没有 module） */
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      parseProfileUser,
      profileTweetNode,
      parseProfileTweets,
      formatJoined,
      fetchMyProfile,
    };
  }
})();
