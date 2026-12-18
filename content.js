/* X 灵感雷达 · 页面读取脚本
 *
 * 只在 x.com / twitter.com 上运行：
 *   - 读取当前页面内容（帖子 / 趋势 / 时间线 / 主页资料 / 当前账号），响应侧边栏请求
 *   - 把「灵感雷达」面板嵌进 X 右侧栏（sidebarColumn）的卡片流里（像原生卡片，随右侧栏吸顶滚动），
 *     无右侧栏时退回右侧浮动面板
 *   GRAB_TWEET     当前帖子正文 + 互动数据 + 已加载的回复
 *   GRAB_TRENDS    当前页面的趋势（探索页或右侧栏）
 *   GRAB_TIMELINE  当前页面已加载的帖子（用于找热帖）
 *   GRAB_PROFILE   当前主页资料 + 最近帖子及互动数据
 *   PAGE_INFO      当前页面类型、自己的用户名
 * 只读 DOM，不发任何网络请求。
 */
(() => {
  const VERSION = '0.3.10';
  // 同版本脚本被重复注入时（manifest + 兜底注入），只补齐挂载，不重复绑定消息监听
  const ALREADY_LOADED = window.__xinsightContentLoaded === VERSION;
  window.__xinsightContentLoaded = VERSION;

  /* ---------------------------------------------------------------- 通用解析 */
  function parseCount(text) {
    if (text === null || text === undefined) return 0;
    const s = String(text).replace(/,/g, '');
    const m = s.match(/([\d.]+)\s*(万|亿|千|k|m|b)?/i);
    if (!m) return 0;
    let n = parseFloat(m[1]);
    if (!isFinite(n)) return 0;
    const unit = (m[2] || '').toLowerCase();
    if (unit === '万') n *= 1e4;
    else if (unit === '亿') n *= 1e8;
    else if (unit === '千') n *= 1e3;
    else if (unit === 'k') n *= 1e3;
    else if (unit === 'm') n *= 1e6;
    else if (unit === 'b') n *= 1e9;
    return Math.round(n);
  }

  function textOf(node) {
    if (!node) return '';
    const raw = node.innerText !== undefined ? node.innerText : node.textContent;
    return String(raw || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n');
  }

  function absUrl(href) {
    try {
      return new URL(href, location.origin).href;
    } catch (e) {
      return href || '';
    }
  }

  function tweetTextOf(article) {
    const nodes = Array.from(article.querySelectorAll('[data-testid="tweetText"]'));
    return nodes
      .map((n) => textOf(n))
      .filter(Boolean)
      .join('\n');
  }

  function parseNameBlock(el) {
    if (!el) return { name: '', handle: '' };
    const raw = textOf(el);
    const hm = raw.match(/@([A-Za-z0-9_]+)/);
    const handle = hm ? hm[1] : '';
    let name = '';
    for (let line of raw.split('\n')) {
      line = line
        .replace(/@[A-Za-z0-9_]+/g, ' ')
        .replace(/[·•]/g, ' ')
        .replace(/\d+\s*(?:小时|分钟|秒|分|时|天|s|m|h|d)/gi, ' ')
        .replace(/^[\s\-–—]+|[\s\-–—]+$/g, '')
        .trim();
      if (line) {
        name = line;
        break;
      }
    }
    return { name, handle };
  }

  function authorOf(article) {
    return parseNameBlock(article.querySelector('[data-testid="User-Name"]'));
  }

  const METRIC_PATTERNS = [
    ['replies', /(?:reply|replies|回复|回覆)/i],
    ['reposts', /(?:repost|reposts|retweet|retweets|转推|轉推|转发|轉發)/i],
    ['likes', /(?:like|likes|喜欢|喜歡|赞|讚)/i],
    ['bookmarks', /(?:bookmark|bookmarks|书签|書籤)/i],
    ['views', /(?:view|views|查看|浏览|瀏覽)/i],
  ];

  function metricKeyOf(label) {
    for (const [key, re] of METRIC_PATTERNS) {
      if (re.test(label)) return key;
    }
    return '';
  }

  function metricsOf(article) {
    const out = { replies: 0, reposts: 0, likes: 0, views: 0, bookmarks: 0 };
    const seen = {};
    const nodes = article.querySelectorAll('button[aria-label], a[aria-label]');
    for (const el of nodes) {
      const label = el.getAttribute('aria-label') || '';
      const key = metricKeyOf(label);
      if (!key || seen[key]) continue;
      // 只看带数字的标签，避免把 "Like" 这种无数字按钮当成 0
      if (!/\d/.test(label)) continue;
      seen[key] = true;
      out[key] = parseCount(label);
    }
    // 兜底：按钮 / 链接里的数字文本
    const fallback = {
      replies: 'button[data-testid="reply"]',
      reposts: 'button[data-testid="retweet"], button[data-testid="unretweet"]',
      likes: 'button[data-testid="like"], button[data-testid="unlike"]',
      bookmarks: 'button[data-testid="bookmark"]',
    };
    for (const key of Object.keys(fallback)) {
      if (seen[key]) continue;
      const el = article.querySelector(fallback[key]);
      if (el) out[key] = parseCount(textOf(el));
    }
    if (!seen.views) {
      const analytics = article.querySelector('a[href*="/analytics"]');
      if (analytics) {
        out.views = parseCount(textOf(analytics) || analytics.getAttribute('aria-label') || '');
      }
    }
    return out;
  }

  /* ---------------------------------------------------------------- 页面类型 */
  function getMyHandle() {
    const link = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    if (link) {
      const href = link.getAttribute('href') || '';
      const m = href.match(/^\/([A-Za-z0-9_]+)/);
      if (m) return m[1];
    }
    const switcher = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    if (switcher) {
      const m = textOf(switcher).match(/@([A-Za-z0-9_]+)/);
      if (m) return m[1];
    }
    return '';
  }

  function getMe() {
    let handle = getMyHandle();
    let name = '';
    let avatar = '';
    const sw = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    if (sw) {
      const img = sw.querySelector('img');
      if (img) avatar = img.getAttribute('src') || '';
      const parsed = parseNameBlock(sw);
      if (parsed.name) name = parsed.name;
      if (!handle) {
        const hm = textOf(sw).match(/@([A-Za-z0-9_]+)/);
        if (hm) handle = hm[1];
      }
    }
    return { handle, name, avatar };
  }

  function pageKind() {
    const path = location.pathname;
    if (/^\/[^/]+\/status(?:es)?\/\d+/.test(path) || /^\/i\/status\/\d+/.test(path)) return 'status';
    if (/^\/explore/.test(path) || /^\/search/.test(path)) return 'explore';
    if (/^\/home/.test(path) || path === '/' || /^\/i\//.test(path)) return 'home';
    if (/^\/[A-Za-z0-9_]+\/?(?:with_replies|media|likes|articles|highlights)?\/?$/.test(path)) {
      const first = path.split('/')[1] || '';
      if (first && !['notifications', 'messages', 'settings', 'compose', 'bookmarks', 'lists', 'communities', 'jobs', 'premium'].includes(first)) {
        return 'profile';
      }
    }
    return 'other';
  }

  /* ---------------------------------------------------------------- 帖子拆解 */
  function grabTweet() {
    const m = location.pathname.match(/^\/([^/]+)\/status(?:es)?\/(\d+)/);
    const pageUrl = m
      ? 'https://x.com/' + (m[1] === 'i' ? 'i' : m[1]) + '/status/' + m[2]
      : location.href;
    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    if (!articles.length) {
      return { ok: false, url: pageUrl, error: '页面上没找到帖子（可能还在加载，稍等再点「重新读取」）' };
    }
    const first = articles[0];
    const text = tweetTextOf(first);
    if (!text) {
      return { ok: false, url: pageUrl, error: '没读到帖子正文（可能页面结构变了，或这帖没有文字）' };
    }
    const author = authorOf(first);
    const timeEl = first.querySelector('time[datetime]');
    const comments = [];
    const seen = new Set([text]);
    for (let i = 1; i < articles.length; i++) {
      const t = tweetTextOf(articles[i]);
      if (!t || seen.has(t)) continue;
      seen.add(t);
      const au = authorOf(articles[i]);
      comments.push(au.handle ? '@' + au.handle + '：' + t : t);
      if (comments.length >= 100) break;
    }
    return {
      ok: true,
      url: pageUrl,
      tweetId: m ? m[2] : '',
      author: {
        name: author.name,
        handle: author.handle || (m && m[1] !== 'i' ? m[1] : ''),
      },
      text,
      created_at: timeEl ? timeEl.getAttribute('datetime') || '' : '',
      metrics: metricsOf(first),
      comments,
    };
  }

  /* ---------------------------------------------------------------- 趋势热点 */
  function parseTrendBlock(lines) {
    const clean = lines
      .map((s) => s.trim())
      .filter((s) => s && s !== '·' && s !== '•')
      .filter((s) => !/^(promoted|推广|廣告|广告|ad)$/i.test(s))
      .filter((s) => !/^\d+[smhd]$/.test(s));
    if (!clean.length) return null;
    let postsLine = '';
    for (const line of clean) {
      if (/\d/.test(line) && /(?:posts?|帖子|貼文|tweets?|讨论|討論)/i.test(line)) {
        postsLine = line;
        break;
      }
    }
    const rest = clean.filter((l) => l !== postsLine);
    if (!rest.length) return null;
    const name = rest[rest.length - 1];
    const category = rest.length >= 2 ? rest.slice(0, rest.length - 1).join(' · ') : '';
    return { name, category, posts: parseCount(postsLine) };
  }

  function grabTrends() {
    const out = [];
    const seen = new Set();
    const push = (item) => {
      if (!item || !item.name || item.name.length < 2) return;
      const key = item.name.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(item);
    };

    // 主路径：X 的趋势单元格
    for (const el of document.querySelectorAll('[data-testid="trend"]')) {
      const item = parseTrendBlock(textOf(el).split('\n'));
      if (!item) continue;
      const a = el.querySelector('a[href]');
      push({
        name: item.name,
        category: item.category,
        posts: item.posts,
        url: a ? absUrl(a.getAttribute('href')) : '',
      });
    }

    // 兜底：右侧栏 / 探索页里指向搜索或趋势页的链接
    if (!out.length) {
      const anchors = document.querySelectorAll(
        '[data-testid="sidebarColumn"] a[href*="/search?q="], [data-testid="primaryColumn"] a[href*="/search?q="], a[href*="/i/trending/"]'
      );
      for (const a of anchors) {
        const item = parseTrendBlock(textOf(a).split('\n'));
        if (!item) continue;
        if (/^(show more|显示更多|查看全部)/i.test(item.name)) continue;
        push({ name: item.name, category: item.category, posts: item.posts, url: absUrl(a.getAttribute('href')) });
      }
    }

    return { ok: true, trends: out.slice(0, 30), page: location.pathname };
  }

  /* ---------------------------------------------------------------- 时间线帖子 */
  function grabTimeline() {
    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]')).slice(0, 40);
    const out = [];
    const seen = new Set();
    for (const a of articles) {
      const text = tweetTextOf(a);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      const author = authorOf(a);
      const timeEl = a.querySelector('time[datetime]');
      const link = timeEl ? timeEl.closest('a') : null;
      out.push({
        text: text.slice(0, 600),
        author: { name: author.name, handle: author.handle },
        created_at: timeEl ? timeEl.getAttribute('datetime') || '' : '',
        url: link ? absUrl(link.getAttribute('href')) : '',
        metrics: metricsOf(a),
      });
      if (out.length >= 30) break;
    }
    return { ok: true, tweets: out, page: location.pathname };
  }

  /* ---------------------------------------------------------------- 主页数据 */
  function grabProfile() {
    const path = location.pathname;
    const m =
      path.match(/^\/([A-Za-z0-9_]+)\/?$/) ||
      path.match(/^\/([A-Za-z0-9_]+)\/(?:with_replies|media|likes|articles|highlights)\/?$/);
    const handleFromUrl = m ? m[1] : '';
    const main = document.querySelector('[data-testid="primaryColumn"]') || document;
    const nameEl = main.querySelector('[data-testid="UserName"]');
    let name = '';
    let handle = handleFromUrl;
    if (nameEl) {
      const parsed = parseNameBlock(nameEl);
      if (parsed.handle) handle = parsed.handle;
      name = parsed.name;
    }
    const followersEl = main.querySelector('a[href$="/verified_followers"], a[href$="/followers"]');
    const followingEl = main.querySelector('a[href$="/following"]');
    const bioEl = main.querySelector('[data-testid="UserDescription"]');
    const locEl = main.querySelector('[data-testid="UserLocation"]');
    const joinEl = main.querySelector('[data-testid="UserJoinDate"]');

    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]')).slice(0, 30);
    const tweets = [];
    const seen = new Set();
    for (const a of articles) {
      const text = tweetTextOf(a);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      const timeEl = a.querySelector('time[datetime]');
      const link = timeEl ? timeEl.closest('a') : null;
      tweets.push({
        text: text.slice(0, 500),
        created_at: timeEl ? timeEl.getAttribute('datetime') || '' : '',
        url: link ? absUrl(link.getAttribute('href')) : '',
        metrics: metricsOf(a),
      });
    }

    const avatarEl =
      main.querySelector('[data-testid^="UserAvatar-Container"] img') ||
      document.querySelector('[data-testid^="UserAvatar-Container"] img');
    const avatar = avatarEl ? avatarEl.getAttribute('src') || '' : '';

    const myHandle = getMyHandle();
    return {
      ok: true,
      handle,
      name,
      avatar,
      bio: textOf(bioEl),
      location: textOf(locEl),
      joined: textOf(joinEl),
      followers: parseCount(textOf(followersEl)),
      following: parseCount(textOf(followingEl)),
      tweets,
      myHandle,
      isSelf: Boolean(myHandle) && myHandle.toLowerCase() === String(handle || '').toLowerCase(),
    };
  }

  /* ---------------------------------------------------------------- 页面主环境桥接 */
  function pageScriptReady() {
    return Boolean(document.documentElement && document.documentElement.dataset.xinsightPage === '1');
  }

  function ensurePageScript() {
    if (pageScriptReady()) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'INJECT_PAGE_API' }, () => {
          // 读取 lastError 避免控制台报未处理错误；注入失败时后续 postMessage 会超时提示
          void (chrome.runtime && chrome.runtime.lastError);
          resolve();
        });
      } catch (e) {
        resolve();
      }
    });
  }

  function pageCall(method, params, timeout) {
    return ensurePageScript().then(
      () =>
        new Promise((resolve) => {
          const id = 'xs' + Date.now() + Math.random().toString(36).slice(2, 8);
          let settled = false;
          const finish = (res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            window.removeEventListener('message', onMessage);
            resolve(res);
          };
          const limit = Number(timeout) > 0 ? Number(timeout) : 20000;
          const timer = setTimeout(
            () => finish({ ok: false, error: 'X 页面脚本响应超时，刷新 X 页面后再试' }),
            limit
          );
          function onMessage(ev) {
            if (ev.source !== window || !ev.data) return;
            if (ev.data.source !== 'xinsight-page-res' || ev.data.id !== id) return;
            finish(ev.data);
          }
          window.addEventListener('message', onMessage);
          window.postMessage({ source: 'xinsight-page-req', id, method, params: params || {} }, location.origin);
        })
    );
  }

  /* ---------------------------------------------------------------- 页内嵌入面板 */
  // 优先把面板嵌进 X 右侧栏（sidebarColumn）的卡片流里，像原生卡片一样随右侧栏吸顶滚动；
  // 找不到右侧栏（窄屏 / 无侧栏页面）时退回右侧浮动面板。
  const OVERLAY_ID = 'xinsight-overlay-root';
  const STYLE_ID = 'xinsight-overlay-style';
  const EMBED_GAP = 12;
  let overlay = null;
  let panelOpen = false;
  let embedMode = 'floating'; // 'embedded' | 'floating'
  let mountObserver = null;
  let syncTimer = 0;

  function injectOverlayStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${OVERLAY_ID} { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; }
      #${OVERLAY_ID} .xsi-hidden { display: none !important; }
      #${OVERLAY_ID}.xsi-floating { position: fixed; inset: 0; pointer-events: none; z-index: 2147483000; }
      #${OVERLAY_ID}.xsi-floating .xsi-bar { display: none; }
      #${OVERLAY_ID} .xsi-wrap { display: flex; flex-direction: column; overflow: hidden; background: #f6f7fb; }
      #${OVERLAY_ID} .xsi-frame { flex: 1 1 auto; min-height: 0; width: 100%; height: 100%; border: 0; display: block; background: transparent; }
      /* —— 浮动模式（无右侧栏时兜底） —— */
      #${OVERLAY_ID}.xsi-floating .xsi-wrap { position: fixed; top: 12px; right: 12px; height: min(880px, calc(100vh - 24px)); width: 408px; max-width: calc(100vw - 24px); pointer-events: auto; border-radius: 18px; box-shadow: 0 24px 64px rgba(15, 23, 42, .32), 0 2px 10px rgba(15, 23, 42, .14); transform: translateX(calc(100% + 32px)) scale(.98); opacity: 0; transition: transform .32s cubic-bezier(.22,.9,.26,1), opacity .22s ease; will-change: transform, opacity; }
      #${OVERLAY_ID}.xsi-floating.xsi-open .xsi-wrap { transform: translateX(0) scale(1); opacity: 1; }
      #${OVERLAY_ID}.xsi-floating .xsi-strip { display: none !important; }
      #${OVERLAY_ID} .xsi-peek { position: fixed; top: 50%; right: 18px; transform: translateY(-50%) translateX(14px); display: inline-flex; align-items: center; gap: 7px; padding: 9px 13px; border: none; border-radius: 999px; background: linear-gradient(135deg, #1d9bf0, #2563eb); color: #fff; font-size: 12px; font-weight: 700; letter-spacing: .2px; cursor: pointer; pointer-events: auto; opacity: 0; visibility: hidden; box-shadow: 0 10px 26px rgba(37, 99, 235, .38); transition: right .32s cubic-bezier(.22,.9,.26,1), transform .25s ease, opacity .2s ease, visibility .2s; font-family: inherit; }
      #${OVERLAY_ID}.xsi-floating.xsi-open .xsi-peek { right: 432px; }
      #${OVERLAY_ID} .xsi-peek.xsi-show { opacity: 1; visibility: visible; transform: translateY(-50%) translateX(0); }
      #${OVERLAY_ID} .xsi-peek:hover { filter: brightness(1.06); }
      #${OVERLAY_ID} .xsi-peek-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #ff4d6d; animation: xsiPulse 1.8s infinite; }
      @keyframes xsiPulse { 0% { box-shadow: 0 0 0 0 rgba(255, 77, 109, .65); } 70% { box-shadow: 0 0 0 8px rgba(255, 77, 109, 0); } 100% { box-shadow: 0 0 0 0 rgba(255, 77, 109, 0); } }
      @media (max-width: 520px) {
        #${OVERLAY_ID}.xsi-floating .xsi-wrap { width: calc(100vw - 16px); right: 8px; top: 8px; height: calc(100vh - 16px); }
        #${OVERLAY_ID}.xsi-floating.xsi-open .xsi-peek { right: 20px; top: auto; bottom: 24px; }
      }
      /* —— 嵌入 X 右侧栏 —— */
      #${OVERLAY_ID}.xsi-embedded { display: block; position: sticky; z-index: 1; width: 100%; margin: 0 0 16px 0; box-sizing: border-box; }
      #${OVERLAY_ID}.xsi-embedded .xsi-bar { display: flex; align-items: center; gap: 10px; padding: 11px 14px; border-radius: 16px; background: #fff; border: 1px solid rgba(15, 23, 42, .08); box-shadow: 0 1px 3px rgba(15, 23, 42, .06); cursor: pointer; user-select: none; outline: none; transition: background .15s ease, border-color .15s ease, box-shadow .15s ease; }
      #${OVERLAY_ID}.xsi-embedded .xsi-bar:hover, #${OVERLAY_ID}.xsi-embedded .xsi-bar:focus-visible { background: #f8fafc; border-color: rgba(37, 99, 235, .35); box-shadow: 0 4px 14px rgba(37, 99, 235, .12); }
      #${OVERLAY_ID}.xsi-embedded.xsi-open .xsi-bar { display: none; }
      #${OVERLAY_ID} .xsi-bar-logo { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 9px; background: linear-gradient(135deg, #1d9bf0, #2563eb); color: #fff; font-weight: 800; font-size: 15px; box-shadow: 0 3px 10px rgba(37, 99, 235, .3); }
      #${OVERLAY_ID} .xsi-bar-text { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.25; }
      #${OVERLAY_ID} .xsi-bar-title { font-size: 14px; font-weight: 700; color: #0f172a; }
      #${OVERLAY_ID} .xsi-bar-sub { font-size: 11.5px; color: #64748b; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #${OVERLAY_ID} .xsi-bar-badge { flex: none; padding: 3px 8px; border-radius: 999px; background: linear-gradient(135deg, #ff4d6d, #e11d48); color: #fff; font-size: 11px; font-weight: 700; white-space: nowrap; }
      #${OVERLAY_ID} .xsi-bar-arrow { flex: none; color: #94a3b8; font-size: 18px; line-height: 1; }
      #${OVERLAY_ID}.xsi-embedded .xsi-wrap { display: none; position: relative; width: 100%; height: var(--xsi-h, 680px); max-height: var(--xsi-max-h, calc(100vh - 120px)); border-radius: 16px; border: 1px solid rgba(15, 23, 42, .1); box-shadow: 0 2px 10px rgba(15, 23, 42, .08); }
      #${OVERLAY_ID}.xsi-embedded.xsi-open .xsi-wrap { display: flex; }
      #${OVERLAY_ID}.xsi-embedded .xsi-peek { display: none !important; }
      #${OVERLAY_ID} .xsi-strip { flex: none; display: flex; align-items: center; gap: 7px; padding: 7px 12px; background: linear-gradient(90deg, #eff6ff, #f5f3ff); border-bottom: 1px solid #dbeafe; color: #1d4ed8; font-size: 12px; font-weight: 600; cursor: pointer; }
      #${OVERLAY_ID} .xsi-strip-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #${OVERLAY_ID} .xsi-strip-go { flex: none; font-weight: 700; }
      @media (prefers-color-scheme: dark) {
        #${OVERLAY_ID} .xsi-wrap { background: #0b1120; }
        #${OVERLAY_ID}.xsi-embedded .xsi-bar { background: #111827; border-color: #1f2937; }
        #${OVERLAY_ID}.xsi-embedded .xsi-bar:hover, #${OVERLAY_ID}.xsi-embedded .xsi-bar:focus-visible { background: #172033; border-color: rgba(96, 165, 250, .45); }
        #${OVERLAY_ID} .xsi-bar-title { color: #e5e7eb; }
        #${OVERLAY_ID} .xsi-bar-sub { color: #94a3b8; }
        #${OVERLAY_ID} .xsi-strip { background: #172554; border-bottom-color: #1e3a8a; color: #93c5fd; }
      }
      /* —— 页内待回复提示卡片（独立浮层，像单独弹出的提醒） —— */
      #xinsight-tip-root { position: fixed; left: 12px; top: 12px; right: auto; bottom: auto; z-index: 2147483000; width: 344px; max-width: calc(100vw - 24px); font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; }
      #xinsight-tip-root.xsi-tip-hidden { display: none; }
      #xinsight-tip-root .xsi-tip-card { background: #fff; border: 1px solid rgba(15, 23, 42, .08); border-radius: 16px; box-shadow: 0 18px 48px rgba(15, 23, 42, .22), 0 2px 8px rgba(15, 23, 42, .08); padding: 12px 14px 11px; color: #0f172a; animation: xsiTipIn .22s cubic-bezier(.22,.9,.26,1) both; }
      @keyframes xsiTipIn { from { opacity: 0; transform: translateY(10px) scale(.98); } to { opacity: 1; transform: none; } }
      #xinsight-tip-root .xsi-tip-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      #xinsight-tip-root .xsi-tip-title { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 800; color: #0f172a; }
      #xinsight-tip-root .xsi-tip-dot { width: 7px; height: 7px; border-radius: 50%; background: #1d9bf0; box-shadow: 0 0 0 3px rgba(29, 155, 240, .18); flex: none; }
      #xinsight-tip-root .xsi-tip-count { font-size: 11px; font-weight: 600; color: #64748b; }
      #xinsight-tip-root .xsi-tip-head-btns { display: inline-flex; align-items: center; gap: 4px; flex: none; }
      #xinsight-tip-root .xsi-tip-next, #xinsight-tip-root .xsi-tip-close { border: none; background: none; color: #64748b; font-family: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; padding: 2px 6px; border-radius: 6px; }
      #xinsight-tip-root .xsi-tip-next:hover, #xinsight-tip-root .xsi-tip-close:hover { background: #f1f5f9; color: #0f172a; }
      #xinsight-tip-root .xsi-tip-meta { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 12px; font-weight: 700; color: #0f172a; }
      #xinsight-tip-root .xsi-tip-risk { padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 700; }
      #xinsight-tip-root .xsi-risk-bot { background: #fef3c7; color: #b45309; }
      #xinsight-tip-root .xsi-risk-spam { background: #fee2e2; color: #b91c1c; }
      #xinsight-tip-root .xsi-risk-review { background: #e0f2fe; color: #0369a1; }
      #xinsight-tip-root .xsi-tip-text { margin-top: 5px; font-size: 13px; line-height: 1.5; color: #0f172a; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap; word-break: break-word; }
      #xinsight-tip-root .xsi-tip-parent { margin-top: 4px; font-size: 11.5px; color: #64748b; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #xinsight-tip-root .xsi-tip-draft { display: block; width: 100%; margin-top: 8px; box-sizing: border-box; border: 1px solid #dbe4f0; border-radius: 10px; padding: 8px 10px; font-family: inherit; font-size: 12.5px; line-height: 1.5; color: #0f172a; background: #f8fafc; resize: vertical; min-height: 62px; outline: none; }
      #xinsight-tip-root .xsi-tip-draft:focus { border-color: #1d9bf0; background: #fff; box-shadow: 0 0 0 3px rgba(29, 155, 240, .12); }
      #xinsight-tip-root .xsi-tip-actions { display: flex; align-items: center; gap: 6px; margin-top: 9px; flex-wrap: wrap; }
      #xinsight-tip-root .xsi-tip-send { border: none; border-radius: 999px; background: linear-gradient(135deg, #1d9bf0, #2563eb); color: #fff; font-family: inherit; font-size: 12.5px; font-weight: 700; padding: 7px 14px; cursor: pointer; box-shadow: 0 4px 12px rgba(37, 99, 235, .28); transition: filter .15s ease; }
      #xinsight-tip-root .xsi-tip-send:hover { filter: brightness(1.06); }
      #xinsight-tip-root .xsi-tip-send:disabled { opacity: .6; cursor: default; }
      #xinsight-tip-root .xsi-tip-send.xsi-confirm { background: linear-gradient(135deg, #f97316, #ea580c); box-shadow: 0 4px 12px rgba(234, 88, 12, .3); }
      #xinsight-tip-root .xsi-tip-copy, #xinsight-tip-root .xsi-tip-skip { border: none; border-radius: 999px; background: #f1f5f9; color: #475569; font-family: inherit; font-size: 12px; font-weight: 600; padding: 6px 10px; cursor: pointer; }
      #xinsight-tip-root .xsi-tip-copy:hover, #xinsight-tip-root .xsi-tip-skip:hover { background: #e0f2fe; color: #0369a1; }
      #xinsight-tip-root .xsi-tip-open { border: none; background: none; color: #2563eb; font-family: inherit; font-size: 12px; font-weight: 600; padding: 6px 4px; cursor: pointer; margin-left: auto; }
      #xinsight-tip-root .xsi-tip-open:hover { text-decoration: underline; }
      #xinsight-tip-root .xsi-tip-msg { margin-top: 6px; font-size: 11.5px; color: #64748b; line-height: 1.4; }
      #xinsight-tip-root .xsi-tip-msg.xsi-ok { color: #15803d; }
      #xinsight-tip-root .xsi-tip-msg.xsi-warn { color: #b45309; }
      #xinsight-tip-root .xsi-hidden { display: none !important; }
      @media (prefers-color-scheme: dark) {
        #xinsight-tip-root .xsi-tip-card { background: #111827; border-color: #1f2937; color: #e5e7eb; box-shadow: 0 18px 48px rgba(0, 0, 0, .5); }
        #xinsight-tip-root .xsi-tip-title, #xinsight-tip-root .xsi-tip-meta, #xinsight-tip-root .xsi-tip-text { color: #e5e7eb; }
        #xinsight-tip-root .xsi-tip-next:hover, #xinsight-tip-root .xsi-tip-close:hover { background: #1f2937; color: #e5e7eb; }
        #xinsight-tip-root .xsi-tip-draft { background: #0f172a; border-color: #1f2937; color: #e5e7eb; }
        #xinsight-tip-root .xsi-tip-draft:focus { background: #0b1120; border-color: #60a5fa; }
        #xinsight-tip-root .xsi-tip-copy, #xinsight-tip-root .xsi-tip-skip { background: #1f2937; color: #cbd5e1; }
        #xinsight-tip-root .xsi-tip-copy:hover, #xinsight-tip-root .xsi-tip-skip:hover { background: #172554; color: #93c5fd; }
        #xinsight-tip-root .xsi-tip-open { color: #60a5fa; }
        #xinsight-tip-root .xsi-risk-bot { background: #451a03; color: #fbbf24; }
        #xinsight-tip-root .xsi-risk-spam { background: #450a0a; color: #f87171; }
        #xinsight-tip-root .xsi-risk-review { background: #082f49; color: #7dd3fc; }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function buildOverlayRoot() {
    const root = document.createElement('div');
    root.id = OVERLAY_ID;
    root.className = 'xsi-floating';
    root.dataset.xsiVersion = VERSION;
    root.innerHTML = [
      '<div class="xsi-bar" role="button" tabindex="0" title="打开 X 灵感雷达">',
      '  <span class="xsi-bar-logo">X</span>',
      '  <span class="xsi-bar-text"><span class="xsi-bar-title">灵感雷达</span><span class="xsi-bar-sub">拆解 · 热点 · 回复巡检</span></span>',
      '  <span class="xsi-bar-badge xsi-hidden"></span>',
      '  <span class="xsi-bar-arrow">›</span>',
      '</div>',
      '<div class="xsi-wrap">',
      '  <div class="xsi-strip xsi-hidden"><span class="xsi-peek-dot"></span><span class="xsi-strip-text"></span><span class="xsi-strip-go">去处理 →</span></div>',
      '</div>',
      '<button type="button" class="xsi-peek" title="有新的回复草稿待处理"><span class="xsi-peek-dot"></span><span class="xsi-peek-text"></span></button>',
    ].join('');
    return root;
  }

  function bindOverlay(root, o) {
    if (root.dataset.xsiBound === '1') return;
    root.dataset.xsiBound = '1';
    if (o.bar) {
      o.bar.addEventListener('click', () => setPanelOpen(true));
      o.bar.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          setPanelOpen(true);
        }
      });
    }
    if (o.peek) {
      o.peek.addEventListener('click', () => {
        if (!panelOpen) setPanelOpen(true, 'reply');
        else postToPanel({ type: 'open-tab', tab: 'reply' });
      });
    }
    if (o.strip) {
      o.strip.addEventListener('click', () => {
        if (!panelOpen) setPanelOpen(true, 'reply');
        else postToPanel({ type: 'open-tab', tab: 'reply' });
      });
    }
    window.addEventListener('message', (ev) => {
      if (!ev.data || ev.data.source !== 'xinsight-panel') return;
      const cur = overlay;
      if (!cur || !cur.frame || ev.source !== cur.frame.contentWindow) return;
      if (ev.data.type === 'close') setPanelOpen(false);
      else if (ev.data.type === 'ready') {
        if (cur.open) postToPanel({ type: 'opened' });
      }
    });
  }

  function ensureOverlay() {
    if (overlay && overlay.root && overlay.root.isConnected) {
      overlay.root.classList.toggle('xsi-open', panelOpen);
      overlay.open = panelOpen;
      return overlay;
    }
    injectOverlayStyle();
    let root = document.getElementById(OVERLAY_ID);
    if (root && root.dataset.xsiVersion !== VERSION) {
      // 旧版本脚本留下的节点，重建以免事件 / iframe 失效
      root.remove();
      root = null;
    }
    if (!root) {
      root = buildOverlayRoot();
      (document.body || document.documentElement).appendChild(root);
      embedMode = 'floating'; // 新节点先按浮动样式创建，由 syncMount 决定是否嵌入右侧栏
    }
    if (panelOpen) root.classList.add('xsi-open');
    const frame = root.querySelector('iframe.xsi-frame');
    const o = {
      root,
      bar: root.querySelector('.xsi-bar'),
      barBadge: root.querySelector('.xsi-bar-badge'),
      wrap: root.querySelector('.xsi-wrap'),
      strip: root.querySelector('.xsi-strip'),
      stripText: root.querySelector('.xsi-strip-text'),
      peek: root.querySelector('.xsi-peek'),
      peekText: root.querySelector('.xsi-peek-text'),
      frame: frame || null,
      loaded: Boolean(frame),
      open: panelOpen,
      count: 0,
      pendingTab: '',
    };
    overlay = o;
    bindOverlay(root, o);
    refreshPeekCount();
    if (panelOpen) ensureFrame();
    return o;
  }

  /* —— X 右侧栏定位：sidebarColumn > 粘性容器 > 卡片栈 ——
   * 搜索框是卡片栈里 position:fixed/sticky 的第一项，后面跟一个等高占位块。
   * 把面板插在占位块之后、并用 position:sticky 吸附在搜索框下方，
   * X 原生卡片滚动时从面板下方经过，面板始终可见且像原生卡片一样在页内。 */
  function findSearchBar(col) {
    const form = col.querySelector('form[role="search"]') || col.querySelector('[data-testid="SearchBox_Search_Input"]');
    if (!form) return null;
    let el = form;
    while (el && el !== col) {
      const pos = getComputedStyle(el).position;
      if (pos === 'fixed') return el;
      if (pos === 'sticky') {
        const r = el.getBoundingClientRect();
        if (r.height >= 24 && r.height <= 120) return el;
      }
      el = el.parentElement;
    }
    // x-web 中搜索框可能为普通流式块，沿父链找 col 内与其它卡片同级的搜索栏容器
    let candidate = null;
    el = form;
    while (el && el !== col) {
      const p = el.parentElement;
      if (p && p.children.length >= 2 && p.getBoundingClientRect().width >= 240) {
        const r = el.getBoundingClientRect();
        if (r.height >= 24 && r.height <= 120) candidate = el;
      }
      el = p;
    }
    return candidate;
  }

  function findSidebarColumn() {
    const byTestId = document.querySelector('[data-testid="sidebarColumn"]');
    if (byTestId) return byTestId;
    if (typeof window === 'undefined' || window.innerWidth < 980) return null;
    const primary = document.querySelector('[data-testid="primaryColumn"]');
    const header = document.querySelector('header');
    const seeds = [...document.querySelectorAll('aside, [role="complementary"], form[role="search"], [data-testid="SearchBox_Search_Input"]')];
    for (const seed of seeds) {
      if ((header && header.contains(seed)) || (primary && primary.contains(seed))) continue;
      if (seed.closest && seed.closest('nav')) continue;
      const seedMain = seed.closest && seed.closest('main');
      if (seedMain && seedMain.getBoundingClientRect().width <= 760) continue;
      let el = seed;
      let best = null;
      while (el && el.tagName !== 'MAIN' && el !== document.body && el !== document.documentElement) {
        const r = el.getBoundingClientRect();
        if (r.width >= 260 && r.width <= 480 && r.left >= window.innerWidth * 0.5) best = el;
        el = el.parentElement;
      }
      if (best) return best;
    }
    return null;
  }

  function embedTop() {
    const col = findSidebarColumn();
    const bar = col && findSearchBar(col);
    const pos = bar ? getComputedStyle(bar).position : '';
    const pinned = pos === 'fixed' || pos === 'sticky';
    const rawBottom = pinned && bar ? bar.getBoundingClientRect().bottom : 0;
    const bottom = rawBottom > 0 && rawBottom <= 160 ? rawBottom : 0;
    return Math.round(bottom) + EMBED_GAP;
  }

  function applyEmbedMetrics() {
    const o = overlay;
    if (!o || !o.root || embedMode !== 'embedded') return;
    const root = o.root;
    const top = embedTop();
    const maxH = Math.max(300, window.innerHeight - top - 16);
    const h = Math.min(720, maxH);
    if (root.style.top !== top + 'px') root.style.top = top + 'px';
    if (root.style.getPropertyValue('--xsi-max-h') !== maxH + 'px') root.style.setProperty('--xsi-max-h', maxH + 'px');
    if (root.style.getPropertyValue('--xsi-h') !== h + 'px') root.style.setProperty('--xsi-h', h + 'px');
  }

  function findSidebarSlot() {
    const col = findSidebarColumn();
    if (!col || !col.isConnected) return null;
    const colRect = col.getBoundingClientRect();
    if (colRect.width < 260) return null;
    const hostRoot = overlay && overlay.root;

    // 首选：搜索框（及其占位块）正下方
    const bar = findSearchBar(col);
    if (bar && bar.parentElement && bar.parentElement.getBoundingClientRect().width >= 240) {
      let after = bar;
      const next = bar.nextElementSibling;
      if (next && next !== hostRoot && next.children.length === 0) after = next; // 搜索框的占位块
      return { container: bar.parentElement, after };
    }

    // 优先定位 sidebarColumn 内带 position:sticky 的滚动跟随容器
    const stickyRoot = [...col.querySelectorAll('div')].find((d) => {
      const pos = getComputedStyle(d).position;
      return pos === 'sticky' && d.getBoundingClientRect().width >= 240;
    }) || col;

    // 只匹配顶层卡片（aside / section / article）
    const cards = stickyRoot.querySelectorAll('aside, section, article');
    let firstCard = null;
    for (const c of cards) {
      if (c !== col && c.getBoundingClientRect().width >= 200) {
        firstCard = c;
        break;
      }
    }
    if (firstCard) {
      let best = null;
      let el = firstCard;
      while (el && el.parentElement && el.parentElement !== col) {
        const p = el.parentElement;
        if (stickyRoot !== col && !stickyRoot.contains(p)) break;
        if (p.children.length >= 2) {
          const cs = getComputedStyle(p);
          if (cs.display === 'flex' && cs.flexDirection === 'column' && p.getBoundingClientRect().width >= 240) {
            best = { container: p, before: el };
          }
        }
        el = p;
      }
      if (best) return best;
      if (firstCard.parentElement && firstCard.parentElement.getBoundingClientRect().width >= 240) {
        return { container: firstCard.parentElement, before: firstCard };
      }
    }

    // 兜底：卡片均为纯 div 时，定位纵向容器并在搜索栏后（或首张卡片前）插入
    const stack = [stickyRoot, ...stickyRoot.querySelectorAll('div')].find((d) => {
      if (d === hostRoot) return false;
      const cs = getComputedStyle(d);
      if (cs.display !== 'flex' || cs.flexDirection !== 'column') return false;
      if (d.getBoundingClientRect().width < 240) return false;
      return [...d.children].some((ch) => ch !== hostRoot && ch.getBoundingClientRect().height >= 24);
    }) || stickyRoot;
    const firstChild = [...stack.children].find(
      (ch) => ch !== hostRoot && ch.getBoundingClientRect().height >= 24 && ch.getBoundingClientRect().width >= 200
    );
    if (!firstChild) return null;
    if (firstChild.querySelector && firstChild.querySelector('form[role="search"], [data-testid="SearchBox_Search_Input"], input[type="search"]')) {
      return { container: stack, after: firstChild };
    }
    return { container: stack, before: firstChild };
  }

  function syncMount(force) {
    const o = ensureOverlay();
    if (!o || !o.root) return;
    const root = o.root;

    // 已稳定嵌入可见的 sidebarColumn：只更新吸附位置与高度
    if (!force && embedMode === 'embedded' && root.isConnected) {
      const col = findSidebarColumn();
      if (col && col.contains(root) && col.getBoundingClientRect().width >= 260) {
        const bar = findSearchBar(col);
        const prev = root.previousElementSibling;
        const atTop = !bar || prev === bar || (prev && prev.previousElementSibling === bar && prev.children.length === 0);
        if (atTop) {
          applyEmbedMetrics();
          return;
        }
      }
    }

    const slot = findSidebarSlot();
    if (slot) {
      const needMove =
        root.parentElement !== slot.container ||
        !root.isConnected ||
        (slot.after && root.previousElementSibling !== slot.after) ||
        (slot.before && root.nextElementSibling !== slot.before);
      if (needMove) {
        if (slot.after && slot.after.parentElement === slot.container) {
          slot.container.insertBefore(root, slot.after.nextSibling);
        } else if (slot.before && slot.before.parentElement === slot.container) {
          slot.container.insertBefore(root, slot.before);
        } else {
          slot.container.prepend(root);
        }
      }
      if (embedMode !== 'embedded') {
        embedMode = 'embedded';
        root.classList.remove('xsi-floating');
        root.classList.add('xsi-embedded');
        root.style.cssText = 'display:block;position:sticky;z-index:1;width:100%;margin:0 0 16px 0;box-sizing:border-box;';
      }
      applyEmbedMetrics();
      scheduleTipPosition();
      return;
    }

    // 无右侧栏（窄屏 / 无侧栏页面）→ 右侧浮动面板
    const hostParent = document.body || document.documentElement;
    const needFloatMove = root.parentElement !== hostParent || !root.isConnected;
    if (embedMode !== 'floating' || needFloatMove) {
      if (needFloatMove) hostParent.appendChild(root);
      embedMode = 'floating';
      root.classList.remove('xsi-embedded');
      root.classList.add('xsi-floating');
      root.style.cssText = '';
    }
    scheduleTipPosition();
  }

  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = 0;
      try {
        syncMount();
      } catch (e) { /* 忽略 */ }
    }, 100);
  }

  function startMountObserver() {
    if (mountObserver || !document.documentElement) return;
    mountObserver = new MutationObserver((muts) => {
      const root = overlay && overlay.root;
      if (root && muts.length && muts.every((m) => root.contains(m.target) || m.target === root)) return;
      scheduleSync();
    });
    mountObserver.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener('resize', scheduleSync);
    window.addEventListener('resize', scheduleTipPosition);
    window.addEventListener('scroll', scheduleTipPosition, true);
  }

  function ensureFrame() {
    const o = ensureOverlay();
    if (o.frame) return o.frame;
    const frame = document.createElement('iframe');
    frame.className = 'xsi-frame';
    frame.setAttribute('allow', 'clipboard-write');
    frame.setAttribute('title', 'X 灵感雷达');
    frame.src = chrome.runtime.getURL('panel.html?inpage=1');
    frame.addEventListener('load', () => {
      o.loaded = true;
      if (o.open) {
        if (o.pendingTab) {
          postToPanel({ type: 'open-tab', tab: o.pendingTab });
          o.pendingTab = '';
        } else {
          postToPanel({ type: 'opened' });
        }
      }
    });
    o.wrap.appendChild(frame);
    o.frame = frame;
    return frame;
  }

  function postToPanel(msg) {
    const o = overlay;
    if (!o || !o.frame || !o.frame.contentWindow) return;
    try {
      o.frame.contentWindow.postMessage(Object.assign({ source: 'xinsight-host' }, msg), '*');
    } catch (e) { /* 忽略 */ }
  }

  function setPanelOpen(open, tab) {
    const o = ensureOverlay();
    if (open) ensureFrame();
    panelOpen = Boolean(open);
    if (panelOpen && tab) o.pendingTab = tab;
    o.open = panelOpen;
    o.root.classList.toggle('xsi-open', panelOpen);
    syncMount();
    scheduleTipPosition();
    try {
      sessionStorage.setItem('xinsight_panel_open', panelOpen ? '1' : '0');
    } catch (e) { /* 忽略 */ }
    if (panelOpen && o.loaded) {
      if (o.pendingTab) {
        postToPanel({ type: 'open-tab', tab: o.pendingTab });
        o.pendingTab = '';
      } else {
        postToPanel({ type: 'opened' });
      }
    }
  }

  function refreshPeekCount() {
    const o = overlay;
    if (!o) return;
    try {
      chrome.storage.local.get('replyGuard', (data) => {
        const rg = (data && data.replyGuard) || {};
        const pending = tipPendingItems(rg);
        applyPeekCount(pending.length);
        updateTip(pending);
      });
    } catch (e) { /* 忽略 */ }
  }

  function applyPeekCount(n) {
    const o = overlay;
    if (!o) return;
    o.count = n;
    if (o.peek) {
      o.peek.classList.toggle('xsi-show', n > 0);
      if (o.peekText) o.peekText.textContent = n > 0 ? n + ' 条待回复' : '';
    }
    if (o.barBadge) {
      o.barBadge.textContent = n > 0 ? n + ' 条待回复' : '';
      o.barBadge.classList.toggle('xsi-hidden', n <= 0);
    }
    if (o.bar) o.bar.classList.toggle('xsi-has-peek', n > 0);
    if (o.strip) {
      o.strip.classList.toggle('xsi-hidden', n <= 0);
      if (o.stripText) o.stripText.textContent = n > 0 ? n + ' 条待回复' : '';
    }
  }

  /* ---------------------------------------------------------------- 页内回复提示卡片（独立浮层） */
  const TIP_ID = 'xinsight-tip-root';
  const TIP_DISMISS_KEY = 'xinsight_tip_dismissed';
  let tipEls = null;
  let tipItems = [];
  let tipIndex = 0;
  let tipVisible = false;
  let tipSending = false;
  let tipShownId = '';

  function tipPendingItems(rg) {
    const items = Array.isArray(rg && rg.items) ? rg.items : [];
    return items.filter(
      (it) => it && it.decision === 'reply' && it.status !== 'sent' && it.status !== 'skipped' && it.status !== 'blacklisted'
    );
  }

  function readTipDismissed() {
    try {
      const arr = JSON.parse(sessionStorage.getItem(TIP_DISMISS_KEY) || '[]');
      return Array.isArray(arr) ? arr.map(String) : [];
    } catch (e) {
      return [];
    }
  }

  function addTipDismissed(id) {
    try {
      const arr = readTipDismissed();
      if (id && !arr.includes(String(id))) arr.push(String(id));
      sessionStorage.setItem(TIP_DISMISS_KEY, JSON.stringify(arr.slice(-80)));
    } catch (e) { /* 忽略 */ }
  }

  function tipDismissed(id) {
    return readTipDismissed().includes(String(id));
  }

  function sendRuntimeMessage(msg, cb) {
    try {
      if (!chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
        cb({ ok: false, error: '当前环境不支持该操作' });
        return;
      }
      chrome.runtime.sendMessage(msg, (res) => {
        void (chrome.runtime && chrome.runtime.lastError);
        cb(res || { ok: false, error: '没有收到响应' });
      });
    } catch (e) {
      cb({ ok: false, error: String((e && e.message) || e) });
    }
  }

  function ensureTipRoot() {
    if (tipEls && tipEls.root && tipEls.root.isConnected) return tipEls;
    let root = document.getElementById(TIP_ID);
    if (root && root.dataset.xsiVersion !== VERSION) {
      root.remove();
      root = null;
    }
    if (!root) {
      root = document.createElement('div');
      root.id = TIP_ID;
      root.className = 'xsi-tip-hidden';
      root.dataset.xsiVersion = VERSION;
      root.innerHTML = [
        '<div class="xsi-tip-card" role="dialog" aria-label="待回复评论提醒">',
        '  <div class="xsi-tip-head">',
        '    <span class="xsi-tip-title"><span class="xsi-tip-dot"></span><span>待回复评论</span><span class="xsi-tip-count"></span></span>',
        '    <span class="xsi-tip-head-btns">',
        '      <button type="button" class="xsi-tip-next" title="换下一条">换一条</button>',
        '      <button type="button" class="xsi-tip-close" title="关闭（新消息来了会再提醒）">✕</button>',
        '    </span>',
        '  </div>',
        '  <div class="xsi-tip-meta"><span class="xsi-tip-user"></span><span class="xsi-tip-risk xsi-hidden"></span></div>',
        '  <div class="xsi-tip-text"></div>',
        '  <div class="xsi-tip-parent xsi-hidden"></div>',
        '  <textarea class="xsi-tip-draft" rows="3" placeholder="回复草稿，可直接修改后发送"></textarea>',
        '  <div class="xsi-tip-actions">',
        '    <button type="button" class="xsi-tip-send">直接回复</button>',
        '    <button type="button" class="xsi-tip-copy">复制</button>',
        '    <button type="button" class="xsi-tip-skip">跳过</button>',
        '    <button type="button" class="xsi-tip-open">打开面板</button>',
        '  </div>',
        '  <div class="xsi-tip-msg"></div>',
        '</div>',
      ].join('');
      (document.body || document.documentElement).appendChild(root);
    }
    tipEls = {
      root,
      user: root.querySelector('.xsi-tip-user'),
      risk: root.querySelector('.xsi-tip-risk'),
      count: root.querySelector('.xsi-tip-count'),
      text: root.querySelector('.xsi-tip-text'),
      parent: root.querySelector('.xsi-tip-parent'),
      draft: root.querySelector('.xsi-tip-draft'),
      send: root.querySelector('.xsi-tip-send'),
      copy: root.querySelector('.xsi-tip-copy'),
      skip: root.querySelector('.xsi-tip-skip'),
      open: root.querySelector('.xsi-tip-open'),
      next: root.querySelector('.xsi-tip-next'),
      close: root.querySelector('.xsi-tip-close'),
      msg: root.querySelector('.xsi-tip-msg'),
    };
    bindTip(tipEls);
    return tipEls;
  }

  function setTipMsg(text, kind) {
    if (!tipEls || !tipEls.msg) return;
    tipEls.msg.textContent = text || '';
    tipEls.msg.className = 'xsi-tip-msg' + (kind ? ' xsi-' + kind : '');
  }

  function copyTipText(text, btn) {
    const done = () => {
      const old = btn.textContent;
      btn.textContent = '已复制';
      setTimeout(() => {
        if (btn.isConnected) btn.textContent = old;
      }, 1400);
    };
    const fallback = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
        (document.body || document.documentElement).appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        done();
      } catch (e) { /* 忽略 */ }
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(fallback);
        return;
      }
    } catch (e) { /* 忽略 */ }
    fallback();
  }

  function bindTip(els) {
    if (els.root.dataset.xsiBound === '1') return;
    els.root.dataset.xsiBound = '1';
    els.next.addEventListener('click', () => {
      if (!tipItems.length) return;
      tipIndex = (tipIndex + 1) % tipItems.length;
      renderTip();
    });
    els.close.addEventListener('click', () => {
      const item = tipItems[tipIndex];
      if (item) addTipDismissed(item.id);
      tipVisible = false;
      els.root.classList.add('xsi-tip-hidden');
    });
    els.open.addEventListener('click', () => {
      tipVisible = false;
      els.root.classList.add('xsi-tip-hidden');
      setPanelOpen(true, 'reply');
    });
    els.copy.addEventListener('click', () => {
      const text = String(els.draft.value || '').trim();
      if (!text) {
        setTipMsg('草稿是空的', 'warn');
        return;
      }
      copyTipText(text, els.copy);
      setTipMsg('已复制草稿', 'ok');
    });
    els.skip.addEventListener('click', () => {
      const item = tipItems[tipIndex];
      if (!item) return;
      sendRuntimeMessage({ type: 'RG_ACTION', payload: { action: 'skip', id: item.id } }, (res) => {
        if (res && res.ok) refreshPeekCount();
        else setTipMsg((res && res.error) || '跳过失败', 'warn');
      });
    });
    els.send.addEventListener('click', () => {
      const item = tipItems[tipIndex];
      if (!item || tipSending) return;
      if (els.send.dataset.confirm !== '1') {
        els.send.dataset.confirm = '1';
        els.send.classList.add('xsi-confirm');
        els.send.textContent = '再点一次确认发送';
        setTimeout(() => {
          if (els.send.dataset.confirm === '1') {
            delete els.send.dataset.confirm;
            els.send.classList.remove('xsi-confirm');
            els.send.textContent = '直接回复';
          }
        }, 3500);
        return;
      }
      const text = String(els.draft.value || '').trim();
      if (!text) {
        setTipMsg('回复内容不能为空', 'warn');
        return;
      }
      tipSending = true;
      els.send.disabled = true;
      delete els.send.dataset.confirm;
      els.send.classList.remove('xsi-confirm');
      els.send.textContent = '发送中…';
      setTipMsg('', '');
      sendRuntimeMessage({ type: 'RG_SEND', payload: { id: item.id, tweetId: item.id, text } }, (res) => {
        tipSending = false;
        els.send.disabled = false;
        els.send.textContent = '直接回复';
        if (res && res.ok) {
          setTipMsg('已回复 @' + (item.authorHandle || '') + '，已记入回复账本', 'ok');
          refreshPeekCount();
        } else {
          setTipMsg((res && res.error) || '发送失败，请稍后重试', 'warn');
        }
      });
    });
  }

  /* 把提示卡片贴在雷达面板左侧（嵌入右侧栏 / 浮动展开 / 浮动收起 三种情况） */
  let tipPosRaf = 0;
  let tipPosTimer = 0;

  function scheduleTipPosition() {
    if (tipPosRaf) return;
    tipPosRaf = requestAnimationFrame(() => {
      tipPosRaf = 0;
      positionTipCard();
    });
  }

  function visibleRect(el) {
    if (!el || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0 ? r : null;
  }

  // 展开时贴 iframe 容器，收起时贴入口条；两者左边缘就是雷达面板左边缘
  function radarAnchorRect() {
    const o = overlay;
    if (o) {
      const barVisible = o.bar && getComputedStyle(o.bar).display !== 'none';
      const anchor = o.open && o.wrap ? o.wrap : barVisible ? o.bar : o.root;
      const r = visibleRect(anchor);
      if (r) return r;
    }
    return visibleRect(findSidebarColumn());
  }

  function positionTipCard() {
    const els = tipEls;
    if (!els || !els.root || !els.root.isConnected) return;
    if (els.root.classList.contains('xsi-tip-hidden')) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 12;
    const w = Math.min(els.root.offsetWidth || 344, Math.max(240, vw - gap * 2));
    const r = radarAnchorRect();
    let left;
    let top;
    if (r) {
      left = r.left - w - gap;
      top = r.top + 6;
    } else {
      // 找不到雷达面板时贴右侧，绝不留回页面左下角
      left = vw - w - gap;
      top = 84;
    }
    if (left < gap) left = gap;
    if (left + w > vw - gap) left = Math.max(gap, vw - w - gap);
    const h = els.root.offsetHeight || 220;
    if (top + h > vh - gap) top = vh - h - gap;
    if (top < gap) top = gap;
    // 显式写死定位属性，避免 X 页面样式把卡片带回左下角
    els.root.style.position = 'fixed';
    els.root.style.right = 'auto';
    els.root.style.bottom = 'auto';
    els.root.style.left = Math.round(left) + 'px';
    els.root.style.top = Math.round(top) + 'px';
  }

  function renderTip() {
    const els = ensureTipRoot();
    const item = tipItems[tipIndex];
    if (!item) {
      els.root.classList.add('xsi-tip-hidden');
      return;
    }
    const id = String(item.id);
    els.user.textContent = '@' + (item.authorHandle || '-') + (item.authorName && item.authorName !== item.authorHandle ? ' · ' + item.authorName : '');
    const riskMap = { bot: '疑似机器人', spam: '广告引流', review: '需人工确认' };
    const riskText = item.risk && item.risk !== 'none' ? riskMap[item.risk] || item.risk : '';
    els.risk.textContent = riskText;
    els.risk.className = 'xsi-tip-risk' + (riskText ? ' xsi-risk-' + item.risk : ' xsi-hidden');
    els.count.textContent = tipItems.length > 1 ? tipIndex + 1 + ' / ' + tipItems.length : '';
    els.text.textContent = item.text || '';
    const parentTxt = item.parentText ? String(item.parentText).replace(/\s+/g, ' ').slice(0, 140) : '';
    els.parent.textContent = parentTxt ? '原帖：' + parentTxt : '';
    els.parent.classList.toggle('xsi-hidden', !parentTxt);
    els.next.style.display = tipItems.length > 1 ? '' : 'none';
    if (tipShownId !== id) {
      tipShownId = id;
      els.draft.value = item.replyText || '';
      delete els.send.dataset.confirm;
      els.send.classList.remove('xsi-confirm');
      els.send.disabled = false;
      els.send.textContent = '直接回复';
      setTipMsg('', '');
    }
    els.root.classList.toggle('xsi-tip-hidden', !tipVisible);
    if (tipVisible) {
      positionTipCard();
      // X 右侧栏常在首屏后才完成布局，补一次定位避免卡片留在默认左上角
      clearTimeout(tipPosTimer);
      tipPosTimer = setTimeout(positionTipCard, 180);
    }
  }

  function updateTip(items) {
    tipItems = Array.isArray(items) ? items : [];
    if (!tipItems.length) {
      tipVisible = false;
      tipShownId = '';
      if (tipEls && tipEls.root) tipEls.root.classList.add('xsi-tip-hidden');
      return;
    }
    if (tipIndex >= tipItems.length) tipIndex = 0;
    if (!tipVisible) {
      const fresh = tipItems.findIndex((it) => !tipDismissed(it.id));
      if (fresh >= 0) {
        tipIndex = fresh;
        tipVisible = true;
      }
    }
    renderTip();
  }

  try {
    if (!ALREADY_LOADED && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area && area !== 'local') return;
        if (changes.replyGuard) refreshPeekCount();
      });
    }
  } catch (e) { /* 忽略 */ }

  ensureOverlay();
  if (window.__xinsightMountBound !== VERSION) {
    window.__xinsightMountBound = VERSION;
    startMountObserver();
  }
  try {
    // 同一标签页内跳转（比如点「打开我的主页」）时保持面板打开
    if (sessionStorage.getItem('xinsight_panel_open') === '1') setPanelOpen(true);
  } catch (e) { /* 忽略 */ }
  syncMount();

  /* ---------------------------------------------------------------- 消息入口 */
  if (!ALREADY_LOADED) chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;
    try {
      if (msg.type === 'TOGGLE_PANEL') {
        const o = ensureOverlay();
        setPanelOpen(!o.open);
        sendResponse({ ok: true, open: o.open });
        return;
      }
      if (msg.type === 'OPEN_PANEL') {
        setPanelOpen(true, msg.tab || '');
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'PAGE_CALL') {
        pageCall(msg.method, msg.params || {}, msg.timeout)
          .then((res) => sendResponse(res || { ok: false, error: '页面脚本无响应' }))
          .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
        return true;
      }
      if (msg.type === 'PAGE_INFO') {
        sendResponse({
          ok: true,
          url: location.href,
          kind: pageKind(),
          myHandle: getMyHandle(),
          me: getMe(),
        });
      } else if (msg.type === 'GRAB_TWEET') {
        sendResponse(grabTweet());
      } else if (msg.type === 'GRAB_TRENDS') {
        sendResponse(grabTrends());
      } else if (msg.type === 'GRAB_TIMELINE') {
        sendResponse(grabTimeline());
      } else if (msg.type === 'GRAB_PROFILE') {
        sendResponse(grabProfile());
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  });
})();
