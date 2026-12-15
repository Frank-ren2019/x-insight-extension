/* X 灵感雷达 · 评论区回复巡检（纯逻辑，不依赖浏览器 API）
 *
 * 1. parseTweets        把 X 通知接口（REST v1.1 / GraphQL）返回的 JSON 摊平成推文节点
 * 2. collectCandidates  在时间窗内筛出「指向我、还没回、不在黑名单」的评论
 * 3. hasOwnReply        核对一条对话里是否已经有我的回复
 * 4. buildReplyMessages 组装批量草拟回复的提示词
 * 5. parseBatchReply    解析模型返回的 JSON 数组，产出可展示的回复卡片
 * 6. 黑名单 / 已回复 / 已跳过 账本维护
 */
(function (root) {
  const HOUR_MS = 3600000;
  const MAX_LEDGER = 400;
  const MAX_BLACKLIST = 500;
  const TWITTER_EPOCH_MS = 1288834974657n;

  function normalizeHandle(raw) {
    const s = String(raw || '').trim().replace(/^@+/, '');
    return /^[A-Za-z0-9_]{1,15}$/.test(s) ? s : '';
  }

  function cleanText(s) {
    return String(s || '').replace(/\r/g, '').trim();
  }

  function snowflakeToMs(id) {
    const s = String(id || '').trim();
    if (!/^\d{10,22}$/.test(s)) return 0;
    try {
      return Number((BigInt(s) >> 22n) + TWITTER_EPOCH_MS);
    } catch (e) {
      return 0;
    }
  }

  /* ---------------------------------------------------------------- 通知 JSON 解析 */
  function noteTextOf(res, legacy) {
    const note =
      res && res.note_tweet && res.note_tweet.note_tweet_results && res.note_tweet.note_tweet_results.result;
    if (note && typeof note.text === 'string' && note.text.trim()) return note.text;
    return String((legacy && (legacy.full_text || legacy.text)) || '');
  }

  function nodeFromGqlResult(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const res = raw.tweet && raw.tweet.rest_id ? raw.tweet : raw;
    const legacy = res.legacy || {};
    const id = String(res.rest_id || legacy.id_str || '');
    if (!id) return null;
    const core = res.core && res.core.user_results && res.core.user_results.result;
    const userLegacy = (core && core.legacy) || {};
    const screenName = String(userLegacy.screen_name || '').trim();
    const text = cleanText(noteTextOf(res, legacy));
    const retweeted = Boolean(legacy.retweeted_status_result) || /^RT @[A-Za-z0-9_]+:/.test(text);
    const createdMs = legacy.created_at ? Date.parse(legacy.created_at) : 0;
    return {
      id,
      authorHandle: screenName,
      authorName: String(userLegacy.name || screenName || '').trim(),
      text,
      createdAt: Number.isFinite(createdMs) && createdMs > 0 ? createdMs : 0,
      inReplyToStatusId: String(legacy.in_reply_to_status_id_str || ''),
      inReplyToScreenName: String(legacy.in_reply_to_screen_name || ''),
      conversationId: String(legacy.conversation_id_str || ''),
      isRetweet: retweeted,
      url: screenName ? 'https://x.com/' + screenName + '/status/' + id : '',
    };
  }

  function parseTweets(json) {
    const out = new Map();
    const save = (node) => {
      if (!node || !node.id) return;
      const prev = out.get(node.id);
      if (!prev || String(node.text || '').length > String(prev.text || '').length) {
        out.set(node.id, Object.assign({}, prev || {}, node));
      }
    };
    if (!json || typeof json !== 'object') return [];

    // 1) REST v1.1（globalObjects）
    const go = json.globalObjects;
    if (go && go.tweets && typeof go.tweets === 'object') {
      const users = go.users || {};
      for (const key of Object.keys(go.tweets)) {
        const tw = go.tweets[key];
        if (!tw || typeof tw !== 'object') continue;
        const id = String(tw.id_str || key || '');
        if (!id) continue;
        const uid = String(tw.user_id_str || tw.user_id || '');
        const u = (uid && users[uid]) || {};
        const text = cleanText((tw.note_tweet && tw.note_tweet.note_tweet_results && tw.note_tweet.note_tweet_results.result && tw.note_tweet.note_tweet_results.result.text) || tw.full_text || tw.text || '');
        const createdMs = tw.created_at ? Date.parse(tw.created_at) : 0;
        const handle = String(u.screen_name || '').trim();
        save({
          id,
          authorHandle: handle,
          authorName: String(u.name || handle || '').trim(),
          text,
          createdAt: Number.isFinite(createdMs) && createdMs > 0 ? createdMs : 0,
          inReplyToStatusId: String(tw.in_reply_to_status_id_str || ''),
          inReplyToScreenName: String(tw.in_reply_to_screen_name || ''),
          conversationId: String(tw.conversation_id_str || ''),
          isRetweet: Boolean(tw.retweeted_status_id_str) || /^RT @[A-Za-z0-9_]+:/.test(text),
          url: handle ? 'https://x.com/' + handle + '/status/' + id : '',
        });
      }
    }

    // 2) GraphQL（任意深度递归找 tweet_results.result）
    const seen = new Set();
    const walk = (obj) => {
      if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
      seen.add(obj);
      if (Array.isArray(obj)) {
        for (const item of obj) walk(item);
        return;
      }
      const results = [];
      if (obj.tweet_results && obj.tweet_results.result) results.push(obj.tweet_results.result);
      if (obj.tweetResult && obj.tweetResult.result) results.push(obj.tweetResult.result);
      if (obj.tweetResults && obj.tweetResults.result) results.push(obj.tweetResults.result);
      for (const res of results) {
        const node = nodeFromGqlResult(res);
        if (node) save(node);
      }
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (v && typeof v === 'object') walk(v);
      }
    };
    walk(json);
    return Array.from(out.values());
  }

  /* ---------------------------------------------------------------- 账本 */
  function ensureState(rg) {
    const s = rg && typeof rg === 'object' ? rg : {};
    if (!Array.isArray(s.items)) s.items = [];
    if (!Array.isArray(s.blacklist)) s.blacklist = [];
    if (!Array.isArray(s.repliedIds)) s.repliedIds = [];
    if (!Array.isArray(s.skippedIds)) s.skippedIds = [];
    s.lastScanAt = Number(s.lastScanAt) || 0;
    s.lastError = typeof s.lastError === 'string' ? s.lastError : '';
    s.lastTrigger = typeof s.lastTrigger === 'string' ? s.lastTrigger : '';
    if (!s.lastStats || typeof s.lastStats !== 'object') {
      s.lastStats = { totalUnreplied: 0, filteredBlacklistCount: 0, drafted: 0 };
    }
    return s;
  }

  function pushUnique(list, value, max) {
    const v = String(value || '').trim();
    if (!v) return;
    if (!list.includes(v)) {
      list.push(v);
      if (list.length > max) list.splice(0, list.length - max);
    }
  }

  function markReplied(rg, tweetId) {
    const s = ensureState(rg);
    pushUnique(s.repliedIds, tweetId, MAX_LEDGER);
    return s;
  }

  function markSkipped(rg, tweetId) {
    const s = ensureState(rg);
    pushUnique(s.skippedIds, tweetId, MAX_LEDGER);
    return s;
  }

  function addBlacklist(rg, entry) {
    const s = ensureState(rg);
    const o = typeof entry === 'string' ? { handle: entry } : entry || {};
    const handle = normalizeHandle(o.handle);
    if (!handle) return null;
    const low = handle.toLowerCase();
    const item = {
      handle,
      name: String(o.name || '').trim().slice(0, 64),
      reason: ['bot', 'spam', 'skip'].includes(o.reason) ? o.reason : 'skip',
      addedAt: Number.isFinite(o.addedAt) ? o.addedAt : Date.now(),
    };
    const idx = s.blacklist.findIndex((x) => x && String(x.handle || '').toLowerCase() === low);
    if (idx >= 0) s.blacklist[idx] = Object.assign({}, s.blacklist[idx], item);
    else {
      s.blacklist.unshift(item);
      if (s.blacklist.length > MAX_BLACKLIST) s.blacklist = s.blacklist.slice(0, MAX_BLACKLIST);
    }
    return item;
  }

  function removeBlacklist(rg, handle) {
    const s = ensureState(rg);
    const low = normalizeHandle(handle).toLowerCase();
    if (!low) return false;
    const before = s.blacklist.length;
    s.blacklist = s.blacklist.filter((x) => !x || String(x.handle || '').toLowerCase() !== low);
    return s.blacklist.length !== before;
  }

  function pendingCount(rg) {
    const s = ensureState(rg);
    return s.items.filter(
      (it) => it && it.decision === 'reply' && it.status !== 'sent' && it.status !== 'skipped' && it.status !== 'blacklisted'
    ).length;
  }

  /* ---------------------------------------------------------------- 候选筛选 */
  function postIdOf(p) {
    if (!p) return '';
    if (p.id) return String(p.id);
    const m = String(p.url || '').match(/\/status\/(\d+)/);
    return m ? m[1] : '';
  }

  function collectCandidates(opts) {
    const o = opts || {};
    const rg = ensureState(o.rg || {});
    const myHandle = normalizeHandle(o.myHandle);
    const myLow = myHandle.toLowerCase();
    const now = Number.isFinite(o.now) ? o.now : Date.now();
    const windowHours = Number(o.windowHours) > 0 ? Number(o.windowHours) : 24;
    const maxBatch = Number(o.maxBatch) > 0 ? Number(o.maxBatch) : 5;
    const cutoff = now - windowHours * HOUR_MS;

    const byId = new Map();
    for (const tw of Array.isArray(o.tweets) ? o.tweets : []) {
      if (!tw || !tw.id) continue;
      const tid = String(tw.id);
      const prev = byId.get(tid);
      if (!prev || String(tw.text || '').length > String(prev.text || '').length) byId.set(tid, tw);
    }

    const myPostIds = new Set();
    for (const p of Array.isArray(o.myPosts) ? o.myPosts : []) {
      const pid = postIdOf(p);
      if (pid) myPostIds.add(pid);
    }

    const repliedTo = new Set((rg.repliedIds || []).map(String));
    for (const tw of byId.values()) {
      if (myLow && String(tw.authorHandle || '').toLowerCase() === myLow && tw.inReplyToStatusId) {
        repliedTo.add(String(tw.inReplyToStatusId));
      }
    }
    const skipped = new Set((rg.skippedIds || []).map(String));
    const blocked = new Set(
      (rg.blacklist || []).map((b) => String((b && b.handle) || '').toLowerCase()).filter(Boolean)
    );
    const mentionRe = myLow ? new RegExp('(?:^|[^A-Za-z0-9_])@' + myLow + '(?=$|[^A-Za-z0-9_])', 'i') : null;

    const eligible = [];
    let filteredBlacklistCount = 0;
    for (const tw of byId.values()) {
      const tid = String(tw.id);
      const author = normalizeHandle(tw.authorHandle);
      if (!author) continue;
      if (myLow && author.toLowerCase() === myLow) continue;
      if (tw.isRetweet) continue;
      const text = cleanText(tw.text);
      if (!text) continue;

      const replyToId = String(tw.inReplyToStatusId || '').trim();
      const replyToHandle = String(tw.inReplyToScreenName || '').replace(/^@+/, '').toLowerCase();
      const targetsMe =
        (myLow && replyToHandle === myLow) ||
        (replyToId && myPostIds.has(replyToId)) ||
        Boolean(mentionRe && mentionRe.test(text));
      if (!targetsMe) continue;

      const createdAt = Number(tw.createdAt) || snowflakeToMs(tid);
      if (createdAt && createdAt < cutoff) continue;

      if (blocked.has(author.toLowerCase())) {
        filteredBlacklistCount++;
        continue;
      }
      if (repliedTo.has(tid) || skipped.has(tid)) continue;

      const parent = replyToId ? byId.get(replyToId) : null;
      eligible.push({
        id: tid,
        authorHandle: author,
        authorName: cleanText(tw.authorName || author),
        text,
        createdAt,
        inReplyToStatusId: replyToId,
        parentText: cleanText((parent && parent.text) || tw.parentText || ''),
        url: tw.url || 'https://x.com/' + encodeURIComponent(author) + '/status/' + tid,
      });
    }

    eligible.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return {
      candidates: eligible.slice(0, maxBatch),
      totalUnreplied: eligible.length,
      filteredBlacklistCount,
    };
  }

  function hasOwnReply(tweets, targetTweetId, myHandle) {
    const tid = String(targetTweetId || '').trim();
    const myLow = normalizeHandle(myHandle).toLowerCase();
    if (!tid || !myLow || !Array.isArray(tweets)) return false;
    return tweets.some(
      (t) =>
        t &&
        String(t.authorHandle || '').toLowerCase() === myLow &&
        String(t.inReplyToStatusId || '') === tid
    );
  }

  /* ---------------------------------------------------------------- 提示词与解析 */
  function buildReplyMessages(opts) {
    const o = opts || {};
    const candidates = Array.isArray(o.candidates) ? o.candidates : [];
    const myHandle = normalizeHandle(o.myHandle) || 'creator';
    const myPosts = Array.isArray(o.myPosts) ? o.myPosts : [];
    const samples = myPosts
      .slice()
      .sort((a, b) => ((b.metrics && b.metrics.likes) || 0) - ((a.metrics && a.metrics.likes) || 0))
      .slice(0, 3)
      .map((p, i) => '(' + (i + 1) + ') ' + cleanText(p.text).replace(/\s+/g, ' ').slice(0, 120))
      .filter(Boolean);

    const system = [
      '你正在帮 X 创作者 @' + myHandle + ' 巡检还没回复的评论和 @，为每条评论批量起草回复草稿，并判断有没有风险。',
      '写作规矩：',
      '- 回复要克制、自然、像真人聊天，1-2 句，别客套、别说教、别像客服。',
      '- 用和对方评论相同的语言回复（对方中文就中文，英文就英文）。',
      '- 结合原帖语境和对方说的具体内容，不要写放之四海皆准的套话。',
      '- 不编造原帖和评论里没有的事实、数字、承诺。',
      '- 每条还要判断风险 risk：',
      '  - "none"：正常真人互动，值得回复。',
      '  - "bot"：疑似 AI 刷评机器人（套话、机械附和、和内容无关的泛夸）。',
      '  - "spam"：广告引流、拉群、推广链接、商务硬推。',
      '  - "review"：涉及争议、授权、收益、规则或需要本人核实的事实，先人工看一眼。',
      '- 只输出一个 ```json 代码块，里面是 JSON 数组，不要任何解释。',
    ].join('\n');

    const items = candidates
      .map((c, idx) => {
        const lines = ['[' + (idx + 1) + '] id="' + c.id + '" author="@' + c.authorHandle + '" (' + (c.authorName || c.authorHandle) + ')'];
        if (c.parentText) lines.push('  原帖：' + cleanText(c.parentText).replace(/\s+/g, ' ').slice(0, 140));
        lines.push('  评论：' + cleanText(c.text).replace(/\s+/g, ' ').slice(0, 280));
        return lines.join('\n');
      })
      .join('\n\n');

    const user = [
      samples.length ? '我发过的高互动帖子（口吻参考）：\n' + samples.join('\n') : '',
      '待处理评论：\n' + items,
      '输出格式：\n[{"id":"原样保留id","reply":"起草的回复正文","risk":"none|bot|spam|review","riskNote":"非 none 时给一句简短中文原因（不超过 18 字），none 留空字符串"}]',
    ]
      .filter(Boolean)
      .join('\n\n');

    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  function extractArrayText(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1] && fenced[1].trim().startsWith('[')) return fenced[1].trim();
    const start = s.indexOf('[');
    const end = s.lastIndexOf(']');
    if (start >= 0 && end > start) return s.slice(start, end + 1);
    return '';
  }

  function parseBatchReply(raw, candidates) {
    const list = Array.isArray(candidates) ? candidates : [];
    const byId = new Map();
    const slice = extractArrayText(raw);
    let parseOk = false;
    if (slice) {
      try {
        const arr = JSON.parse(slice);
        if (Array.isArray(arr)) {
          parseOk = true;
          for (const row of arr) {
            if (!row || row.id === undefined || row.id === null) continue;
            byId.set(String(row.id), row);
          }
        }
      } catch (e) {
        try {
          const arr = JSON.parse(slice.replace(/,\s*([}\]])/g, '$1'));
          if (Array.isArray(arr)) {
            parseOk = true;
            for (const row of arr) {
              if (!row || row.id === undefined || row.id === null) continue;
              byId.set(String(row.id), row);
            }
          }
        } catch (e2) {
          parseOk = false;
        }
      }
    }

    const items = list.map((c) => {
      const hit = byId.get(String(c.id)) || null;
      const rawRisk = hit && typeof hit.risk === 'string' ? hit.risk.trim().toLowerCase() : 'none';
      const risk = rawRisk === 'bot' || rawRisk === 'spam' || rawRisk === 'review' ? rawRisk : 'none';
      const replyText = hit && typeof hit.reply === 'string' ? hit.reply.trim() : '';
      const riskNote = hit && typeof hit.riskNote === 'string' ? hit.riskNote.trim().slice(0, 60) : '';
      const decision = parseOk && risk === 'none' && replyText ? 'reply' : 'skip';
      return Object.assign({}, c, {
        replyText,
        risk,
        riskNote: parseOk ? riskNote : 'AI 返回格式异常，可稍后重试',
        decision,
        status: 'new',
      });
    });
    return { items, parseOk };
  }

  const api = {
    normalizeHandle,
    snowflakeToMs,
    parseTweets,
    ensureState,
    markReplied,
    markSkipped,
    addBlacklist,
    removeBlacklist,
    pendingCount,
    collectCandidates,
    hasOwnReply,
    buildReplyMessages,
    parseBatchReply,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.XReplyGuard = api;
})(typeof window !== 'undefined' ? window : globalThis);
