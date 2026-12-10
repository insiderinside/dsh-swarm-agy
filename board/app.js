/*
 * Native Swarm Board frontend. Shows only the swarm of the conversation this
 * pane belongs to: polls /api/swarm, which re-resolves that conversation on
 * every call, and renders overview/board/members/graph/raw, or an empty state
 * when the conversation has no swarm.
 *
 * The Overview tab shows the narrator's view (view.json + view.html, written
 * by the swarm's narrator member) inside trusted chrome. The narrator's HTML
 * is untrusted: it runs only in a sandboxed srcdoc frame (scripts, no same
 * origin, no network via CSP), talks to this page only through a small
 * validated postMessage protocol, and can always be replaced by the plain
 * view, which renders the same (validated) view.json here.
 */
(() => {
  const POLL_MS = 1500;       // live refresh while a swarm is shown
  const IDLE_POLL_MS = 3000;  // re-resolve cadence while there is no swarm
  // Newest posts carried by a poll; older history is paged in on demand, so a
  // long-running swarm does not resend its whole board every 1.5s.
  const TAIL_MSGS = 150;
  const EARLIER_PAGE = 100;
  const $ = (id) => document.getElementById(id);
  const state = {
    conv: null,       // conversation the shown data was resolved for
    swarm: null,      // coordinator conversation id of the shown swarm
    view: 'loading',  // loading | board | empty
    etag: '',
    snap: null,
    me: null,  // roster name of the current conversation
    seenSeqs: new Set(),
    firstLoad: true,
    hiddenAgents: new Set(),
    // The channel the feed narrows to: '' for every channel, 'main', or a
    // channel name. Only offered once the swarm has a non-main channel.
    channel: '',
    // Killed members are hidden from the Members tab unless the user asks.
    // The Overview is the default tab; without a narrator (or before it has
    // published) the pane falls back to the Board until the user picks a tab.
    tab: 'feed',
    // The Graph tab shows either the hive map (threads as cells) or the
    // @mention graph; the sidecar defaults to the hive map.
    gview: 'hive',
    tabChosen: false,
    newEdgeKeys: new Set(),
    lastOk: 0,
    expanded: new Set(),
    rawKind: 'members',
    // Whether the board feed is pinned to its newest post. Starts true so the
    // board opens on the latest posts; the user scrolling away clears it and
    // scrolling back to the bottom sets it again.
    stick: true,
    targetSeq: null,
    targetTimer: 0,
    msgBySeq: new Map(),
    memberByName: new Map(),
    memberByLower: new Map(),
    memberGroupByPrefix: new Map(),
  };
  const mdCache = new Map();
  // The page itself decides where the feed starts (at the newest post).
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

  const params = new URLSearchParams(location.search);
  const initialTab = params.get('tab');
  const urlTabChosen = !!(initialTab && document.querySelector(`.tab[data-tab="${CSS.escape(initialTab)}"]`));
  const currentConv = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  // GET routes bypass token auth, so plain fetch works both in the iframe and standalone.
  async function getJson(path) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, { method: 'GET' });
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res.json();
  }

  // ---------- theme ----------
  // preload.js writes the host's tokens onto :root. Mark the root light/dark
  // from --background's luminance so native controls and status hues follow.
  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    if (nums.length >= 4 && nums[3] === 0) return;
    // "rgb(r, g, b)" is 0-255; "color(srgb r g b)" is 0-1.
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) document.documentElement.dataset.theme = theme;
  }
  syncScheme();
  // Theme changes are forwarded to the narrator frame too (postTheme is
  // defined below; the observer only fires after startup).
  new MutationObserver(() => {
    syncScheme();
    postTheme();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

  // ---------- helpers ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // "working" means mid-turn (thinking, running a tool, or waiting on the model), so show it as "active".
  const STATUS_LABEL = { working: 'Active', waiting: 'Waiting', killed: 'Killed' };
  const statusLabel = (st) => STATUS_LABEL[st] || st || '';
  const STATUS_TIP = { working: 'Active: mid-turn (thinking, running a tool, or waiting on the model)', waiting: 'Waiting: turn ended, asleep on the board until a post wakes it', killed: 'Killed: removed from the swarm' };
  const members = () => state.snap?.members || [];
  const memberOf = (name) => state.memberByName.get(name) || members().find((m) => m.name === name);
  const memberByLower = (lower) => state.memberByLower.get(lower) || members().find((m) => m.name.toLowerCase() === lower);
  // Board times are "YYYY-MM-DD HH:MM:SS" in the LS host's local time, which
  // can differ from this browser's zone (e.g. a UTC remote host viewed from a
  // laptop). The server resolves them to epoch ms (m.ts) on the LS host; the raw
  // string is only parsed here as a fallback.
  const parseTime = (t) => (t ? Date.parse(t.replace(' ', 'T')) : NaN);
  const msgMs = (m) => (Number.isFinite(m?.ts) ? m.ts : parseTime(m?.time));
  const isoTime = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : '');
  const sameDay = (a, b) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  // Wall-clock time in the viewer's zone, e.g. "4:32 PM"; earlier days get the
  // date too, e.g. "Oct 3, 4:32 PM".
  function fmtClock(ms) {
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    const opts = { hour: 'numeric', minute: '2-digit' };
    if (!sameDay(d, new Date())) Object.assign(opts, { month: 'short', day: 'numeric' });
    return d.toLocaleString(undefined, opts);
  }
  // Full date and time for tooltips.
  const fmtFull = (ms) => (Number.isFinite(ms) ?
    new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : '');
  function fmtDur(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600)
      return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
    return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  }
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  // Inline icons (16px grid, stroke = currentColor).
  const ICON = {
    play: '<svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path class="fill" d="M5 3.6v8.8a.5.5 0 0 0 .76.43l7-4.4a.5.5 0 0 0 0-.86l-7-4.4A.5.5 0 0 0 5 3.6z"/></svg>',
    pause: '<svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect class="fill" x="4" y="3.5" width="2.75" height="9" rx=".75"/><rect class="fill" x="9.25" y="3.5" width="2.75" height="9" rx=".75"/></svg>',
    arrow: '<svg class="icon arrow" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h9.5M9 4.5 12.5 8 9 11.5"/></svg>',
    open: '<svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M7 3.5H4.5a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V9"/><path d="M9.5 3.5h3v3M12.5 3.5 7.5 8.5"/></svg>',
    search: '<svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.25 3.25"/></svg>',
    inbox: '<svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 9.5 4 4a1 1 0 0 1 1-.75h6a1 1 0 0 1 1 .75l1.5 5.5v2.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z"/><path d="M2.5 9.5h3l1 1.5h3l1-1.5h3"/></svg>',
  };

  // Collapse complete numbered groups (e.g. researcher-1..N when all N are
  // mentioned) into their shared prefix ("researcher") for the row header.
  function collapseRecipientGroups(names) {
    const set = new Set(names);
    const groups = new Map();
    for (const mem of members()) {
      const match = mem.name.match(/^(.+)-\d+$/);
      if (!match) continue;
      const prefix = match[1];
      if (!groups.has(prefix)) groups.set(prefix, []);
      groups.get(prefix).push(mem.name);
    }
    const collapsed = new Set();
    const out = [];
    for (const n of names) {
      const match = n.match(/^(.+)-\d+$/);
      const prefix = match?.[1];
      const group = prefix ? groups.get(prefix) : null;
      if (group && group.length >= 2 && group.every((g) => set.has(g))) {
        if (!collapsed.has(prefix)) {
          collapsed.add(prefix);
          out.push(prefix);
        }
      } else {
        out.push(n);
      }
    }
    return out;
  }

  // Recipients of a post, as quiet "@name" text for the row header.
  function recipientsHtml(m) {
    const names = collapseRecipientGroups((m.mentions || []).filter((n) => n !== m.agent));
    const parts = names.map((n) => `<span>@${esc(n)}</span>`);
    for (const c of m.channel_mentions || []) parts.push(`<span>@#${esc(c)}</span>`);
    if (m.all) parts.push('<span>@all</span>');
    return parts.length ? `<span class="msg-to">${ICON.arrow}${parts.join('')}</span>` : '';
  }

  // Highlight @name the way board/mentions.go matches it: "@" at a word start,
  // followed by a roster name or numbered group prefix (case-insensitive) and
  // then a non-name rune. Runs on already-escaped HTML; escaping never produces
  // name runes directly before "@".
  const MENTION_RE = /(^|[^\p{L}\p{N}_-])@([\p{L}\p{N}_-]+)/gu;
  // "@#channel": highlighted when it names one of the swarm's channels (the
  // server decides whom it calls on: m.via_channel).
  const CHANNEL_MENTION_RE = /(^|[^\p{L}\p{N}_-])@#([a-z][a-z0-9-]{0,23})(?![\p{L}\p{N}_-])/giu;
  function highlightChannelMentions(html) {
    if (!hasChannels()) return html;
    return html.replace(CHANNEL_MENTION_RE, (all, pre, name) => {
      const c = swarmChannels().find((x) => x.name === name.toLowerCase());
      if (!c) return all;
      const tip = c.archived ? `#${c.name} is archived: this addresses nobody` : `Everyone in #${c.name}`;
      return `${pre}<span class="mention channel${c.archived ? ' archived' : ''}" title="${esc(tip)}">@#${name}</span>`;
    });
  }
  function highlightMentions(html) {
    html = highlightChannelMentions(html);
    return html.replace(MENTION_RE, (all, pre, name) => {
      const lower = name.toLowerCase();
      if (lower === 'all') return `${pre}<span class="mention all">@${name}</span>`;
      const m = memberByLower(lower);
      if (m) {
        return `${pre}<span class="mention" title="${esc(m.name)} · ${esc(statusLabel(m.status))}">@${name}</span>`;
      }
      const group = state.memberGroupByPrefix.get(lower) || members().filter((mem) => {
        const match = mem.name.toLowerCase().match(/^(.+)-\d+$/);
        return match && match[1] === lower;
      });
      if (group.length) {
        const tip = group.map((mem) => mem.name).join(', ');
        return `${pre}<span class="mention" title="${esc(tip)}">@${name}</span>`;
      }
      return all;
    });
  }

  // Render #<digits> sequence references in post bodies as clickable citation
  // pills that jump to and highlight message #<seq> in the Board tab. Runs on
  // already-escaped HTML; excludes "&#39;" entities and URL/word fragments.
  const CITATION_RE = /(^|[^\p{L}\p{N}_&#/-])#([1-9]\d{0,8})(?![\p{L}\p{N}_-])/gu;
  function highlightCitations(html) {
    return html
      .replace(CITATION_RE, (all, pre, digits) => {
        const seq = Number(digits);
        if (!Number.isInteger(seq) || seq <= 0) return all;
        const target = state.msgBySeq.get(seq) || state.snap?.messages?.find((m) => m.seq === seq);
        const tip = target ? `Go to #${seq} (${target.agent})` : `Go to #${seq}`;
        return `${pre}<button type="button" class="ref seq-ref" data-seq-ref="${seq}" data-ov-seq="${seq}" data-testid="swarm-seq-ref" title="${esc(tip)}">#${seq}</button>`;
      })
      .replace(/<code>(<button\b[^>]*\bseq-ref\b[^>]*>#[0-9]+<\/button>)<\/code>/g, '<code class="seq-ref-only">$1</code>');
  }

  // Minimal, escape-first markdown renderer (headings, lists, code, bold, italics) + mentions + #seq citations.
  function md(src) {
    const lines = String(src || '').split('\n');
    let out = '', inCode = false, code = [], inList = false;
    const inline = (t) => highlightCitations(highlightMentions(esc(t)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|\W)\*([^*]+)\*(?=\W|$)/g, '$1<em>$2</em>')));
    const closeList = () => { if (inList) { out += '</ul>'; inList = false; } };
    for (const line of lines) {
      if (line.trim().startsWith('```')) {
        if (inCode) {
          out += `<pre>${esc(code.join('\n'))}</pre>`;
          code = [];
          inCode = false;
        } else {
          closeList();
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        code.push(line);
        continue;
      }
      const h = line.match(/^(#{1,4})\s+(.*)$/);
      if (h) {
        closeList();
        out += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`;
        continue;
      }
      const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)$/);
      if (li) {
        if (!inList) {
          out += '<ul>';
          inList = true;
        }
        out += `<li>${inline(li[1])}</li>`;
        continue;
      }
      closeList();
      if (line.trim()) out += `<p>${inline(line)}</p>`;
    }
    if (inCode) out += `<pre>${esc(code.join('\n'))}</pre>`;
    closeList();
    return out;
  }

  function mdForMessage(seq, text) {
    const strText = String(text || '');
    const cached = mdCache.get(seq);
    if (cached && cached.text === strText) return cached.html;
    const html = md(strText);
    mdCache.set(seq, { text: strText, html });
    return html;
  }

  const canOpenConversation = () => !!window.sidecar?.ui?.toggleConversation;
  const drawer = { member: null, tab: 'responses', data: null };

  function closeMemberDrawer() {
    drawer.member = null;
    drawer.data = null;
    $('member-drawer')?.classList.add('hidden');
  }

  function renderMemberDrawerBody() {
    const body = $('mdr-body');
    if (!body || !drawer.member) return;
    const d = drawer.data;
    const msgs = d?.messages || [];
    const mentions = d?.mentions || [];
    const transcript = d?.transcript || [];
    if ($('mdr-cnt-res')) $('mdr-cnt-res').textContent = msgs.length ? String(msgs.length) : '';
    if ($('mdr-cnt-men')) $('mdr-cnt-men').textContent = mentions.length ? String(mentions.length) : '';
    if ($('mdr-cnt-tr')) $('mdr-cnt-tr').textContent = transcript.length ? String(transcript.length) : '';

    document.querySelectorAll('.mdr-tab').forEach((btn) => {
      const active = btn.dataset.mdrtab === drawer.tab;
      btn.classList.toggle('on', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    if (drawer.tab === 'responses') {
      if (!msgs.length) {
        body.innerHTML = `<div class="mdr-empty">Belum ada response chat dari <b>@${esc(drawer.member)}</b> di board.</div>`;
        return;
      }
      body.innerHTML = msgs.map((m) => `
        <article class="mdr-item">
          <div class="mdr-item-head">
            <span class="mdr-item-who">@${esc(m.agent)}</span>
            <span class="mdr-item-meta">
              <span>#${esc(m.seq)} · ${esc(m.time || fmtClock(msgMs(m)))}</span>
              <button type="button" class="mdr-jump" data-mdr-seq="${esc(m.seq)}">Lihat di Board</button>
            </span>
          </div>
          <div class="mdr-item-text md">${md(m.text || '')}</div>
        </article>`).join('');
    } else if (drawer.tab === 'mentions') {
      if (!mentions.length) {
        body.innerHTML = `<div class="mdr-empty">Belum ada pesan yang me-mention <b>@${esc(drawer.member)}</b>.</div>`;
        return;
      }
      body.innerHTML = mentions.map((m) => `
        <article class="mdr-item">
          <div class="mdr-item-head">
            <span class="mdr-item-who">@${esc(m.agent)}</span>
            <span class="mdr-item-meta">
              <span>#${esc(m.seq)} · ${esc(m.time || fmtClock(msgMs(m)))}</span>
              <button type="button" class="mdr-jump" data-mdr-seq="${esc(m.seq)}">Lihat di Board</button>
            </span>
          </div>
          <div class="mdr-item-text md">${md(m.text || '')}</div>
        </article>`).join('');
    } else {
      if (!transcript.length) {
        body.innerHTML = `<div class="mdr-empty">Tidak ada file <code>transcript.jsonl</code> lokal untuk member ini.<br><br>Gunakan tab <b>Responses</b> untuk melihat semua chat hasil kerja <b>@${esc(drawer.member)}</b>.</div>`;
        return;
      }
      body.innerHTML = transcript.map((t) => `
        <article class="mdr-item">
          <div class="mdr-item-head">
            <span class="mdr-item-who">${esc(t.type)}</span>
            <span class="mdr-item-meta">${esc(t.status || '')}</span>
          </div>
          ${t.text ? `<div class="mdr-item-text md">${md(t.text)}</div>` : ''}
          ${t.thinking ? `<div class="mdr-item-text" style="opacity:.75;font-size:12px"><i>${esc(t.thinking)}</i></div>` : ''}
          ${t.tools?.length ? `<div class="mdr-tools">${t.tools.map((x) => `<span class="mdr-tool-pill">${esc(x)}</span>`).join('')}</div>` : ''}
        </article>`).join('');
    }

    body.querySelectorAll('[data-mdr-seq]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const seq = Number(btn.dataset.mdrSeq);
        closeMemberDrawer();
        goToPost(seq);
      });
    });
  }

  async function openMemberDrawer(memberName) {
    const m = memberOf(memberName);
    const name = m ? m.name : memberName;
    if (!name) return;
    drawer.member = name;
    drawer.tab = 'responses';

    const localMsgs = (state.snap?.messages || []).filter((x) => x.agent === name);
    const localMentions = (state.snap?.messages || []).filter(
      (x) => x.agent !== name && ((Array.isArray(x.mentions) && x.mentions.includes(name)) || x.all)
    );
    drawer.data = { member: m, messages: localMsgs, mentions: localMentions, transcript: [] };

    if ($('mdr-title')) $('mdr-title').textContent = `@${name}`;
    if ($('mdr-sub')) {
      const parts = [];
      if (m?.role) parts.push(m.role);
      if (m?.model) parts.push(m.model);
      if (m?.status) parts.push(statusLabel(m.status));
      $('mdr-sub').textContent = parts.join(' · ');
    }
    $('member-drawer')?.classList.remove('hidden');
    renderMemberDrawerBody();

    try {
      const convId = state.swarm || window.sidecar?.conversationId || 'auto';
      const payload = await getJson(`/api/member?conversationId=${encodeURIComponent(convId)}&member=${encodeURIComponent(name)}`);
      if (drawer.member === name && payload?.ok) {
        drawer.data = payload;
        renderMemberDrawerBody();
      }
    } catch {
      // keep local snapshot messages
    }
  }

  function openConversation(convId) {
    if (!convId) return;
    const target = members().find((m) => m.conversation_id === convId || m.conversationId === convId || m.name === convId);
    if (target?.local === false) {
      toast(`${target.name} runs on ${target.owner?.label || 'another machine'}; open it there.`);
      return;
    }
    if (target) {
      if (target.conversation_id && window.sidecar?.ui?.toggleConversation) {
        window.sidecar.ui.toggleConversation(target.conversation_id);
      } else {
        openMemberDrawer(target.name);
      }
      return;
    }
    if (window.sidecar?.ui?.toggleConversation)
      window.sidecar.ui.toggleConversation(convId);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    if (event.data?.type === 'dsh-swarm-open-unavailable') {
      const target = members().find((m) => m.conversation_id === event.data.conversationId);
      if (target?.local !== false) {
        if (target) openMemberDrawer(target.name);
        else toast('Conversation is not available in DSH.');
      }
    } else if (event.data?.type === 'dsh-swarm-file-unavailable') {
      toast('File preview is not available in DSH Swarm Agy.');
    }
  });

  // Who a post calls on: explicit roster mentions, plus (optionally) everyone
  // but the poster and role workers for @all.
  function targetsOf(m, expandAll) {
    if (isRoleWorker(m.agent)) return { direct: new Set(), viaAll: new Set() };
    const direct = new Set([...(m.mentions || []), ...(m.via_channel || [])].filter((n) => n !== m.agent && !isRoleWorker(n)));
    const viaAll = new Set();
    if (m.all && expandAll) {
      for (const mem of members())
        if (mem.name !== m.agent && !direct.has(mem.name) && !isRoleWorker(mem)) viaAll.add(mem.name);
    }
    return { direct, viaAll };
  }

  // ---------- data loading ----------
  // Forget everything about the shown swarm (the swarm or "you" changed).
  function resetSwarm(id) {
    state.swarm = id;
    state.etag = '';
    state.snap = null;
    state.seenSeqs.clear();
    state.hiddenAgents.clear();
    state.channel = '';
    state.expanded.clear();
    state.firstLoad = true;
    state.stick = true;
    state.targetSeq = null;
    // History paging is per swarm: a page loaded for the old swarm says nothing
    // about the new one.
    state.historyHasMore = null;
    clearTimeout(state.targetTimer);
    mdCache.clear();
    state.msgBySeq.clear();
    state.memberByName.clear();
    state.memberByLower.clear();
    state.memberGroupByPrefix.clear();
    $('f-agent').value = '';
    $('f-mention').value = '';
    $('f-search').value = '';
    $('f-agent').classList.remove('set');
    $('f-mention').classList.remove('set');
    replayStop();
    frameTeardown();
    frame.failed = null;
    state.tabChosen = urlTabChosen;
  }

  function showView(view) {
    if (view === state.view) return;
    state.view = view;
    $('loading').classList.toggle('hidden', view !== 'loading');
    $('board').classList.toggle('hidden', view !== 'board');
    $('empty').classList.toggle('hidden', view !== 'empty');
    // The graph lays out against its rendered width, so redo it once visible.
    if (view === 'board' && state.snap && state.tab === 'graph') renderGraph();
    if (view !== 'board') frameTeardown();
    syncWatchdog();
    if (view === 'board' && state.snap && state.tab === 'feed') {
      measureClamps();
      // The first render happened while hidden, so follow to the newest post now.
      if ($('f-autoscroll').checked && state.stick) scrollToLatest();
      updateJump();
    }
  }

  function showEmpty(conv) {
    $('empty-body').innerHTML = conv ?
        'Swarms started in this conversation appear here automatically, with their board, ' +
            'members and @mention graph. Start one with <code>/swarm</code>.' :
        'Open this pane from a conversation to see its swarm. Swarms started there ' +
            'appear here automatically; start one with <code>/swarm</code>.';
    showView('empty');
  }

  function setLive(ok) {
    const live = $('live');
    const stale = !ok;
    live.classList.toggle('stale', stale);
    const label = stale ? 'Reconnecting' : 'Live';
    if ($('live-label').textContent !== label) $('live-label').textContent = label;
    live.title = stale ? 'Lost contact with the swarm sidecar; retrying' : 'Updates automatically';
  }

  let pollTimer = 0;
  let pollInFlight = false;
  function schedulePoll(delay) {
    clearTimeout(pollTimer);
    pollTimer = 0;
    if (document.hidden) return;
    pollTimer = setTimeout(poll, delay);
  }

  async function poll() {
    if (document.hidden || pollInFlight) return;
    pollInFlight = true;
    let delay = POLL_MS;
    try {
      const conv = currentConv();
      if (conv !== state.conv) {
        state.conv = conv;
        resetSwarm(null);
      }
      // omitRaw=1 keeps board.jsonl out of the 1.5s poll (the Raw tab fetches
      // it on demand); tail caps a fresh snapshot to the newest page.
      const q = new URLSearchParams({etag: state.etag, omitRaw: '1', tail: String(TAIL_MSGS)});
      if (conv) q.set('conversationId', conv);
      const r = await getJson(`/api/swarm?${q}`);
      state.lastOk = Date.now();
      if (!r.swarm) {
        if (state.swarm) resetSwarm(null);
        state.me = null;
        showEmpty(r.conversationId || conv);
        delay = IDLE_POLL_MS;
        return;
      }
      if (r.swarm !== state.swarm) resetSwarm(r.swarm);
      state.me = r.member || null;
      if (!r.unchanged) {
        state.etag = r.etag;
        ingest(r);
      }
      showView('board');
    } catch (e) {
      console.warn(e);
    } finally {
      pollInFlight = false;
      setLive(Date.now() - state.lastOk <= POLL_MS * 4);
      schedulePoll(delay);
    }
  }

  function ingest(snap) {
    const newSeqs = [];
    const msgBySeq = new Map();
    for (const m of snap.messages) {
      msgBySeq.set(m.seq, m);
      if (!state.seenSeqs.has(m.seq)) {
        newSeqs.push(m.seq);
        state.seenSeqs.add(m.seq);
      }
    }
    const memberByName = new Map();
    const memberByLower = new Map();
    const memberGroupByPrefix = new Map();
    for (const mem of snap.members || []) {
      memberByName.set(mem.name, mem);
      memberByLower.set(mem.name.toLowerCase(), mem);
      const match = mem.name.toLowerCase().match(/^(.+)-\d+$/);
      if (match) {
        if (!memberGroupByPrefix.has(match[1])) memberGroupByPrefix.set(match[1], []);
        memberGroupByPrefix.get(match[1]).push(mem);
      }
    }
    state.msgBySeq = msgBySeq;
    state.memberByName = memberByName;
    state.memberByLower = memberByLower;
    state.memberGroupByPrefix = memberGroupByPrefix;
    state.snap = snap;
    // Seqs this conversation's member does not see (channels only).
    state.unseen = Array.isArray(snap.unseen) ? new Set(snap.unseen) : null;
    const newSet = state.firstLoad ? new Set() : new Set(newSeqs);
    state.newEdgeKeys = new Set();
    if (!state.firstLoad) {
      for (const m of snap.messages) {
        if (!newSet.has(m.seq)) continue;
        const { direct, viaAll } = targetsOf(m, true);
        for (const t of [...direct, ...viaAll])
          state.newEdgeKeys.add(`${m.agent}>${t}`);
      }
    }
    renderMeta();
    renderAgents();
    renderFilters();
    renderChannels();
    renderFeed(newSet);
    renderMembers();
    if (state.tab === 'graph') renderGraph();
    if (state.tab === 'raw') renderRaw();
    renderOverview();
    autoSelectTab();
    if (newSet.size) {
      const live = $('live');
      live.classList.add('flash');
      setTimeout(() => live.classList.remove('flash'), 600);
    }
    state.firstLoad = false;
  }

  // ---------- rendering ----------
  // hive.js draws the Overview (plan, running, blocked, planned, the team) and
  // the Members cards.
  {
    window.SwarmHive.hooks = {
      members: () => selectTab('members', false, true),
      member: (name) => {
        const target = name === 'coordinator' ? (window.SwarmHive?.leadName || 'coordinator') : name;
        const m = (state.snap?.members || []).find((x) => x.name === target);
        if (m) {
          openMemberDrawer(m.name);
        }
      },
    };
  }

  function renderMeta() {
    const s = state.snap;
    // Role workers (narrator, monitor, ...) are observers, not part of the
    // task-worker team: they are left out of the counts (and the graph).
    const team = s.members.filter((m) => !isRoleWorker(m));
    const visibleTeam = team.filter((m) => !m.killed);
    $('swarm-title').textContent = s.title || 'Untitled swarm';
    $('swarm-title').title = `${s.title || 'Untitled swarm'}\nswarm ${s.id}\n${s.dir || ''}`;
    if ($('swarm-meta').innerHTML !== '') $('swarm-meta').innerHTML = '';
    $('tab-count-feed').textContent = s.head ? String(s.head) : '';
    $('tab-count-members').textContent = visibleTeam.length ? String(visibleTeam.length) : '';
  }

  function renderAgents() {
    $('agents').innerHTML = members().map((m) => {
      const hidden = state.hiddenAgents.has(m.name);
      const role = roleOf(m);
      const tip = `${m.name}${m.name === state.me ? ' (you)' : ''} · ${role}${m.model ? ' · ' + m.model : ''} · ${statusLabel(m.status)} · ${plural(m.posts, 'post')}` +
          `\n${hidden ? 'Hidden from the board; click to show' : 'Click to hide from the board'}`;
      return `<button type="button" class="chip ${hidden ? 'dim' : ''} ${m.killed ? 'killed' : ''}" data-agent="${esc(m.name)}" data-testid="swarm-member-chip" ` +
          `aria-pressed="${hidden ? 'false' : 'true'}" title="${esc(tip)}">` +
          `<span class="chip-name">${esc(m.name)}${m.name === state.me ? ' (you)' : ''}</span>` +
          `<span class="chip-count">${m.posts}</span></button>`;
    }).join('');
  }

  function renderFilters() {
    const names = members().map((m) => m.name);
    const posters = [...new Set([...names, ...state.snap.messages.map((m) => m.agent)])];
    const fill = (id, first, opts) => {
      const sel = $(id);
      const prev = sel.value;
      sel.innerHTML = `<option value="">${first}</option>` + opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
      sel.value = opts.some(([v]) => v === prev) ? prev : '';
      sel.classList.toggle('set', !!sel.value);
    };
    fill('f-agent', 'From anyone', posters.map((n) => [n, `From ${n}`]));
    fill('f-mention', 'To anyone', [['@none', 'To no one'], ['@all', 'To @all'], ...names.map((n) => [n, `To ${n}`])]);
  }

  // ---------- channels ----------
  // A message's channel: '' / absent is main. Control messages (create,
  // archive, subscribe, unsubscribe) carry `control` and are shown as compact
  // system lines. Channel data is present only once a swarm has created a
  // channel, so a one-channel swarm renders exactly as before.
  const chanOf = (m) => (typeof m?.channel === 'string' && m.channel ? m.channel : 'main');
  const isControl = (m) => !!(m?.control && typeof m.control === 'object');
  const swarmChannels = () => (Array.isArray(state.snap?.channels) ? state.snap.channels : []);
  const hasChannels = () => swarmChannels().length > 0;

  // Whether the feed's "New" divider may count m for me: a post I see, judged
  // by my subscriptions as of that post (the server lists the ones I don't,
  // `unseen`, once the swarm has channels). Control lines never count, as in
  // the board's unread rule.
  function seesNow(m) {
    if (isControl(m)) return false;
    return !(state.unseen && state.unseen.has(m.seq));
  }

  // The channel tab strip (shown only when a non-main channel exists) and the
  // matching select in the filter panel; both set state.channel.
  function renderChannels() {
    const chans = swarmChannels();
    const strip = $('channel-tabs');
    const wrap = $('f-channel-wrap');
    const on = chans.length > 0;
    strip.classList.toggle('hidden', !on);
    wrap.classList.toggle('hidden', !on);
    if (!on) {
      state.channel = '';
      strip.innerHTML = '';
      return;
    }
    const names = ['main', ...chans.map((c) => c.name)];
    if (state.channel && !names.includes(state.channel)) state.channel = '';
    const counts = new Map();
    for (const m of state.snap.messages) counts.set(chanOf(m), (counts.get(chanOf(m)) || 0) + 1);
    const tab = (value, label, tip, extra = '') => {
      const sel = state.channel === value;
      return `<button type="button" role="tab" class="channel-tab ${sel ? 'on' : ''} ${extra}" data-channel="${esc(value)}" ` +
          `aria-selected="${sel}" tabindex="${sel ? 0 : -1}" title="${esc(tip)}" data-testid="swarm-channel-tab">${label}</button>`;
    };
    const byName = new Map(chans.map((c) => [c.name, c]));
    const html = tab('', 'All', 'Posts in every channel') + names.map((n) => {
      const c = byName.get(n);
      const count = counts.get(n) || 0;
      const tip = n === 'main' ? 'main: the whole swarm reads it' :
        `${n}${c?.topic ? ` · ${c.topic}` : ''}${c?.created_by ? `\ncreated by ${c.created_by}` : ''}${c?.archived ? '\narchived' : ''}`;
      return tab(n, `#${esc(n)}${count ? `<span class="chip-count">${count}</span>` : ''}`, tip, c?.archived ? 'archived' : '');
    }).join('');
    if (strip.innerHTML !== html) strip.innerHTML = html;
    const sel = $('f-channel');
    const opts = `<option value="">All channels</option>` +
        names.map((n) => `<option value="${esc(n)}">#${esc(n)}${byName.get(n)?.archived ? ' (archived)' : ''}</option>`).join('');
    if (sel.innerHTML !== opts) sel.innerHTML = opts;
    sel.value = state.channel;
    sel.classList.toggle('set', !!state.channel);
  }

  function setChannel(value) {
    state.channel = value || '';
    renderChannels();
    renderFeed();
  }

  // A post's channel chip (non-main posts only).
  function channelChipHtml(m) {
    const ch = chanOf(m);
    if (ch === 'main') return '';
    return `<button type="button" class="msg-channel" data-channel="${esc(ch)}" data-testid="swarm-message-channel" ` +
        `title="Posted in #${esc(ch)}; click to show only #${esc(ch)}">#${esc(ch)}</button>`;
  }

  function filtersActive() {
    return !!($('f-agent').value || $('f-mention').value || $('f-search').value.trim() || state.hiddenAgents.size || state.channel);
  }

  // The filter panel is collapsed by default; a dot on its toggle shows that
  // a filter inside it is narrowing the feed.
  function updateFilterToggle() {
    const hidden = !!($('f-agent').value || $('f-mention').value || state.hiddenAgents.size);
    const t = $('f-toggle');
    t.classList.toggle('active', hidden);
    t.title = hidden ? 'Filters (active)' : 'Filters';
  }
  function setFiltersOpen(open) {
    $('filters').classList.toggle('hidden', !open);
    $('f-toggle').setAttribute('aria-expanded', String(open));
  }

  function visibleMessages() {
    const s = state.snap;
    const from = $('f-agent').value;
    const to = $('f-mention').value;
    const q = $('f-search').value.trim().toLowerCase();
    const ch = state.channel;
    return s.messages.filter((m) => {
      if (ch && chanOf(m) !== ch) return false;
      if (state.hiddenAgents.has(m.agent)) return false;
      if (from && m.agent !== from) return false;
      if (to === '@none' && ((m.mentions || []).length || m.all || (m.channel_mentions || []).length)) return false;
      if (to === '@all' && !m.all) return false;
      if (to && to[0] !== '@' && !(m.all || (m.mentions || []).includes(to) || (m.via_channel || []).includes(to))) return false;
      if (q && !`${m.agent}\n${m.text}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  const nearBottom = () => window.innerHeight + window.scrollY >= document.body.scrollHeight - 80;
  const feedShown = () => state.view === 'board' && state.tab === 'feed';
  function scrollToLatest(behavior = 'auto') {
    state.stick = true;
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior });
  }
  // Re-pin to the newest post after the feed's height changes (late layout,
  // the pane going from hidden to visible, fonts or theme arriving), as long
  // as the user hasn't scrolled away from the bottom.
  function keepPinned() {
    if (feedShown() && state.stick && $('f-autoscroll').checked) scrollToLatest();
  }

  // A channel change (create, archive, subscribe, unsubscribe) as one quiet
  // system line: it never wakes anyone and is not part of the conversation.
  function controlHtml(m, { isNew = false } = {}) {
    const t = msgMs(m);
    const text = String(m.text || '').replace(/^\[channel\]\s*/, '');
    return `<div class="msg msg-system ${isNew ? 'new' : ''}" data-seq="${m.seq}" data-testid="swarm-control-message" role="note">` +
        `<span class="sys-text" title="${esc(`#${m.seq} · ${m.agent} · ${fmtFull(t)}`)}">${esc(text)}</span>` +
        `<time class="ts" datetime="${esc(isoTime(t))}">${esc(fmtClock(t))}</time></div>`;
  }

  // The row header already names the recipients, so a post's leading
  // "@a @b" is dropped from its preview.
  function stripLeadingMentions(text) {
    const t = String(text || '');
    const rest = t.replace(/^(\s*@[A-Za-z0-9_.-]+[,:]?)+\s*/, '');
    return rest || t;
  }

  function messageHtml(m, { isNew = false, unreadByMe = false } = {}) {
    if (isControl(m)) return controlHtml(m, { isNew });
    const targets = [...(m.mentions || [])].filter((n) => n !== m.agent);
    const open = state.expanded.has(m.seq);
    const onRoster = !!memberOf(m.agent);
    const t = msgMs(m);
    const tsTitle = esc(`#${m.seq} · ${fmtFull(t)}`);
    const dt = esc(isoTime(t));
    const cls = ['msg', isNew ? 'new' : '', unreadByMe ? 'unread-by-me' : '', state.targetSeq === m.seq ? 'target' : ''].filter(Boolean).join(' ');
    const color = window.SwarmHive?.colorOf ? window.SwarmHive.colorOf(m.agent) : '#8a8f98';
    const avatar = window.SwarmHive?.avatarHtml ? window.SwarmHive.avatarHtml(m.agent) :
        `<span class="msg-av" style="--av:${esc(color)}" aria-hidden="true">${esc((m.agent || '?').charAt(0).toUpperCase())}</span>`;
    const head = `<header class="msg-head">
            <span class="msg-who">
              <span class="msg-author" ${onRoster ? '' : 'title="Not on the roster"'}>@${esc(m.agent)}</span>
              ${channelChipHtml(m)}
              ${recipientsHtml(m)}
              ${!onRoster ? '<span class="msg-note">not on roster</span>' : ''}
            </span>
            <time class="ts" datetime="${dt}" title="${tsTitle}">#${m.seq} · ${esc(fmtClock(t))}</time>
          </header>`;
    return `<article class="${cls}" data-seq="${m.seq}" data-testid="swarm-message"` +
        ` aria-label="${esc(`${m.agent}${targets.length || m.all ? ' to ' + [...targets, ...(m.all ? ['all'] : [])].join(', ') : ''}, ${fmtClock(t)}`)}">
          ${avatar}${head}
          <div class="msg-body md ${open ? 'open' : ''}">${mdForMessage(m.seq, targets.length || m.all ? stripLeadingMentions(m.text) : m.text)}</div>
          <button type="button" class="msg-more hidden" data-testid="swarm-message-more" aria-expanded="${open}">${open ? 'Show less' : 'Show more'}</button>
      </article>`;
  }

  // Long posts collapse to a few lines with a "Show more" toggle; only posts
  // that actually overflow get one.
  function measureClamps() {
    const items = [...$('feed').querySelectorAll('.msg-body')].map((body) => {
      const wasOpen = body.classList.contains('open');
      body.classList.add('clamped');
      if (wasOpen) body.classList.remove('open');
      return { body, btn: body.nextElementSibling, wasOpen, overflows: false };
    });
    for (const item of items) {
      item.overflows = item.body.scrollHeight > item.body.clientHeight + 4;
    }
    for (const item of items) {
      if (item.wasOpen) item.body.classList.add('open');
      item.body.classList.toggle('clamped', item.overflows);
      item.btn?.classList.toggle('hidden', !item.overflows);
    }
  }

  // --- older history -------------------------------------------------------
  // The poll carries only the newest TAIL_MSGS posts. When the user scrolls to
  // the top (or clicks the banner), older posts are paged in from
  // /api/swarm/messages and prepended to state.snap.messages.
  function historyState() {
    const s = state.snap;
    if (!s) return { hasMore: false };
    const head = Number(s.head) || 0;
    const first = s.messages?.[0]?.seq || 0;
    // The server's hasMore wins once a page has been fetched: `truncated` only
    // describes the tail request, so leaving it in the condition would keep
    // asking for history that does not exist.
    const hasMore = state.historyHasMore == null ? (!!s.truncated || first > 1) : state.historyHasMore;
    return { hasMore, firstSeq: first, head };
  }

  async function loadEarlier() {
    const s = state.snap;
    const h = historyState();
    if (!s || !h.hasMore || state.earlierBusy) return;
    state.earlierBusy = true;
    setEarlierBanner('loading');
    try {
      const q = new URLSearchParams({ limit: String(EARLIER_PAGE), beforeSeq: String(h.firstSeq) });
      if (state.swarm) q.set('conversationId', state.swarm);
      const r = await getJson(`/api/swarm/messages?${q}`);
      if (r && r.stale) {
        // The board moved on past our cursor: take a fresh snapshot instead.
        state.etag = '';
        setEarlierBanner(null);
        return;
      }
      const older = Array.isArray(r?.messages) ? r.messages : [];
      // The server is the authority on whether anything older exists.
      if (typeof r?.hasMore === 'boolean') state.historyHasMore = r.hasMore;
      if (older.length) {
        const seen = new Set(s.messages.map((m) => m.seq));
        const prepend = older.filter((m) => !seen.has(m.seq));
        s.messages = prepend.concat(s.messages);
        for (const m of prepend) state.msgBySeq.set(m.seq, m);
        document.body.dataset.earlierLoaded = '1';
        const feed = $('feed');
        const before = feed.scrollHeight;
        renderFeed(new Set());
        feed.scrollTop += feed.scrollHeight - before;  // keep the reading position
      }
      setEarlierBanner(older.length && state.historyHasMore !== false ? null : 'end');
    } catch (e) {
      console.warn(e);
      setEarlierBanner('error');
    } finally {
      state.earlierBusy = false;
    }
  }

  function setEarlierBanner(kind) {
    const el = $('earlier-banner');
    if (!el) return;
    const h = historyState();
    const show = kind === 'loading' || kind === 'error' || kind === 'end' || h.hasMore;
    el.hidden = !show;
    if (!show) return;
    el.dataset.state = kind || 'more';
    el.textContent = kind === 'loading' ? 'Loading older posts…'
      : kind === 'error' ? 'Could not load older posts — click to retry'
      : kind === 'end' ? 'Start of the board'
      : 'Load older posts';
  }

  function renderFeed(newSet = new Set()) {
    const feed = $('feed');
    const wasNearBottom = nearBottom();
    const myCursor = state.me ? memberOf(state.me)?.last_read_seq ?? null : null;
    const msgs = visibleMessages();
    let dividerDone = false;
    const html = msgs.map((m) => {
      const unreadByMe = myCursor !== null && m.seq > myCursor && m.agent !== state.me && seesNow(m);
      let pre = '';
      if (unreadByMe && !dividerDone) {
        dividerDone = true;
        pre = `<div class="divider" role="separator" data-testid="swarm-unread-divider">New</div>`;
      }
      return pre + messageHtml(m, { isNew: newSet.has(m.seq), unreadByMe });
    }).join('');
    updateFilterToggle();
    if (html) {
      feed.innerHTML = html;
    } else if (state.snap.messages.length) {
      feed.innerHTML = `<div class="feed-empty" data-testid="swarm-feed-empty">${ICON.search}
          <div class="feed-empty-title">No posts match</div>
          <div>Try a different search or member filter.</div>
          <button type="button" class="ghost-btn" data-clear-filters data-testid="swarm-clear-filters">Clear filters</button></div>`;
    } else {
      feed.innerHTML = `<div class="feed-empty" data-testid="swarm-feed-empty">${ICON.inbox}
          <div class="feed-empty-title">No posts yet</div>
          <div>Posts to the swarm board will appear here as members talk.</div></div>`;
    }
    if (state.view === 'board' && state.tab === 'feed') { measureClamps(); setEarlierBanner(null); }
    if ($('f-autoscroll').checked && state.tab === 'feed' &&
        (state.firstLoad || state.stick || (newSet.size && wasNearBottom))) {
      scrollToLatest();
    }
    updateJump();
  }

  function updateJump() {
    const show = state.tab === 'feed' && state.view === 'board' && !nearBottom() && document.body.scrollHeight > window.innerHeight * 1.5;
    $('jump-latest').classList.toggle('hidden', !show);
  }

  function renderMembers() {
    // Drawn by hive.js, which index.html loads before this file.
    window.SwarmHive.update(state.snap, $('members'), { view: 'cards' });
  }

  // Pill width that fits status dot + label (12px medium is ~6.8px a character).
  const pillWidth = (id, maxW) => Math.min(maxW, Math.max(72, 36 + Math.ceil(String(id).length * 6.8)));

  function layout(nodes, width) {
    // Up to ~16 nodes: an ellipse with the coordinator at the top, so worker-to-worker
    // edges are chords rather than running through neighbours. Bigger swarms wrap in rows.
    const nodeH = 28;
    if (nodes.length <= 16) {
      const pos = new Map();
      const n = nodes.length;
      const w = Math.min(144, Math.max(116, width / Math.max(4, Math.ceil(n / 2) + 1) - 10));
      const rx = Math.max(60, width / 2 - w / 2 - 14);
      const ry = n <= 2 ? 60 : Math.min(220, Math.max(110, n * 20));
      const cx = width / 2, cy = ry + nodeH / 2 + 20;
      nodes.forEach((node, i) => {
        const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
        pos.set(node.id, { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a), w: pillWidth(node.id, w), h: nodeH });
      });
      return { pos, height: cy + ry + nodeH / 2 + 20 };
    }
    // Coordinator row on top, workers below (wrapping), outsiders last.
    const rows = new Map();
    for (const n of nodes) {
      if (!rows.has(n.row)) rows.set(n.row, []);
      rows.get(n.row).push(n);
    }
    const pos = new Map();
    const minNodeW = 96, lineH = 64, rowGap = 40;
    const perLine = Math.max(1, Math.floor(width / (minNodeW + 12)));
    let y = 32;
    for (const [, list] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
      for (let i = 0; i < list.length; i += perLine) {
        const line = list.slice(i, i + perLine);
        const gap = width / (line.length + 1);
        const w = Math.min(140, Math.max(minNodeW, gap - 12));
        // Stagger alternate nodes on wide lines so edges between neighbours stay visible.
        line.forEach((n, j) => pos.set(n.id, { x: gap * (j + 1), y: y + (line.length > 3 && j % 2 ? 14 : 0), w: pillWidth(n.id, Math.min(w, gap - 8)), h: nodeH }));
        y += lineH;
      }
      y += rowGap;
    }
    return { pos, height: y - rowGap + 14 };
  }

  // ---------- graph + replay ----------
  // Channel control lines are bookkeeping, not posts: the graph skips them.
  const graphMsgs = () => (state.snap?.messages || []).filter((m) => !isControl(m));
  // idx null = live (show everything). animatedSeq: the replay message whose
  // travelling dot has already been started (see renderGraph).
  const replay = { idx: null, playing: false, timer: null, animatedSeq: null };

  function edgeGeom(a, b) {
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len, ny = dx / len, bend = 24;
    const mx = (a.x + b.x) / 2 + nx * bend, my = (a.y + b.y) / 2 + ny * bend;
    // Trim ends at the box border (plus a small gap) so arrowheads stay visible.
    const trim = (p, q) => {
      const tx = q.x - p.x, ty = q.y - p.y, l = Math.hypot(tx, ty) || 1;
      const ux = tx / l, uy = ty / l;
      const toBorder = Math.min(ux ? p.w / 2 / Math.abs(ux) : Infinity, uy ? p.h / 2 / Math.abs(uy) : Infinity);
      const t = Math.min(0.45 * l, toBorder + 4);
      return { x: p.x + ux * t, y: p.y + uy * t };
    };
    const s1 = trim(a, { x: mx, y: my }), e1 = trim(b, { x: mx, y: my });
    return { d: `M${s1.x},${s1.y} Q${mx},${my} ${e1.x},${e1.y}`, mx, my, end: e1 };
  }

  // One graph model for both the live SVG and the GIF export: same nodes,
  // same edges, same coordinates. opt.upto=null shows everything (live).
  function graphModel(opt) {
    const s = state.snap;
    if (!s) return null;
    const width = Math.max(opt.width || $('graph')?.clientWidth || 0, 320);
    const expandAll = opt.expandAll;
    const hideInactive = opt.hideInactive;
    const all = opt.messages;
    const memberNames = new Set(s.members.map((m) => m.name));
    const outsiders = [...new Set(all.map((m) => m.agent))].filter((n) => !memberNames.has(n) && !isRoleWorker(n));
    // Role-worker nodes are left out, which also drops every edge to or from
    // them (edges need both ends placed).
    const allNodes = [
      ...s.members.filter((m) => !isRoleWorker(m)).map((m) => ({ id: m.name, row: m.role === 'coordinator' ? 0 : 1, m })),
      ...outsiders.map((n) => ({ id: n, row: 2, m: null })),
    ];

    const replaying = opt.upto !== null && opt.upto !== undefined;
    const upto = replaying ? Math.min(opt.upto, all.length) : all.length;
    const msgs = all.slice(0, upto);
    const current = replaying && upto > 0 ? all[upto - 1] : null;

    // While replaying, members light up the first time they post or are called on.
    const active = new Set(['coordinator']);
    const edges = new Map();  // "from>to" -> {direct, viaAll}
    const unaddressed = new Map();  // poster -> posts calling on nobody
    const broadcasts = new Map();  // poster -> @all posts (badged when not expanded)
    const bump = (k, field) => { const e = edges.get(k) || { direct: 0, viaAll: 0 }; e[field]++; edges.set(k, e); };
    for (const m of msgs) {
      if (isRoleWorker(m.agent)) continue;
      active.add(m.agent);
      const { direct, viaAll } = targetsOf(m, expandAll);
      if (m.all) broadcasts.set(m.agent, (broadcasts.get(m.agent) || 0) + 1);
      if (!direct.size && !viaAll.size && !m.all && !(m.mentions || []).some((n) => n !== m.agent))
        unaddressed.set(m.agent, (unaddressed.get(m.agent) || 0) + 1);
      for (const t of direct) {
        active.add(t);
        bump(`${m.agent}>${t}`, 'direct');
      }
      for (const t of viaAll) {
        if (!hideInactive) active.add(t);
        bump(`${m.agent}>${t}`, 'viaAll');
      }
    }
    const currentDirect = current && !isRoleWorker(current.agent)
      ? new Set([current.agent, ...targetsOf(current, false).direct])
      : new Set();
    const isKilled = (n) => Boolean(n.m?.killed || n.m?.status === 'killed');
    const nodes = hideInactive
      ? allNodes.filter((n) => currentDirect.has(n.id) || (active.has(n.id) && !isKilled(n)))
      : allNodes;
    let curTargets = new Set();
    if (current) {
      const { direct, viaAll } = targetsOf(current, expandAll);
      curTargets = new Set([...direct, ...viaAll]);
    }
    // Live view plays the current-edge animation once per message and pulses
    // freshly arrived edges; the export pass opts out so it never consumes them.
    const animateCur = !!current && !opt.exporting;
    const newEdgeKeys = opt.exporting ? new Set() : state.newEdgeKeys;
    if (!opt.exporting) state.newEdgeKeys = new Set();
    const { pos, height } = layout(nodes, width);
    return { nodes, pos, height, width, edges, unaddressed, broadcasts,
      active, current, curTargets, max: Math.max(1, ...[...edges.entries()]
        .filter(([k]) => { const [f, t] = k.split('>'); return pos.has(f) && pos.has(t); })
        .map(([, e]) => e.direct + e.viaAll)), animateCur, newEdgeKeys, all, upto };
  }

  // --- GIF export -----------------------------------------------------------
  // Renders the live graph model to a canvas (no DOM clone, so colors are
  // explicit) and encodes the replay into an animated GIF with SwarmGif.
  function canvasTheme() {
    const css = getComputedStyle(document.body);
    const read = (name, fallback) => (css.getPropertyValue(name) || '').trim() || fallback;
    return {
      bg: read('--bg', '#14161a'),
      fg: read('--ink', '#e6e8eb'),
      muted: read('--ink-2', '#9aa0aa'),
      box: read('--card', 'rgba(255,255,255,.06)'),
      line: read('--line', 'rgba(255,255,255,.16)'),
      accent: read('--accent', '#6ea8fe'),
      font: read('--font', 'system-ui, -apple-system, Segoe UI, sans-serif'),
    };
  }

  function drawGraphToCanvas(ctx, g, opt) {
    const t = opt.theme;
    const scale = opt.scale || 1;
    const padY = 8, headerH = 36, footerH = 34;
    const W = opt.width, H = opt.height;
    ctx.save();
    ctx.scale(scale, scale);
    ctx.fillStyle = t.bg;
    ctx.fillRect(0, 0, W, H);

    // header: title + step label
    ctx.textBaseline = 'middle';
    const title = String(opt.title || 'Swarm');
    const label = opt.stepLabel || '';
    ctx.font = `400 11.5px ${t.font}`;
    const stepW = label ? ctx.measureText(label).width : 0;
    ctx.fillStyle = t.fg;
    ctx.font = `600 13px ${t.font}`;
    ctx.fillText(fitCanvasText(ctx, title, Math.max(40, W - 28 - stepW - 14)), 14, headerH / 2);
    ctx.font = `400 11.5px ${t.font}`;
    ctx.fillStyle = t.muted;
    if (label) ctx.fillText(label, W - 14 - stepW, headerH / 2);

    const gx = 0, gy = headerH + padY;

    // edges
    for (const [k, e] of g.edges) {
      const [from, to] = k.split('>');
      const a = g.pos.get(from), b = g.pos.get(to);
      if (!a || !b) continue;
      const n = e.direct + e.viaAll;
      const { d, mx, my, end } = edgeGeom(a, b);
      const cur = opt.current && from === opt.current.agent &&
        opt.curTargets && opt.curTargets.has(to);
      const path = new Path2D(d);
      ctx.save();
      ctx.translate(gx, gy);
      ctx.lineWidth = 1 + (3 * n) / g.max;
      ctx.strokeStyle = cur ? t.accent : (e.direct ? t.line : t.line);
      ctx.globalAlpha = opt.past && !cur ? 0.35 : (e.direct ? 0.9 : 0.55);
      if (!e.direct) ctx.setLineDash([4, 4]);
      ctx.stroke(path);
      ctx.setLineDash([]);
      // arrowhead
      ctx.globalAlpha = 1;
      ctx.fillStyle = cur ? t.accent : t.line;
      ctx.beginPath();
      ctx.arc(end.x, end.y, 3, 0, Math.PI * 2);
      ctx.fill();
      if (n > 1) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = t.muted;
        ctx.font = `600 10px ${t.font}`;
        ctx.textAlign = 'center';
        ctx.fillText(String(n), mx, my);
        ctx.textAlign = 'left';
      }
      ctx.restore();
    }

    // nodes
    for (const n of g.nodes) {
      const p = g.pos.get(n.id);
      if (!p) continue;
      const on = !opt.replaying || g.active.has(n.id);
      const hot = opt.current && (n.id === opt.current.agent || (opt.curTargets && opt.curTargets.has(n.id)));
      ctx.save();
      ctx.translate(gx, gy);
      ctx.globalAlpha = on ? 1 : 0.35;
      ctx.beginPath();
      roundRectPath(ctx, p.x - p.w / 2, p.y - p.h / 2, p.w, p.h, p.h / 2);
      ctx.fillStyle = hot ? t.accent : t.box;
      ctx.fill();
      ctx.lineWidth = hot ? 1.6 : 1;
      ctx.strokeStyle = hot ? t.accent : t.line;
      ctx.stroke();
      ctx.fillStyle = hot ? '#0b0d10' : t.fg;
      ctx.font = `600 11.5px ${t.font}`;
      ctx.textBaseline = 'middle';
      const maxChars = Math.max(4, Math.floor((p.w - 24) / 6.6));
      const label = n.id.length > maxChars ? n.id.slice(0, maxChars - 1) + '…' : n.id;
      ctx.fillText(label, p.x - p.w / 2 + 12, p.y + 0.5);
      ctx.restore();
    }

    // footer: posts · members
    ctx.save();
    ctx.translate(gx, H - footerH / 2);
    ctx.globalAlpha = 1;
    ctx.fillStyle = t.muted;
    ctx.font = `400 11.5px ${t.font}`;
    ctx.textBaseline = 'middle';
    const posts = g.all.length;
    ctx.fillText(fitCanvasText(ctx, `${posts} post${posts === 1 ? '' : 's'} · ${g.nodes.length} nodes`, W - 28), 14, 0);
    ctx.restore();
    ctx.restore();
  }

  // The canvas has no text-overflow, so a long swarm title would run under the
  // step label. Binary-search the longest prefix that fits, with an ellipsis.
  function fitCanvasText(ctx, text, maxW) {
    const str = String(text || '');
    if (maxW <= 0) return '';
    if (ctx.measureText(str).width <= maxW) return str;
    const ell = '\u2026';
    const ellW = ctx.measureText(ell).width;
    let lo = 0, hi = str.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (ctx.measureText(str.slice(0, mid)).width + ellW <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return lo > 0 ? str.slice(0, lo) + ell : '';
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h);
    ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr);
    ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  // The board runs inside a sidebar frame, so a programmatic <a download> is
  // blocked when the frame is sandboxed without allow-downloads. Walk the
  // ancestor chain: any sandboxed or cross-origin frame means the browser will
  // refuse the download, so the export has to offer the GIF instead.
  function isDownloadSandboxed() {
    if (window.self === window.top) return false;
    let cur = window;
    while (cur !== cur.parent) {
      try {
        const fe = cur.frameElement;
        if (!fe) return true;
        if (fe.hasAttribute('sandbox') && !fe.sandbox?.contains('allow-downloads')) return true;
        cur = cur.parent;
      } catch {
        return true;
      }
    }
    return false;
  }

  let activeGifModalUrl = null;

  function closeGifModal() {
    $('gif-modal')?.classList.add('hidden');
    $('gif-modal-img')?.removeAttribute('src');
    $('gif-modal-open')?.removeAttribute('href');
    if (activeGifModalUrl) {
      try { URL.revokeObjectURL(activeGifModalUrl); } catch {}
      activeGifModalUrl = null;
    }
  }

  // Shown when the download cannot be triggered: the GIF is displayed and
  // linked, so the user can save it from the browser instead.
  function showGifModal(blob, filename, title, metaText) {
    closeGifModal();
    const url = URL.createObjectURL(blob);
    activeGifModalUrl = url;
    const modal = $('gif-modal');
    if (!modal) { URL.revokeObjectURL(url); activeGifModalUrl = null; return false; }
    const titleEl = $('gif-modal-title');
    if (titleEl) titleEl.textContent = filename;
    const metaEl = $('gif-modal-meta');
    if (metaEl) metaEl.textContent = metaText;
    const img = $('gif-modal-img');
    if (img) { img.src = url; img.alt = `${title} graph replay`; }
    const open = $('gif-modal-open');
    if (open) open.href = url;
    modal.classList.remove('hidden');
    $('gif-modal-close')?.focus();
    return true;
  }

  function gifFilename(title) {
    const slug = String(title || 'swarm').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    return `${slug || 'swarm'}-graph.gif`;
  }

  async function exportGraphGif() {
    if (state.gifExporting) return;
    const s = state.snap;
    if (!s || !window.SwarmGif?.createEncoder) { toast('GIF encoder unavailable.'); return; }
    const btn = $('graph-export-gif');
    const lbl = $('graph-export-gif-label');
    state.gifExporting = true;
    if (btn) btn.disabled = true;
    if (lbl) lbl.textContent = 'Exporting…';
    try {
      const expandAll = $('g-all').checked;
      const hideInactive = $('g-hide-inactive')?.checked || false;
      const speed = parseFloat($('replay-speed').value) || 1;
      const all = graphMsgs();
      const title = s.title || 'Swarm';
      const width = Math.min(720, Math.max(520, Math.round($('graph')?.clientWidth || 640)));
      const probe = graphModel({ expandAll, hideInactive, messages: all, upto: all.length, width, exporting: true });
      if (!probe) return;
      // Cap frames on huge swarms: sample evenly so the arc still reads.
      const MAX_STEPS = 120;
      const stepKs = [];
      if (all.length <= MAX_STEPS) {
        for (let k = 1; k <= all.length; k++) stepKs.push(k);
      } else {
        for (let i = 0; i < MAX_STEPS; i++) {
          const k = Math.round(1 + (i * (all.length - 1)) / (MAX_STEPS - 1));
          if (stepKs[stepKs.length - 1] !== k) stepKs.push(k);
        }
      }
      const headerH = 36, footerH = 34, padY = 8;
      const logicalH = Math.ceil(headerH + padY * 2 + probe.height + footerH);
      const scale = logicalH > 900 ? 900 / logicalH : 1;
      const cw = Math.max(1, Math.round(width * scale));
      const ch = Math.max(1, Math.round(logicalH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw; canvas.height = ch;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('canvas 2d unavailable');
      const theme = canvasTheme();
      const frame = (k) => {
        const g = graphModel({ expandAll, hideInactive, messages: all, upto: k, width, exporting: true });
        drawGraphToCanvas(ctx, g, {
          theme, width, height: logicalH, scale, title, stepLabel: `${k} / ${all.length}`,
          replaying: true, current: g.current, curTargets: g.curTargets, past: k < all.length,
        });
        return ctx.getImageData(0, 0, cw, ch).data;
      };
      const delayFor = (k) => {
        const base = Math.round(Math.min(1400, Math.max(260, 700 / speed)));
        return k === 0 ? Math.round(base * 1.2) : base;
      };
      const frames = [];
      const first = graphModel({ expandAll, hideInactive, messages: all, upto: 0, width, exporting: true });
      drawGraphToCanvas(ctx, first, { theme, width, height: logicalH, scale, title, stepLabel: `0 / ${all.length}`, replaying: true, current: null, curTargets: new Set(), past: true });
      const startPx = new Uint8Array(ctx.getImageData(0, 0, cw, ch).data);
      const enc = window.SwarmGif.createEncoder({ width: cw, height: ch, sampleFrames: [startPx], repeat: 0, useDelta: stepKs.length > 1 });
      enc.addFrame(startPx, delayFor(0));
      for (let i = 0; i < stepKs.length; i++) {
        enc.addFrame(frame(stepKs[i]), delayFor(stepKs[i]));
        if (lbl && (i % 5 === 0)) lbl.textContent = `${Math.round(((i + 1) / stepKs.length) * 100)}%`;
        if (i % 8 === 7) await new Promise((r) => setTimeout(r, 0));
      }
      const bytes = enc.finish();
      const blob = new Blob([bytes], { type: 'image/gif' });
      const name = gifFilename(title);
      const meta = `${stepKs.length + 1} frames · ${cw}×${ch} · ${fmtBytes(bytes.length)}`;
      if (isDownloadSandboxed()) {
        // No download attribute in a sandboxed frame: show it and let the user save it.
        showGifModal(blob, name, title, meta) ||
          toast(`Export ready: ${name} (${meta}). Open it in a tab to save.`);
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      }
      toast(`Exported ${name} · ${meta}`);
    } catch (e) {
      console.warn(e);
      toast('GIF export failed.');
    } finally {
      state.gifExporting = false;
      if (btn) btn.disabled = false;
      if (lbl) lbl.textContent = 'GIF';
    }
  }

  function renderGraph() {
    if (!state.snap) return;
    // The hive map is its own renderer: it derives per-bee state from the posts
    // up to the replay point and draws SVG hexes, so the mention graph is moot.
    if (state.gview === 'hive') {
      const hive = $('hive');
      $('graph')?.classList.add('hidden');
      document.querySelector('.graph-legend')?.classList.add('hidden');
      if (hive && window.SwarmHive?.map) {
        hive.classList.remove('hidden');
        window.SwarmHive.map(state.snap, hive, { seq: replay.idx == null ? null : graphMsgs()[replay.idx - 1]?.seq ?? null });
      }
      return;
    }
    $('hive')?.classList.add('hidden');
    $('graph')?.classList.remove('hidden');
    document.querySelector('.graph-legend')?.classList.remove('hidden');
    const svg = $('graph');
    const expandAll = $('g-all').checked;
    const hideInactive = $('g-hide-inactive')?.checked || false;
    const g = graphModel({
      expandAll, hideInactive, messages: graphMsgs(),
      upto: replay.idx, width: svg.clientWidth, exporting: false,
    });
    if (!g) return;
    const { nodes, pos, height, width, edges, unaddressed, broadcasts, active, current, curTargets } = g;
    const all = g.all, upto = g.upto;
    const replaying = replay.idx !== null;
    if (current) replay.animatedSeq = current.seq;
    const animateCur = g.animateCur;
    const newEdgeKeys = g.newEdgeKeys;
    const max = g.max;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.style.height = `${height}px`;

    const isActive = (id) => !replaying || active.has(id);
    const isCur = (from, to) => current && from === current.agent && curTargets.has(to);
    // renderGraph rebuilds the SVG on every snapshot change (member
    // transcripts change it every poll while members work), on resize and on
    // tab switches, so an animation emitted on every render replays over and
    // over. Each one plays once, for the message that caused it: the current
    // replay message's dot and pulse only the first time that message is
    // shown (stepping away and back plays them again), and live pulses for
    // new posts only in the first render after they arrive. `animateCur` and
    // `newEdgeKeys` come from graphModel so the export pass never mutates them.
    let edgesSvg = '', countsSvg = '', dots = '', curIdx = 0;
    for (const [k, e] of edges) {
      const [from, to] = k.split('>');
      const a = pos.get(from), b = pos.get(to);
      if (!a || !b) continue;
      const n = e.direct + e.viaAll;
      const { d, mx, my, end } = edgeGeom(a, b);
      const w = 1 + (3 * n) / max;
      const cur = isCur(from, to);
      const pulse = replaying ? cur && animateCur : newEdgeKeys.has(k);
      const id = cur ? `cur-edge-${curIdx++}` : '';
      edgesSvg += `<path ${id ? `id="${id}"` : ''} class="edge ${e.direct ? '' : 'via-all'} ${pulse ? 'pulse' : ''} ${cur ? 'cur' : ''} ${replaying && !cur ? 'past' : ''}" d="${d}" ` +
        `stroke-width="${w.toFixed(2)}" marker-end="url(#arrow)"><title>${esc(from)} → ${esc(to)}: ${e.direct} direct` +
        `${e.viaAll ? `, ${e.viaAll} via @all` : ''}</title></path>`;
      if (n > 1) countsSvg += `<text class="count" x="${mx}" y="${my + 3}" text-anchor="middle">${n}</text>`;
      if (id && animateCur) {
        dots += `<circle class="msg-dot" r="4.5"><animateMotion class="dot-anim" dur="0.9s" begin="indefinite" fill="freeze"><mpath href="#${id}"/></animateMotion></circle>`;
      } else if (id) {
        // Already played: rest where the animation froze, at the arrowhead.
        dots += `<circle class="msg-dot" r="4.5" cx="${end.x}" cy="${end.y}"/>`;
      }
    }
    const defs = '<marker id="arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" orient="auto-start-reverse">' +
        '<path class="arrowhead" d="M1,1.2 L9,5 L1,8.8 Q2.6,5 1,1.2 z"/></marker>';
    let nodesSvg = '';
    for (const n of nodes) {
      const p = pos.get(n.id);
      const status = n.m?.status || '';
      const dotX = p.x - p.w / 2 + 14;  // status dot centre x
      const labelX = status ? dotX + 9 : p.x - p.w / 2 + 12;
      const maxChars = Math.max(4, Math.floor((p.x + p.w / 2 - 10 - labelX) / 6.8));
      const label = n.id.length > maxChars ? n.id.slice(0, maxChars - 1) + '…' : n.id;
      const hot = current && (n.id === current.agent || curTargets.has(n.id));
      const ring = unaddressed.get(n.id);
      const bcast = expandAll ? 0 : broadcasts.get(n.id) || 0;
      const bw = 30 + 6 * String(bcast).length;  // "@all N" pill at 9px semibold
      const tip = n.m
        ? `${n.id} · ${n.m.role}${n.m.model ? ' · ' + n.m.model : ''} · ${statusLabel(status)} · ${n.m.steps || 0} steps · ${n.m.posts} posts · ${n.m.unread} unread${ring ? ` · ${ring} unaddressed` : ''}${broadcasts.get(n.id) ? ` · ${broadcasts.get(n.id)} @all` : ''}${n.m.activity && status === 'working' ? `\n${n.m.activity}` : ''}${n.m.owner ? `\non ${n.m.owner.label}` : ''}${n.m.conversation_id && n.m.local !== false && canOpenConversation() ? '\nClick to open conversation' : ''}`
        : `${n.id} (not on the roster)`;
      const cls = ['node', isActive(n.id) ? '' : 'inactive', hot ? 'hot' : '', status === 'killed' ? 'killed' : '', n.m ? '' : 'outsider'].filter(Boolean).join(' ');
      nodesSvg += `<g class="${cls}" data-conv="${esc(n.m?.conversation_id || '')}">` +
        `<title>${esc(tip)}</title>` +
        (ring ? `<rect class="ring" x="${p.x - p.w / 2 - 4}" y="${p.y - p.h / 2 - 4}" width="${p.w + 8}" height="${p.h + 8}" rx="${p.h / 2 + 4}"/>` : '') +
        `<rect class="node-box" x="${p.x - p.w / 2}" y="${p.y - p.h / 2}" width="${p.w}" height="${p.h}" rx="${p.h / 2}"/>` +
        (status ? `<circle class="status-dot ${esc(status)}" cx="${dotX}" cy="${p.y}" r="3.25"/>` : '') +
        `<text class="node-label" x="${labelX}" y="${p.y + 4}">${esc(label)}</text>` +
        (bcast ? `<g class="bcast"><rect x="${p.x + p.w / 2 - bw + 6}" y="${p.y - p.h / 2 - 7}" width="${bw}" height="14" rx="7"/>` +
          `<text x="${p.x + p.w / 2 - bw / 2 + 6}" y="${p.y - p.h / 2 + 3}" text-anchor="middle">@all ${bcast}</text></g>` : '') +
        `</g>`;
    }
    svg.innerHTML = `<defs>${defs}</defs>${edgesSvg}${nodesSvg}${countsSvg}${dots}`;
    // SVG animations inserted via innerHTML start on the document clock (long past),
    // so trigger the travelling dots explicitly.
    svg.querySelectorAll('.dot-anim').forEach((a) => a.beginElement?.());
    renderReplayBar(all, upto, current);
  }

  function renderReplayBar(all, upto, current) {
    const slider = $('replay-slider');
    slider.max = String(all.length);
    slider.value = String(upto);
    slider.style.setProperty('--pct', `${all.length ? (100 * upto) / all.length : 100}%`);
    const play = $('replay-play');
    const playIcon = replay.playing ? 'pause' : 'play';
    if (play.dataset.icon !== playIcon) {
      play.innerHTML = ICON[playIcon];
      play.dataset.icon = playIcon;
      play.setAttribute('aria-label', replay.playing ? 'Pause replay' : 'Play replay');
    }
    const liveBtn = $('replay-live');
    liveBtn.classList.toggle('on', replay.idx === null);
    liveBtn.setAttribute('aria-pressed', String(replay.idx === null));
    $('replay-start').disabled = replay.idx === 0;
    $('replay-back').disabled = upto <= 0;
    $('replay-fwd').disabled = replay.idx === null || upto >= all.length;
    const t0 = all.length ? msgMs(all[0]) : 0;
    const label = $('replay-label');
    if (replay.idx === null) {
      label.innerHTML = `<b>${plural(all.length, 'post')}</b>` + (all.length > 1 ? ` over ${esc(fmtDur(msgMs(all[all.length - 1]) - t0))}` : '');
    } else {
      label.innerHTML = `<b>${upto}</b> of ${all.length}` + (current ? ` · #${current.seq} at ${esc(fmtClock(msgMs(current)))} (+${esc(fmtDur(msgMs(current) - t0))})` : '');
    }
    const cap = $('replay-caption');
    if (!current) {
      cap.classList.add('hidden');
      cap.innerHTML = '';
      return;
    }
    cap.classList.remove('hidden');
    cap.innerHTML = `<div class="msg-head">
          <span class="msg-who">
            <span class="msg-author">${esc(current.agent)}</span>
            ${recipientsHtml(current)}
          </span>
          <span class="ts" title="${esc(`#${current.seq} · ${fmtFull(msgMs(current))}`)}">${esc(fmtClock(msgMs(current)))}</span>
        </div>
        <div class="msg-body md open">${md(current.text)}</div>`;
    sizeReplayCaption();
  }

  // Lets the replay caption's body grow to the bottom of the pane (less the
  // caption's and .main's bottom padding) before it scrolls. Measured from the
  // top of the document, so the room does not depend on the scroll position.
  function sizeReplayCaption() {
    const cap = $('replay-caption');
    const body = cap.querySelector('.msg-body');
    if (!body) return;
    const capPad = parseFloat(getComputedStyle(cap).paddingBottom) || 0;
    const mainPad = parseFloat(getComputedStyle(document.querySelector('.main')).paddingBottom) || 0;
    const top = body.getBoundingClientRect().top + window.scrollY;
    cap.style.setProperty('--caption-room', `${Math.floor(window.innerHeight - top - capPad - mainPad)}px`);
  }

  function replayDelay(all, idx) {
    const speed = parseFloat($('replay-speed').value) || 1;
    if ($('replay-timing').value === 'even' || idx <= 0 || idx >= all.length)
      return 1400 / speed;
    // Real-time, compressed: 1 minute of wall time = 1 second at 1x, clamped.
    const gap = msgMs(all[idx]) - msgMs(all[idx - 1]);
    return Math.min(4000, Math.max(250, (gap || 0) / 60 / speed));
  }

  function replayStop() {
    replay.playing = false;
    clearTimeout(replay.timer);
    replay.timer = null;
  }

  function replayTick() {
    const all = graphMsgs();
    if (replay.idx === null || replay.idx >= all.length) {
      replayStop();
      renderGraph();
      return;
    }
    replay.idx += 1;
    renderGraph();
    if (replay.idx >= all.length) {
      replayStop();
      renderGraph();
      return;
    }
    replay.timer = setTimeout(replayTick, replayDelay(all, replay.idx));
  }

  function replaySeek(idx) {
    replayStop();
    replay.idx = Math.max(0, Math.min(idx, graphMsgs().length));
    renderGraph();
  }

  function replayToggle() {
    if (replay.playing) {
      replayStop();
      renderGraph();
      return;
    }
    const n = graphMsgs().length;
    if (!n) return;
    if (replay.idx === null || replay.idx >= n) replay.idx = 0;
    replay.playing = true;
    replay.timer = setTimeout(replayTick, 300);
    renderGraph();
  }

  function replayLive() {
    replayStop();
    replay.idx = null;
    renderGraph();
  }

  function fmtBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  // The Raw tab is not part of the poll payload, so fetch it the first time the
  // tab is shown (and again when the swarm changes).
  async function ensureRaw(kind) {
    const s = state.snap;
    if (!s) return;
    if (s.raw && s.rawKey === `${state.swarm}:${state.rawKind}`) return;
    if (state.rawLoading === `${state.swarm}:${kind}`) return;
    state.rawLoading = `${state.swarm}:${kind}`;
    try {
      const q = new URLSearchParams();
      if (state.swarm) q.set('conversationId', state.swarm);
      const r = await getJson(`/api/swarm/raw?${q}`);
      if (r && r.raw) {
        s.raw = r.raw;
        s.rawKey = `${state.swarm}:${state.rawKind}`;
      }
    } catch (e) {
      console.warn(e);
    } finally {
      state.rawLoading = '';
      if (state.tab === 'raw') renderRaw();
    }
  }

  function renderRaw() {
    const s = state.snap;
    if (!s.raw) {
      ensureRaw(state.rawKind);
      $('raw').textContent = '(loading…)';
      return;
    }
    const text = s.raw?.[state.rawKind] ?? '';
    const file = { members: 'members.json', board: 'board.jsonl', view: 'view.json' }[state.rawKind] || '';
    const lines = text ? text.split('\n').filter(Boolean).length : 0;
    const dir = state.rawKind === 'view' ? s.view?.dir || s.dir : s.dir;
    const path = dir ? `${dir}/${file}` : file;
    // The path ellipsizes from the left (dir=rtl) so the file name stays visible.
    $('raw-meta').innerHTML = `<span class="path" title="${esc(path)}"><span dir="ltr">${esc(path)}</span></span>` +
        `<span class="size">· ${esc(fmtBytes(text.length))}${state.rawKind === 'board' ? ` · ${plural(lines, 'line')}` : ''}</span>`;
    const shown = text || '(empty)';
    // Avoid resetting the user's text selection when nothing changed.
    if ($('raw').textContent !== shown) $('raw').textContent = shown;
    document.querySelectorAll('.raw-btn').forEach((b) => {
      const on = b.dataset.raw === state.rawKind;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }

  // ---------- overview (narrator) ----------
  // Must match main.mjs ROLE_WORKER_RE: role workers are recognised
  // generically by m.role (anything other than 'worker' and 'coordinator'),
  // with a name regex fallback for older boards.
  const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
  const roleOf = (m) => {
    if (!m || typeof m !== 'object') return '';
    if (m.role && m.role !== 'worker') return m.role;
    const match = String(m.name ?? '').match(/^(narrator|monitor)(?:-\d+)?$/);
    return match ? match[1] : m.role || '';
  };
  const isRoleWorker = (m) => {
    if (typeof m === 'string') m = memberOf(m) || { name: m };
    if (!m || typeof m !== 'object') return false;
    return Boolean(
      m.roleWorker ||
      (m.role && m.role !== 'worker' && m.role !== 'coordinator') ||
      ROLE_WORKER_RE.test(String(m.name ?? ''))
    );
  };
  const WATCHDOG_MS = 3000;          // READY / RENDERED deadline while visible
  const FRAME_MSG_MAX = 8 * 1024;    // largest message accepted from the frame
  const ITEM_ID_RE = /^[a-z0-9-]{1,40}$/;
  const STALE_LAG = 10;              // posts behind before the view is stale
  const STALE_IDLE_MS = 60 * 1000;   // ...or idle this long with unread posts
  const WS_STATES = ['active', 'blocked', 'review', 'queued', 'done', 'failed'];
  const ATT_KINDS = ['decision', 'failure', 'review', 'stuck', 'quota', 'error', 'fyi'];
  const SEVERITIES = ['high', 'med', 'low'];
  const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
      "img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; " +
      "form-action 'none'; base-uri 'none'";
  const FRAME_INBOUND = new Set(['READY', 'RENDERED', 'ERROR', 'NAVIGATE', 'FEEDBACK_INTENT']);
  // Host theme tokens handed to the frame, each with the local token that
  // carries its standalone fallback.
  const THEME_TOKENS = [
    ['--background', '--sw-bg'], ['--foreground', '--sw-fg'], ['--card', '--sw-card'],
    ['--card-foreground', '--sw-fg'], ['--card-border', '--sw-card-border'], ['--border', '--sw-border'],
    ['--primary', '--sw-primary'], ['--primary-foreground', '--sw-primary-fg'],
    ['--secondary', '--sw-secondary'], ['--secondary-foreground', '--sw-fg-2'],
    ['--muted', '--sw-muted'], ['--muted-foreground', '--sw-fg-muted'],
    ['--accent', '--sw-fill'], ['--accent-foreground', '--sw-fg'], ['--error', '--sw-error'],
    ['--placeholder', '--sw-fg-faint'], ['--code-foreground', '--sw-fg'], ['--ring', '--sw-ring'],
    ['--font-family', '--sw-font'], ['--editor-font-family', '--sw-mono'],
  ];
  const PLAIN_KEY = 'swarm_board.narrator_plain';
  function lsGet(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  }
  function lsSet(k, v) {
    try {
      if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v);
    } catch {
      // Storage can be unavailable in the host's iframe; the toggle still works for this load.
    }
  }
  // The Overview drawn here is the default; the narrator's own page (view.html
  // in the sandboxed frame) is opt-in and remembered.
  const prefs = { plain: params.get('narrator') !== 'frame' && lsGet(PLAIN_KEY) !== '0' };

  // ----- view.json validation (the file is untrusted, whoever wrote it) -----
  const str = (v, max) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '').slice(0, max).trim();
  const list = (v, max) => (Array.isArray(v) ? v.slice(0, max).filter((x) => x && typeof x === 'object') : []);
  const posInt = (v) => (Number.isInteger(v) && v > 0 ? v : 0);

  // `url` actions open only https links on the hosts main.mjs lists in
  // snap.urlHosts (or their subdomains).
  function hostAllowed(host, snap) {
    const h = host.toLowerCase();
    return Array.isArray(snap.urlHosts) && snap.urlHosts.some((d) => h === d || h.endsWith(`.${d}`));
  }

  // A navigation action checked against the current snapshot, or null. Used
  // for actions listed in view.json and for NAVIGATE messages alike.
  function checkAction(a, snap) {
    if (!a || typeof a !== 'object' || !snap) return null;
    const label = str(a.label, 60);
    switch (a.type) {
      case 'open_conv': {
        const m = typeof a.target === 'string' ? snap.members.find((x) => x.name === a.target) : null;
        return m?.conversation_id ? { type: 'open_conv', target: m.name, label: label || `Open ${m.name}` } : null;
      }
      case 'board_post': {
        const seq = typeof a.target === 'string' && /^\d{1,9}$/.test(a.target) ? Number(a.target) : a.target;
        return posInt(seq) && seq <= snap.head ? { type: 'board_post', target: seq, label: label || `#${seq}` } : null;
      }
      case 'url': {
        if (typeof a.target !== 'string' || a.target.length > 2048) return null;
        let u;
        try {
          u = new URL(a.target);
        } catch {
          return null;
        }
        if (u.protocol !== 'https:' || u.username || u.password || !hostAllowed(u.hostname, snap)) return null;
        return { type: 'url', target: u.href, label: label || u.hostname };
      }
      case 'file': {
        // Only exact paths main.mjs canonicalized (under <appData>/brain/).
        const files = snap.allowedFiles || {};
        if (typeof a.target !== 'string' || !Object.hasOwn(files, a.target)) return null;
        return { type: 'file', target: a.target, label: label || a.target.split('/').pop() };
      }
      default:
        return null;
    }
  }

  function cleanRefs(refs, snap) {
    const out = [];
    for (const r of list(refs, 12)) {
      if (posInt(r.seq)) out.push({ seq: r.seq, unverified: r.seq > snap.head });
      else if (typeof r.member === 'string' && r.member) {
        const name = str(r.member, 60);
        out.push({ member: name, unverified: !snap.members.some((m) => m.name === name) });
      }
    }
    return out;
  }

  // The validated copy of view.json that both the plain view and the frame
  // get: closed enums, clamped strings and lists, actions that pass
  // checkAction, refs marked unverified (seq past the head, or not on the
  // roster) and items with no ref marked uncited. Returns {view, ids}.
  function sanitizeView(v, snap) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const ids = new Set();
    const itemId = (x) => {
      const id = typeof x === 'string' && ITEM_ID_RE.test(x) ? x : '';
      if (id) ids.add(id);
      return id;
    };
    const actions = (as) => list(as, 6).map((a) => checkAction(a, snap)).filter(Boolean);
    const base = (it) => {
      const refs = cleanRefs(it.refs, snap);
      return { id: itemId(it.id), refs, uncited: refs.length === 0, actions: actions(it.actions) };
    };
    const rank = (arr, x) => (arr.includes(x) ? arr.indexOf(x) : arr.length);
    const attention = list(v.attention, 30).map((a) => ({
      ...base(a),
      kind: ATT_KINDS.includes(a.kind) ? a.kind : 'fyi',
      severity: SEVERITIES.includes(a.severity) ? a.severity : 'low',
      title: str(a.title, 200),
      why: str(a.why, 400),
    })).filter((a) => a.title);
    // Ranked decision > failure > review > stuck > quota/error > fyi, then by severity.
    attention.sort((a, b) => rank(ATT_KINDS, a.kind) - rank(ATT_KINDS, b.kind) ||
        rank(SEVERITIES, a.severity) - rank(SEVERITIES, b.severity));
    const workstreams = list(v.workstreams, 40).map((w) => ({
      ...base(w),
      title: str(w.title, 160),
      owners: (Array.isArray(w.owners) ? w.owners.slice(0, 8) : []).map((o) => str(o, 60)).filter(Boolean),
      state: WS_STATES.includes(w.state) ? w.state : 'queued',
      note: str(w.note, 300),
    })).filter((w) => w.title);
    const textItems = (arr) => list(arr, 30).map((m) => ({ ...base(m), text: str(m.text, 300) })).filter((m) => m.text);
    const phase = v.phase && typeof v.phase === 'object' ? {
      label: str(v.phase.label, 40),
      index: posInt(v.phase.index),
      total: posInt(v.phase.total),
    } : null;
    const ack = v.feedback_ack && typeof v.feedback_ack === 'object' ? {
      through_seq: posInt(v.feedback_ack.through_seq),
      text: str(v.feedback_ack.text, 300),
    } : null;
    return {
      ids,
      view: {
        version: posInt(v.version) || 1,
        as_of_seq: posInt(v.as_of_seq),
        updated_at: str(v.updated_at, 40),
        headline: str(v.headline, 300),
        phase: phase?.label ? phase : null,
        attention,
        workstreams,
        milestones: textItems(v.milestones),
        risks: textItems(v.risks),
        feedback_ack: ack?.text ? ack : null,
      },
    };
  }

  // ----- overview state -----
  const ov = {
    model: null,       // sanitizeView() of the current view.json
    bootstrap: null,   // narrator_bootstrap.js source, once fetched
  };
  const narratorOf = () => state.snap?.narrator || null;
  const liveNarrator = () => !!narratorOf() && !['absent', 'killed'].includes(state.snap.narratorState);
  // The pane opens on the Overview where the built-in Overview is on
  // (enable-swarm-overview), else once a live narrator has published a view.json.
  const hasOverview = () => !!state.snap?.builtinOverview || (liveNarrator() && !!ov.model);
  // The Overview tab exists where the built-in Overview is on, else once the
  // narrator has written a view.json or view.html; otherwise the pane is the plain Board.
  const viewExists = () => !!state.snap?.view?.exists;
  const overviewOn = () => !!state.snap?.builtinOverview || viewExists();
  // The Graph and Raw tabs exist only where their flags are on
  // (enable-swarm-graph-tab, enable-swarm-raw-tab).
  const graphOn = () => !!state.snap?.graphTab;
  const rawOn = () => !!state.snap?.rawTab;
  const coordinatorConv = () => {
    const s = state.snap;
    return s?.members.find((m) => m.role === 'coordinator')?.conversation_id || s?.id || '';
  };

  function autoSelectTab() {
    const on = overviewOn();
    $('tabbtn-overview').classList.toggle('hidden', !on);
    $('tabbtn-graph').classList.toggle('hidden', !graphOn());
    $('tabbtn-raw').classList.toggle('hidden', !rawOn());
    $('raw-btn-view').classList.toggle('hidden', !viewExists());
    if (!viewExists() && state.rawKind === 'view') {
      state.rawKind = 'members';
      renderRaw();
    }
    if ((!on && state.tab === 'overview') || (!graphOn() && state.tab === 'graph') ||
        (!rawOn() && state.tab === 'raw')) {
      selectTab('feed');
      return;
    }
    if (state.tabChosen) return;
    const want = hasOverview() ? 'overview' : 'feed';
    if (state.tab !== want) selectTab(want);
  }

  function noticeHtml() {
    const s = state.snap;
    const n = s?.narrator;
    if (!s) return '';
    if (s.narratorState === 'absent') return 'No narrator in this swarm. Ask the coordinator to add one.';
    if (s.narratorState === 'killed') {
      return `The narrator (<b>${esc(n.name)}</b>) was stopped. Ask the coordinator to add a new one ` +
          `(<code>${esc(nextNarratorName())}</code>).`;
    }
    if (!ov.model) {
      if (s.view?.jsonError === 'too_large') return 'The narrator\'s view.json is over 64 KB, so it isn\'t shown.';
      if (s.view?.jsonError === 'invalid') return 'The narrator\'s view.json isn\'t valid JSON yet.';
      return 'The narrator hasn\'t published an overview yet.';
    }
    return '';
  }

  function nextNarratorName() {
    let max = 0;
    for (const m of members()) {
      const g = m.name.match(/^narrator(?:-(\d+))?$/);
      if (g) max = Math.max(max, g[1] ? Number(g[1]) : 1);
    }
    return `narrator-${max + 1}`;
  }

  const ago = (ms) => (Number.isFinite(ms) && ms > 0 ? `${fmtDur(Date.now() - ms)} ago` : '');
  const STATE_BADGE = {
    working: ['updating', 'The narrator is updating the overview'],
    waiting: ['watching', 'The narrator is waiting for new board posts'],
    killed: ['stopped', 'The narrator was killed; the overview no longer updates'],
  };

  // The trusted chrome around the view: narrator status, freshness, system
  // items, notices, footer. Cheap; re-run on the ticker for the clocks.
  function renderOverviewChrome() {
    const s = state.snap;
    if (!s || !overviewOn()) return;
    const n = s.narrator;
    const v = ov.model?.view;
    // Status line.
    let status = '';
    if (n) {
      const [label, tip] = s.narratorState === 'paused'
        ? [`paused: ${n.reason === 'quota' ? 'quota' : 'error'}`, `The narrator's last step failed: ${n.detail}`]
        : STATE_BADGE[s.narratorState] || ['', ''];
      const read = Math.max(v?.as_of_seq || 0, n.last_read_seq || 0);
      const lag = Math.max(0, s.head - read);
      const idle = Date.now() - (n.transcriptMtime || 0);
      const stale = !!v && s.narratorState !== 'working' &&
          (lag >= STALE_LAG || (lag > 0 && idle > STALE_IDLE_MS));
      const updated = ago(s.view?.jsonMtime);
      status = `<span class="ov-who" title="${esc(`${n.name} · ${n.conversation_id}`)}">◉ ${esc(n.name)}</span>` +
          (label ? `<span class="badge ${esc(s.narratorState)}" data-testid="swarm-overview-badge" title="${esc(tip)}">${esc(label)}</span>` : '') +
          (stale ? `<span class="badge stale" data-testid="swarm-overview-stale" title="${esc(`${plural(lag, 'post')} since the view was updated`)}">stale</span>` : '') +
          '<span class="spacer"></span>' +
          `<span class="ov-fresh" data-testid="swarm-overview-freshness" title="${esc(`Narrator read up to #${read} of ${s.head}`)}">` +
          `read #${read}${updated ? ` · updated ${esc(updated)}` : ''}</span>`;
    }
    if ($('ov-status').innerHTML !== status) $('ov-status').innerHTML = status;
    $('ov-status').classList.toggle('hidden', !status);

    // System items, from rosters and transcripts (not from the narrator).
    const sys = s.systemAttention || [];
    const canOpen = canOpenConversation();
    const sysHtml = sys.map((it) => {
      const since = it.kind === 'stuck' && it.since ? ` for ${fmtDur(Date.now() - it.since)}` : '';
      return `<div class="ov-sys ${esc(it.kind)}" role="listitem" data-testid="swarm-overview-system-item" title="${esc(it.detail || '')}">` +
          `<span class="ov-sys-icon" aria-hidden="true">⚠</span>` +
          `<span class="ov-sys-text"><b>system:</b> ${esc(it.text)}${esc(since)}</span>` +
          (canOpen && it.conversation_id ? `<button type="button" class="ghost-btn sm" data-open="${esc(it.conversation_id)}">Open</button>` : '') +
          `</div>`;
    }).join('');
    if ($('ov-system').innerHTML !== sysHtml) $('ov-system').innerHTML = sysHtml;
    $('ov-system').classList.toggle('hidden', !sysHtml);

    const notice = noticeHtml();
    const lastGood = ov.model && s.view?.jsonError ?
      'Showing the last good view.json; the current file is ' + (s.view.jsonError === 'too_large' ? 'over 64 KB.' : 'not valid JSON.') : '';
    const noticeText = notice || lastGood;
    if ($('ov-notice').innerHTML !== noticeText) $('ov-notice').innerHTML = noticeText;
    $('ov-notice').classList.toggle('hidden', !noticeText);

    // Footer: how to change the view, and the narrator's last acknowledgement.
    $('ov-footer').classList.toggle('hidden', !n && !ov.model);
    $('ov-open-coord').classList.toggle('hidden', !canOpen || !coordinatorConv());
    const ack = v?.feedback_ack;
    const ackHtml = ack ? `Last change: “${esc(ack.text)}”${ack.through_seq ? ` <button type="button" class="ref" data-ov-seq="${ack.through_seq}">#${ack.through_seq}</button>` : ''}` : '';
    if ($('ov-ack').innerHTML !== ackHtml) $('ov-ack').innerHTML = ackHtml;
    $('ov-ack').classList.toggle('hidden', !ackHtml);

    // Tab badge: only the coordinator stopping for the user needs them: its turn
    // ended on a reply with no worker still at work, or it failed or ran out of
    // quota. Workers' asks go to the coordinator.
    const coord = (s.members || []).find((m) => m.role === 'coordinator' && !m.killed);
    const msgs = s.messages || [];
    const lastMsg = msgs[msgs.length - 1];
    const swarmDone = !!coord && lastMsg?.agent === coord.name && /^\[done\]/i.test(String(lastMsg.text || '').trim());
    const coordSys = coord ? sys.filter((it) => it.member === coord.name).length : 0;
    const anyWorking = (s.members || []).some((m) => m.status === 'working' && !isRoleWorker(m));
    const want = swarmDone ? 0 : coordSys + (coord?.status === 'waiting' && coord.replied && !anyWorking ? 1 : 0);
    $('tab-badge-overview').textContent = want ? String(want) : '';
    $('tab-badge-overview').classList.toggle('hidden', !want);
  }

  // Why the plain view is shown instead of the frame ('' = frame is fine).
  function plainReason() {
    const view = state.snap?.view;
    if (!view?.html) return view?.htmlError === 'too_large' ? 'view.html is over 64 KB' : 'no view.html yet';
    if (frame.failed && frame.failed.htmlKey === view.htmlKey) return `the narrator's view failed (${frame.failed.reason})`;
    if (!ov.bootstrap) return 'loading the narrator view';
    return '';
  }

  function renderOverview() {
    const s = state.snap;
    if (!s) return;
    ov.model = overviewOn() && s.view?.json ? sanitizeView(s.view.json, s) : null;
    renderOverviewChrome();
    const label = $('ov-label');
    if (!ov.model) {
      frameTeardown();
      label.classList.add('hidden');
      $('ov-frame').classList.add('hidden');
      // No narrator notes yet: hive.js still draws the Overview from the
      // board and roster.
      $('ov-plain').classList.remove('hidden');
      $('tab-overview').classList.add('clean');
      window.SwarmHive.update(s, $('ov-plain'), { view: 'overview' });
      return;
    }
    const reason = plainReason();
    const plain = prefs.plain || !!reason;
    label.classList.remove('hidden');
    const mode = $('ov-mode');
    // The toggle offers the frame back unless it can't be shown at all.
    const canFrame = !!s.view?.html;
    mode.textContent = plain ? (frame.failed && canFrame ? 'Retry narrator\'s page' : 'Narrator\'s page') : 'Overview';
    mode.setAttribute('aria-pressed', String(plain));
    // With the built-in Overview it is the only one offered; the toggle shows
    // only to get back from the narrator's page (?narrator=frame or an earlier
    // choice). Otherwise it offers the narrator's page whenever there is one.
    mode.classList.toggle('hidden', s.builtinOverview ? plain : plain && !canFrame);
    label.querySelector('.ov-label-text').textContent = plain ?
      `overview · from the narrator's notes${reason && !prefs.plain ? ` · ${reason}` : ''}` : 'narrator\'s page · AI-generated';
    $('ov-frame').classList.toggle('hidden', plain);
    $('ov-plain').classList.toggle('hidden', !plain);
    $('tab-overview').classList.toggle('clean', plain);
    if (plain) {
      frameTeardown();
      window.SwarmHive.update(s, $('ov-plain'), { view: 'overview' });
    } else {
      frameSync();
    }
  }

  // ----- actions (from the plain view, or validated NAVIGATE from the frame) -----
  function performAction(raw) {
    const a = checkAction(raw, state.snap);
    if (!a) {
      toast('That link isn\'t allowed here.');
      return;
    }
    if (a.type === 'open_conv') {
      const m = memberOf(a.target);
      if (m.local === false || canOpenConversation()) openConversation(m.conversation_id);
      else toast(`Opening ${a.target}'s conversation needs the app.`);
    } else if (a.type === 'board_post') {
      goToPost(a.target);
    } else if (a.type === 'url') {
      window.open(a.target, '_blank', 'noopener,noreferrer');
    } else if (a.type === 'file') {
      const uri = state.snap.allowedFiles[a.target];
      if (window.sidecar?.ui?.toggleAuxPane) window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri, conversationId: state.snap.id });
      else toast('Opening files needs the app.');
    }
  }

  function clearFilters() {
    $('f-agent').value = '';
    $('f-mention').value = '';
    $('f-search').value = '';
    $('f-agent').classList.remove('set');
    $('f-mention').classList.remove('set');
    state.hiddenAgents.clear();
    state.channel = '';
    renderAgents();
    renderChannels();
    renderFeed();
  }

  function goToPost(seq) {
    const s = state.snap;
    if (!s || !posInt(seq)) return;
    if (!s.messages?.some((m) => m.seq === seq)) return;
    state.stick = false;
    selectTab('feed', false, true);
    let el = $('feed').querySelector(`[data-seq="${seq}"]`);
    if (!el && filtersActive()) {
      clearFilters();
      el = $('feed').querySelector(`[data-seq="${seq}"]`);
    }
    if (!el) return;
    state.stick = false;
    state.targetSeq = seq;
    clearTimeout(state.targetTimer);
    el.scrollIntoView({ block: 'center' });
    el.classList.remove('target');
    void el.offsetWidth;
    el.classList.add('target');
    state.targetTimer = setTimeout(() => {
      if (state.targetSeq === seq) state.targetSeq = null;
      const cur = $('feed').querySelector(`[data-seq="${seq}"]`);
      cur?.classList.remove('target');
    }, 1800);
    updateJump();
  }

  // Feedback starts in the coordinator's chat (the coordinator relays it to
  // the narrator). Only the item id is copied; nothing from the narrator.
  async function feedbackIntent(id) {
    if (typeof id !== 'string' || !ITEM_ID_RE.test(id) || !ov.model?.ids.has(id)) return;
    const text = `user feedback on card ${id}: `;
    const copied = await copyText(text);
    const conv = coordinatorConv();
    // A coordinator on another machine can't be opened here: say where it
    // runs in this toast rather than replacing openConversation's.
    const remote = members().find((m) => m.conversation_id === conv && m.local === false);
    if (remote) {
      toast(`${copied ? `Copied “${text.trim()}”. Paste it` : `Tell it “${text.trim()} …”`} to the coordinator on ${remote.owner?.label || 'its machine'}.`);
      return;
    }
    if (canOpenConversation() && conv) openConversation(conv);
    toast(copied ? `Copied “${text.trim()}”. Paste it to the coordinator and say what you want changed.` :
      `Tell the coordinator: “${text.trim()} …”`);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through: the clipboard API may be blocked in the host's iframe.
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  let toastTimer = 0;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
  }

  // ----- NarratorFrameHost: the sandboxed frame running view.html -----
  const frame = {
    el: null,        // the iframe
    htmlKey: '',     // the view.html it was built from
    loads: 0,        // load events; a second one means it navigated itself
    ready: false,    // READY received
    sent: '',        // JSON of the data the frame has (embedded or posted)
    awaiting: '',    // 'READY' | 'RENDERED' | ''
    timer: 0,        // watchdog for `awaiting`
    failed: null,    // {htmlKey, reason}: plain view until view.html changes
    spent: false,    // a gated action already used the current user activation
  };

  function themeTokens() {
    const cs = getComputedStyle(document.documentElement);
    const out = {};
    for (const [name, local] of THEME_TOKENS) {
      const v = (cs.getPropertyValue(name).trim() || cs.getPropertyValue(local).trim());
      // Tokens go into a <style> in the srcdoc: keep them to plain values.
      if (v && v.length <= 200 && !/[;{}<>\\]|url\(|expression/i.test(v)) out[name] = v;
    }
    return out;
  }
  const scheme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

  function framePayload() {
    const s = state.snap;
    return {
      view: ov.model.view,
      meta: {
        head: s.head,
        narrator: s.narrator?.name || '',
        members: s.members.filter((m) => !isRoleWorker(m)).map((m) => ({ name: m.name, role: roleOf(m), status: m.status })),
      },
    };
  }

  function buildSrcdoc(html, payload) {
    const tokens = themeTokens();
    const css = `:root{${Object.entries(tokens).map(([k, v]) => `${k}:${v}`).join(';')};color-scheme:${scheme()}}` +
        'html,body{margin:0;background:var(--background);color:var(--foreground);font-family:var(--font-family,system-ui,sans-serif)}';
    // JSON in a <script> block: no "</script", no line separators.
    const data = JSON.stringify(payload).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    const boot = ov.bootstrap.replace(/<\/(script)/gi, '<\\/$1');
    // The CSP meta comes first so it governs everything after it. view.html
    // follows our head content directly, so a full document's own <head>
    // children still land in the head.
    return `<!DOCTYPE html><html><head><meta charset="utf-8">` +
        `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">` +
        `<meta name="viewport" content="width=device-width, initial-scale=1">` +
        `<style>${css}</style>` +
        `<script type="application/json" id="narrator-data">${data}</script>` +
        `<script>${boot}</script>\n` + html;
  }

  // Builds the frame when view.html changed; otherwise sends changed data.
  function frameSync() {
    const view = state.snap.view;
    if (frame.el && frame.htmlKey === view.htmlKey) {
      postData();
      return;
    }
    frameTeardown();
    const payload = framePayload();
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-scripts');
    f.setAttribute('referrerpolicy', 'no-referrer');
    f.setAttribute('title', 'Narrator view (AI-generated)');
    f.setAttribute('data-testid', 'swarm-overview-iframe');
    f.className = 'ov-iframe';
    f.addEventListener('load', () => {
      if (frame.el !== f) return;
      frame.loads++;
      // The bootstrap posts READY on DOMContentLoaded, which usually beats
      // the load event; only wait for READY if it hasn't come yet.
      if (frame.loads === 1) {
        if (!frame.ready) arm('READY');
      } else {
        frameFail('it navigated away');
      }
    });
    f.srcdoc = buildSrcdoc(view.html, payload);
    frame.el = f;
    frame.htmlKey = view.htmlKey;
    frame.loads = 0;
    frame.ready = false;
    frame.sent = JSON.stringify(payload);
    $('ov-frame').replaceChildren(f);
  }

  function frameTeardown() {
    clearTimeout(frame.timer);
    frame.awaiting = '';
    if (frame.el) frame.el.remove();
    frame.el = null;
    frame.htmlKey = '';
    frame.ready = false;
    frame.sent = '';
  }

  function frameFail(reason) {
    if (!frame.el) return;
    frame.failed = { htmlKey: frame.htmlKey, reason };
    console.warn(`[swarm_board] narrator view failed: ${reason}`);
    frameTeardown();
    renderOverview();
  }

  function postToFrame(msg) {
    try {
      // The frame's origin is opaque ("null"), so '*' is the only target.
      frame.el?.contentWindow?.postMessage(msg, '*');
    } catch {
      // A torn-down frame; nothing to send to.
    }
  }

  function postData() {
    if (!frame.el || !frame.ready || !ov.model) return;
    const payload = framePayload();
    const json = JSON.stringify(payload);
    if (json === frame.sent) return;
    frame.sent = json;
    postToFrame({ type: 'DATA_UPDATE', ...payload });
    arm('RENDERED');
  }

  function postTheme() {
    if (frame.el && frame.ready) postToFrame({ type: 'THEME', tokens: themeTokens(), scheme: scheme() });
  }

  // Watchdogs run only while the frame is on screen: a hidden frame may be
  // throttled, and a slow frame nobody is looking at is no failure.
  const frameVisible = () => !!frame.el && state.view === 'board' && state.tab === 'overview' && !document.hidden;
  function arm(what) {
    frame.awaiting = what;
    syncWatchdog();
  }
  function syncWatchdog() {
    clearTimeout(frame.timer);
    if (!frame.awaiting || !frameVisible()) return;
    const what = frame.awaiting;
    frame.timer = setTimeout(() => frameFail(`no ${what} within ${WATCHDOG_MS / 1000}s`), WATCHDOG_MS);
  }
  function disarm(what) {
    if (frame.awaiting !== what) return;
    frame.awaiting = '';
    clearTimeout(frame.timer);
  }
  document.addEventListener('visibilitychange', () => {
    syncWatchdog();
    if (document.hidden) {
      clearTimeout(pollTimer);
      pollTimer = 0;
    } else {
      poll();
    }
  });

  // NAVIGATE and FEEDBACK_INTENT need a live user activation that came from
  // the frame, and get one action per activation: after one is taken, the
  // next must wait until that activation has expired. Activation is
  // page-wide (a click in the frame activates this page too, but so does a
  // click anywhere else here), and the frame can steal focus, so where the
  // input happened is decided by this page's own input events: input inside
  // the frame never reaches this document. If this page saw no input for
  // longer than an activation lasts (~5 s in Chrome) yet is activated, the
  // gesture was in the frame. The frame must also hold focus. Activation
  // turns on before this page's own input listeners run, so a frame posting
  // in a tight loop can see it first: the decision is therefore deferred by
  // GATE_SETTLE_MS and refused if this page saw input in the meantime. A frame
  // that posts gated messages faster than GATE_SPAM_MS apart is refused too
  // (one real click sends one message). The cost: a click in the frame within
  // ~5 s of a click in the chrome is refused once.
  const ACTIVATION_MS = 5500;
  const GATE_SETTLE_MS = 100;
  const GATE_SPAM_MS = 250;
  let parentInputAt = -Infinity;
  let lastGatedMsgAt = -Infinity;
  for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown']) {
    document.addEventListener(type, () => { parentInputAt = performance.now(); }, { capture: true, passive: true });
  }
  // Calls onAllow() if the gated message just received may act, otherwise
  // onDeny(). Either callback runs asynchronously.
  function gate(onAllow, onDeny) {
    const receivedAt = performance.now();
    const spam = receivedAt - lastGatedMsgAt < GATE_SPAM_MS;
    lastGatedMsgAt = receivedAt;
    const ua = navigator.userActivation;
    const el = frame.el;
    if (spam || !ua?.isActive || frame.spent || !el || document.activeElement !== el ||
        receivedAt - parentInputAt <= ACTIVATION_MS) {
      setTimeout(onDeny, 0);
      return;
    }
    // Reserve this activation now so no other message can use it.
    frame.spent = true;
    const release = () => {
      if (navigator.userActivation.isActive) setTimeout(release, 200);
      else frame.spent = false;
    };
    setTimeout(() => {
      setTimeout(release, 200);
      const ok = parentInputAt < receivedAt && frame.el === el &&
          document.activeElement === el && navigator.userActivation.isActive;
      (ok ? onAllow : onDeny)();
    }, GATE_SETTLE_MS);
  }

  window.addEventListener('message', (e) => {
    if (!frame.el || e.source !== frame.el.contentWindow) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || !FRAME_INBOUND.has(d.type)) return;
    let size = Infinity;
    try {
      size = JSON.stringify(d).length;
    } catch {
      return;
    }
    if (size > FRAME_MSG_MAX) return;
    switch (d.type) {
      case 'READY':
        if (frame.ready) return;
        frame.ready = true;
        disarm('READY');
        // RENDERED follows from the bootstrap's first render.
        arm('RENDERED');
        postTheme();
        postData();
        return;
      case 'RENDERED': {
        disarm('RENDERED');
        const h = Number(d.height);
        if (Number.isFinite(h) && h > 0) frame.el.style.height = `${Math.min(20000, Math.max(120, Math.ceil(h)))}px`;
        return;
      }
      case 'ERROR':
        frameFail(`error: ${str(d.message, 500).split('\n')[0].slice(0, 160) || 'unknown'}`);
        return;
      case 'NAVIGATE': {
        const action = d.action;
        gate(() => performAction(action), () => toast('Click a link in the view to open it.'));
        return;
      }
      case 'FEEDBACK_INTENT': {
        const target = d.target_id;
        gate(() => feedbackIntent(target), () => {});
        return;
      }
    }
  });

  async function loadBootstrap() {
    try {
      const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      const res = await f('/narrator_bootstrap.js', { method: 'GET' });
      if (!res.ok) throw new Error(`narrator_bootstrap.js: ${res.status}`);
      ov.bootstrap = await res.text();
      if (state.snap) renderOverview();
    } catch (e) {
      console.warn(e);
      setTimeout(loadBootstrap, IDLE_POLL_MS);
    }
  }
  loadBootstrap();

  // Chrome and plain-view clicks are direct user gestures in this page.
  $('tab-overview').addEventListener('click', (e) => {
    const open = e.target.closest('[data-open]');
    if (open) return openConversation(open.dataset.open);
    const seq = e.target.closest('[data-ov-seq]');
    if (seq) {
      if (seq.dataset.ovSeq) goToPost(Number(seq.dataset.ovSeq));
      return;
    }
  });
  $('ov-mode').addEventListener('click', () => {
    const toFrame = prefs.plain || !!frame.failed;
    prefs.plain = !toFrame;
    frame.failed = null;
    lsSet(PLAIN_KEY, prefs.plain ? null : '0');
    renderOverview();
  });
  $('ov-open-coord').addEventListener('click', () => openConversation(coordinatorConv()));

  // ---------- events ----------
  const TABS = ['overview', 'feed', 'members', 'graph', 'raw'];
  // byUser: an explicit choice, which stops the Overview/Board auto-pick.
  function selectTab(tab, focus = false, byUser = false) {
    if (byUser) state.tabChosen = true;
    document.querySelectorAll('.tab').forEach((x) => {
      const on = x.dataset.tab === tab;
      x.classList.toggle('active', on);
      x.setAttribute('aria-selected', String(on));
      x.tabIndex = on ? 0 : -1;
      if (on && focus) x.focus();
    });
    document.querySelectorAll('.tab-body').forEach((x) => x.classList.toggle('active', x.id === `tab-${tab}`));
    state.tab = tab;
    if (state.snap && tab === 'graph') renderGraph();
    if (state.snap && tab === 'overview') renderOverview();
    if (state.snap && tab === 'members') renderMembers();
    if (state.snap && tab === 'raw') renderRaw();
    if (state.snap && tab === 'feed') { measureClamps(); setEarlierBanner(null); }
    syncWatchdog();
    updateJump();
  }
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => selectTab(t.dataset.tab, false, true)));
  document.querySelector('.tabs').addEventListener('keydown', (e) => {
    const tabs = TABS.filter((t) => !$(`tabbtn-${t}`).classList.contains('hidden'));
    const i = tabs.indexOf(state.tab);
    let next = null;
    if (e.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
    else if (e.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
    else if (e.key === 'Home') next = tabs[0];
    else if (e.key === 'End') next = tabs[tabs.length - 1];
    if (!next) return;
    e.preventDefault();
    e.stopPropagation();
    selectTab(next, true, true);
  });
  ['f-agent', 'f-mention', 'f-search'].forEach((id) => $(id).addEventListener('input', () => {
    if (id !== 'f-search') $(id).classList.toggle('set', !!$(id).value);
    if (state.snap) renderFeed();
  }));
  $('f-toggle').addEventListener('click', () => setFiltersOpen($('filters').classList.contains('hidden')));
  $('f-channel').addEventListener('input', () => state.snap && setChannel($('f-channel').value));
  $('channel-tabs').addEventListener('click', (e) => {
    const t = e.target.closest('[data-channel]');
    if (t && state.snap) setChannel(t.dataset.channel);
  });
  $('channel-tabs').addEventListener('keydown', (e) => {
    if (!state.snap || !['ArrowRight', 'ArrowLeft'].includes(e.key)) return;
    const tabs = [...$('channel-tabs').querySelectorAll('[data-channel]')];
    const i = tabs.findIndex((t) => t.dataset.channel === state.channel);
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    e.preventDefault();
    setChannel(next.dataset.channel);
    $('channel-tabs').querySelector(`[data-channel="${CSS.escape(next.dataset.channel)}"]`)?.focus();
  });
  $('agents').addEventListener('click', (e) => {
    const c = e.target.closest('[data-agent]');
    if (!c) return;
    const name = c.dataset.agent;
    if (state.hiddenAgents.has(name)) state.hiddenAgents.delete(name); else state.hiddenAgents.add(name);
    renderAgents();
    renderFeed();
    // Keep keyboard focus on the toggled chip after the re-render.
    $('agents').querySelector(`[data-agent="${CSS.escape(name)}"]`)?.focus();
  });
  $('feed').addEventListener('click', (e) => {
    if (e.target.closest('[data-clear-filters]')) {
      clearFilters();
      return;
    }
    const chip = e.target.closest('.msg-channel[data-channel]');
    if (chip) {
      setChannel(chip.dataset.channel);
      return;
    }
    const seqRef = e.target.closest('[data-seq-ref], [data-ov-seq]');
    if (seqRef) {
      const targetSeq = Number(seqRef.dataset.seqRef || seqRef.dataset.ovSeq);
      if (targetSeq) goToPost(targetSeq);
      return;
    }
    let more = e.target.closest('.msg-more');
    // A click anywhere on a clamped Board row expands it (not on links,
    // buttons, or while selecting text).
    if (!more) {
      const row = e.target.closest('.feed .msg');
      if (!row || e.target.closest('a, button, input, [data-seq-ref]')) return;
      if (String(window.getSelection?.() || '').length) return;
      const btn = row.querySelector('.msg-more');
      if (!btn || btn.classList.contains('hidden')) return;
      more = btn;
    }
    const body = more.previousElementSibling;
    const seq = Number(more.closest('.msg').dataset.seq);
    const open = body.classList.toggle('open');
    more.textContent = open ? 'Show less' : 'Show more';
    more.setAttribute('aria-expanded', String(open));
    if (open) state.expanded.add(seq); else state.expanded.delete(seq);
    // Expanding a post grows the feed below it; don't let re-pinning to the
    // bottom scroll the post the user is reading out of view.
    if (open) state.stick = false;
  });
  $('jump-latest').addEventListener('click', () => scrollToLatest('smooth'));
  $('graph-export-gif')?.addEventListener('click', () => exportGraphGif());
  $('gif-modal-close')?.addEventListener('click', () => closeGifModal());
  $('gif-modal-backdrop')?.addEventListener('click', () => closeGifModal());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('gif-modal')?.classList.contains('hidden')) closeGifModal();
  });
  document.querySelectorAll('[data-gview]').forEach((b) => {
    b.addEventListener('click', () => {
      const v = b.dataset.gview;
      if (v === state.gview) return;
      state.gview = v;
      document.querySelectorAll('[data-gview]').forEach((x) => {
        const on = x.dataset.gview === v;
        x.classList.toggle('on', on);
        x.setAttribute('aria-pressed', String(on));
      });
      // The hive map needs a fresh measure: it sizes hexagons to its pane.
      document.querySelectorAll('#hive, #graph').forEach((e) => { e.classList.remove('hidden'); });
      renderGraph();
    });
  });
  $('earlier-banner')?.addEventListener('click', () => loadEarlier());
  $('earlier-banner')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); loadEarlier(); }
  });
  $('f-autoscroll').addEventListener('input', () => {
    if ($('f-autoscroll').checked && feedShown()) scrollToLatest();
  });
  window.addEventListener('scroll', () => {
    // Other tabs share the window's scroll position; only the feed's scrolling
    // says whether the user is following the newest post.
    if (feedShown()) {
      state.stick = nearBottom();
      // Reaching the top of a tail-capped board pages in older history.
      if (window.scrollY <= 0) loadEarlier();
    }
    $('tab-feed').querySelector('.toolbar').classList.toggle('stuck', window.scrollY > 0);
    updateJump();
  }, { passive: true });
  // Keep --header-h (the sticky toolbar's offset) in sync with the header,
  // whose meta line can wrap, and re-pin the feed when its height changes.
  new ResizeObserver(() => {
    $('board').style.setProperty('--header-h', `${document.querySelector('.header').offsetHeight}px`);
  }).observe(document.querySelector('.header'));
  new ResizeObserver(keepPinned).observe($('feed'));
  $('graph').addEventListener('click', (e) => {
    const g = e.target.closest('.node');
    if (g?.dataset.conv) openConversation(g.dataset.conv);
  });
  $('replay-caption').addEventListener('click', (e) => {
    const seqRef = e.target.closest('[data-seq-ref], [data-ov-seq]');
    if (seqRef) {
      const targetSeq = Number(seqRef.dataset.seqRef || seqRef.dataset.ovSeq);
      if (targetSeq) goToPost(targetSeq);
    }
  });
  document.querySelectorAll('.raw-btn').forEach((b) => b.addEventListener('click', () => {
    state.rawKind = b.dataset.raw;
    if (state.snap) renderRaw();
  }));
  $('raw-copy').addEventListener('click', async () => {
    const label = $('raw-copy-label');
    try {
      await navigator.clipboard.writeText($('raw').textContent);
      label.textContent = 'Copied';
    } catch {
      label.textContent = 'Copy failed';
    }
    setTimeout(() => { label.textContent = 'Copy'; }, 1200);
  });
  $('g-all').addEventListener('input', () => state.snap && renderGraph());
  $('g-hide-inactive')?.addEventListener('input', () => state.snap && renderGraph());
  $('replay-play').addEventListener('click', () => state.snap && replayToggle());
  $('replay-start').addEventListener('click', () => state.snap && replaySeek(0));
  $('replay-back').addEventListener('click', () => state.snap && replaySeek((replay.idx ?? graphMsgs().length) - 1));
  $('replay-fwd').addEventListener('click', () => state.snap && replaySeek((replay.idx ?? graphMsgs().length) + 1));
  $('replay-live').addEventListener('click', () => state.snap && replayLive());
  $('replay-slider').addEventListener('input', (e) => state.snap && replaySeek(parseInt(e.target.value, 10)));
  $('mdr-close')?.addEventListener('click', closeMemberDrawer);
  $('member-drawer')?.addEventListener('click', (e) => {
    if (e.target === $('member-drawer')) closeMemberDrawer();
  });
  $('mdr-filter-btn')?.addEventListener('click', () => {
    const name = drawer.member;
    if (!name) return;
    closeMemberDrawer();
    $('f-agent').value = name;
    $('f-agent').classList.add('set');
    setFiltersOpen(true);
    selectTab('feed', false, true);
    renderFeed();
  });
  document.querySelectorAll('.mdr-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      drawer.tab = btn.dataset.mdrtab || 'responses';
      renderMemberDrawerBody();
    });
  });
  document.addEventListener('keydown', (e) => {
    if (drawer.member) {
      if (e.key === 'Escape') closeMemberDrawer();
      return;
    }
    if (state.tab !== 'graph' || !state.snap || e.target.matches('input, select, textarea, button, [role="tab"]')) return;
    if (e.key === ' ') { e.preventDefault(); replayToggle(); }
    else if (e.key === 'ArrowLeft') replaySeek((replay.idx ?? graphMsgs().length) - 1);
    else if (e.key === 'ArrowRight') replaySeek((replay.idx ?? graphMsgs().length) + 1);
  });
  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      if (!state.snap) return;
      if (state.tab === 'graph') renderGraph();
      if (state.tab === 'feed') {
        measureClamps();
        keepPinned();
      }
    });
  });

  // URL params: ?tab=overview|feed|members|graph|raw; ?replay=N;
  // ?narrator=plain; ?conversationId=X stands in for the pane's conversation
  // when the page is opened standalone.
  if (urlTabChosen) selectTab(initialTab, false, true);
  if (params.get('replay'))
    replay.idx = parseInt(params.get('replay'), 10) || 0;
  $('replay-play').innerHTML = ICON.play;
  $('replay-play').dataset.icon = 'play';
  poll();
  // Member state and the date shown on clock times change with the clock, so
  // refresh them on a ticker.
  setInterval(() => {
    if (document.hidden || !state.snap || state.view !== 'board') return;
    renderMeta();
    if (state.tab === 'members') renderMembers();
    if (state.tab === 'overview') renderOverviewChrome();
  }, 5000);
})();
