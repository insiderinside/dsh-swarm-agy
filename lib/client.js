window.__ModuleLoader__.load({
  id: 'dsh-swarm-agy',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState, useCallback } = React;

    const SWARM_ID = 'dsh-swarm-agy';
    const SWARM_KIND = 'swarm-agy';

    function SwarmIcon(props) {
      const size = props?.size ?? 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          className: props?.className,
          'aria-hidden': true,
        },
        h('circle', { cx: 12, cy: 5, r: 2.5 }),
        h('circle', { cx: 6, cy: 17, r: 2.5 }),
        h('circle', { cx: 18, cy: 17, r: 2.5 }),
        h('line', { x1: 10.7, y1: 7.2, x2: 7.3, y2: 14.8 }),
        h('line', { x1: 13.3, y1: 7.2, x2: 16.7, y2: 14.8 }),
        h('line', { x1: 8.5, y1: 17, x2: 15.5, y2: 17 })
      );
    }

    function detectHostTheme(fgColor) {
      try {
        const root = document.documentElement;
        const body = document.body;
        const dt = root.getAttribute('data-theme') || body?.getAttribute('data-theme') || '';
        if (dt === 'dark' || dt === 'light') return dt;
        if (root.classList.contains('dark') || body?.classList.contains('dark')) return 'dark';
        const cs = getComputedStyle(root).colorScheme || getComputedStyle(body).colorScheme || '';
        if (cs.includes('dark') && !cs.includes('light')) return 'dark';
        const m = String(fgColor || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
        if (m) {
          const lum = 0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3];
          return lum > 140 ? 'dark' : 'light';
        }
      } catch {}
      return 'light';
    }

    function readHostThemePayload() {
      try {
        const rootStyle = getComputedStyle(document.documentElement);
        const bodyStyle = getComputedStyle(document.body);
        const pick = (...names) => {
          for (const n of names) {
            const v = bodyStyle.getPropertyValue(n).trim() || rootStyle.getPropertyValue(n).trim();
            if (v) return v;
          }
          return '';
        };
        const bg = pick('--dsw-alias-bg-base', '--dsh-bg') || bodyStyle.backgroundColor;
        const fg = pick('--dsw-alias-label-primary', '--dsh-fg') || bodyStyle.color;
        const theme = detectHostTheme(fg);
        const card = pick('--dsw-alias-bg-layer-1', '--dsw-alias-card-fill', '--dsh-surface', '--dsh-card');
        const secondary = pick('--dsw-alias-bg-layer-2', '--dsw-alias-button-elevated-fill');
        const muted = pick('--dsw-alias-bg-layer-3', '--dsw-alias-bg-module-platform');
        const fg2 = pick('--dsw-alias-label-secondary');
        const mutedFg = pick('--dsw-alias-label-tertiary', '--dsh-fg-muted', '--dsh-muted');
        const placeholder = pick('--dsw-alias-label-caption');
        const border = pick('--dsw-alias-border-l1', '--dsh-border');
        const cardBorder = pick('--dsw-alias-border-l2', '--dsw-alias-border-l1');
        const primary = pick('--dsw-alias-brand-primary', '--dsh-accent', '--dsh-primary');
        const primaryFg = pick('--dsw-alias-label-primary-inverted');
        const error = pick('--dsw-alias-state-error-primary');
        const fontFamily = bodyStyle.fontFamily;

        const tokens = {};
        if (bg) tokens['--background'] = bg;
        if (card) tokens['--card'] = card;
        if (secondary) tokens['--secondary'] = secondary;
        if (muted) tokens['--muted'] = muted;
        if (fg) tokens['--foreground'] = fg;
        if (fg2) tokens['--secondary-foreground'] = fg2;
        if (mutedFg) tokens['--muted-foreground'] = mutedFg;
        if (placeholder) tokens['--placeholder'] = placeholder;
        if (border) tokens['--border'] = border;
        if (cardBorder) tokens['--card-border'] = cardBorder;
        if (primary) tokens['--primary'] = primary;
        if (primaryFg) tokens['--primary-foreground'] = primaryFg;
        if (error) tokens['--error'] = error;
        if (fontFamily) tokens['--font-family'] = fontFamily;
        return { tokens, theme };
      } catch {
        return { tokens: {}, theme: 'light' };
      }
    }

    function SwarmBody({ useTabInfo, openSession, hasSession, openFile }) {
      const { tab } = useTabInfo();
      const [swarms, setSwarms] = useState([]);
      const [selected, setSelected] = useState('auto');
      const [reloadKey, setReloadKey] = useState(0);
      const iframeRef = useRef(null);

      useEffect(() => {
        let active = true;
        const onMessage = async (event) => {
          if (event.origin !== window.location.origin || event.source !== iframeRef.current?.contentWindow) return;
          if (event.data?.type === 'dsh-swarm-open-conv') {
            const id = event.data.conversationId;
            if (typeof id !== 'string' || !id || !hasSession(id) || !openSession) {
              event.source.postMessage({ type: 'dsh-swarm-open-unavailable', conversationId: id }, event.origin);
              return;
            }
            openSession(id);
          } else if (event.data?.type === 'dsh-swarm-aux-pane') {
            const uri = event.data.opts?.uri;
            const swarmId = event.data.opts?.conversationId;
            let allowed = false;
            if (event.data.opts?.tabType === 'fileView' && typeof uri === 'string' && uri.startsWith('file:///') &&
                typeof swarmId === 'string' && swarmId && (selected === 'auto' || selected === swarmId)) {
              try {
                const res = await fetch(`/swarm-agy/api/swarm?conversationId=${encodeURIComponent(swarmId)}`);
                if (res.ok) {
                  const snap = await res.json();
                  allowed = snap.id === swarmId && Object.values(snap.allowedFiles || {}).includes(uri);
                }
              } catch {}
            }
            if (!active || event.source !== iframeRef.current?.contentWindow) return;
            if (!allowed || !openFile?.(uri)) {
              event.source.postMessage({ type: 'dsh-swarm-file-unavailable' }, event.origin);
            }
          }
        };
        window.addEventListener('message', onMessage);
        return () => { active = false; window.removeEventListener('message', onMessage); };
      }, [openSession, hasSession, openFile, selected]);

      const loadSwarms = useCallback(async () => {
        try {
          const res = await fetch('/swarm-agy/api/swarms', { method: 'GET' });
          if (!res.ok) return;
          const data = await res.json();
          if (Array.isArray(data?.swarms)) {
            setSwarms(data.swarms);
          }
        } catch {
          // ignore transient fetch errors
        }
      }, []);

      useEffect(() => {
        if (!tab?.visible) return;
        let timer = null;
        const start = () => {
          if (timer) clearInterval(timer);
          if (document.hidden) return;
          loadSwarms();
          timer = setInterval(() => {
            if (!document.hidden) loadSwarms();
          }, 5000);
        };
        const onVis = () => {
          if (document.hidden) {
            if (timer) {
              clearInterval(timer);
              timer = null;
            }
          } else {
            start();
          }
        };
        start();
        document.addEventListener('visibilitychange', onVis);
        return () => {
          if (timer) clearInterval(timer);
          document.removeEventListener('visibilitychange', onVis);
        };
      }, [tab?.visible, loadSwarms]);

      const syncThemeToFrame = useCallback(() => {
        try {
          const payload = readHostThemePayload();
          iframeRef.current?.contentWindow?.postMessage(
            { type: 'dsh-swarm-theme', tokens: payload.tokens, theme: payload.theme },
            '*'
          );
        } catch {
          // ignore
        }
      }, []);

      useEffect(() => {
        let debounceTimer = null;
        const scheduleSync = () => {
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(syncThemeToFrame, 50);
        };
        const obs = new MutationObserver(scheduleSync);
        obs.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme'],
        });
        if (document.body) {
          obs.observe(document.body, {
            attributes: true,
            attributeFilter: ['class', 'style', 'data-theme'],
          });
        }
        if (document.head) {
          obs.observe(document.head, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });
        }
        return () => {
          if (debounceTimer) clearTimeout(debounceTimer);
          obs.disconnect();
        };
      }, [syncThemeToFrame]);

      const iframeSrc = `/swarm-agy/?conversationId=${encodeURIComponent(selected)}&_r=${reloadKey}`;

      const options = [
        h(
          'option',
          { key: 'auto', value: 'auto' },
          swarms.length ? `Auto (${swarms[0].title})` : 'Auto (watching ~/.gemini/*/brain)'
        ),
        ...swarms.map((s) =>
          h(
            'option',
            { key: s.id, value: s.id },
            `${s.title} (${s.activeCount}/${s.memberCount})`
          )
        ),
      ];

      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            width: '100%',
            height: '100%',
            minHeight: '420px',
            overflow: 'hidden',
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '6px 10px',
              borderBottom: '1px solid var(--dsh-border, rgba(128,128,128,0.2))',
              fontSize: '12px',
              flexShrink: 0,
            },
          },
          h(
            'select',
            {
              value: selected,
              onChange: (e) => setSelected(e.target.value),
              title: 'Pilih swarm Antigravity',
              style: {
                flex: 1,
                minWidth: 0,
                height: '26px',
                padding: '0 8px',
                borderRadius: '6px',
                border: '1px solid var(--dsh-border, rgba(128,128,128,0.25))',
                background: 'transparent',
                color: 'inherit',
                fontSize: '12px',
              },
            },
            options
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => {
                loadSwarms();
                setReloadKey((k) => k + 1);
              },
              title: 'Muat ulang swarm board',
              style: {
                height: '26px',
                padding: '0 8px',
                borderRadius: '6px',
                border: '1px solid var(--dsh-border, rgba(128,128,128,0.25))',
                background: 'transparent',
                color: 'inherit',
                fontSize: '11px',
                cursor: 'pointer',
                flexShrink: 0,
              },
            },
            '↻'
          ),
          h(
            'a',
            {
              href: `/swarm-agy/?conversationId=${encodeURIComponent(selected)}`,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: 'Buka di tab baru',
              style: {
                height: '26px',
                display: 'inline-flex',
                alignItems: 'center',
                padding: '0 6px',
                borderRadius: '6px',
                border: '1px solid var(--dsh-border, rgba(128,128,128,0.25))',
                color: 'inherit',
                textDecoration: 'none',
                fontSize: '11px',
                flexShrink: 0,
              },
            },
            '↗'
          )
        ),
        h('iframe', {
          ref: iframeRef,
          src: iframeSrc,
          onLoad: syncThemeToFrame,
          allowTransparency: true,
          title: 'Antigravity Swarm Board',
          style: {
            flex: '1 1 auto',
            width: '100%',
            height: '100%',
            minHeight: '360px',
            border: 0,
            display: 'block',
            background: 'transparent',
            colorScheme: 'normal',
          },
        })
      );
    }

    function SwarmTitle({ useTabInfo }) {
      const { tab } = useTabInfo();
      return h(
        React.Fragment,
        null,
        h(SwarmIcon, { size: 16 }),
        tab?.title || 'Swarm Agy'
      );
    }

    function SwarmSettings() {
      const [tabs, setTabs] = useState(null);
      const [error, setError] = useState('');
      const [saving, setSaving] = useState(false);
      useEffect(() => {
        let active = true;
        fetch('/swarm-agy/api/settings').then(r => r.json()).then(data => {
          if (active) setTabs(data.tabs);
        }).catch(() => { if (active) setError('Gagal memuat pengaturan.'); });
        return () => { active = false; };
      }, []);
      async function change(key, value) {
        setSaving(true);
        setError('');
        try {
          const res = await fetch('/swarm-agy/api/settings', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key, value }),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          setTabs(prev => ({ ...prev, [key]: value }));
        } catch (e) { setError(`Gagal menyimpan: ${e.message}`); }
        finally { setSaving(false); }
      }
      return h('section', { style: { padding: 20, color: 'var(--dsw-alias-label-primary, inherit)' } },
        h('h2', null, 'Swarm Agy'),
        h('p', null, 'Tampilkan tab pada papan swarm. Perubahan tersimpan di profil DSH.'),
        tabs ? [['overview', 'Overview'], ['graph', 'Graph & Replay'], ['raw', 'Raw Inspector']].map(([key, label]) =>
          h('label', { key, style: { display: 'flex', gap: 12, alignItems: 'center', padding: '10px 0' } },
            h('input', { type: 'checkbox', checked: !!tabs[key], disabled: saving, onChange: e => change(key, e.target.checked) }), label))
          : h('p', null, 'Memuat pengaturan…'),
        error && h('p', { role: 'alert' }, error));
    }

    // ------------------------------------------------------------------
    // Floating launcher: DS Bot surface hides the DSH right sidebar entirely
    // (dock visibility:hidden, x=1440), so the dock tab cannot be reached
    // there. This overlay works on every surface (DS Bot, classic agent,
    // desktop and mobile) and reuses the same board page.
    // ------------------------------------------------------------------
    const LAUNCHER_STYLE_ID = 'dsh-swarm-agy-launcher-style';
    const FAB_ID = 'dsh-swarm-agy-fab';
    const OVERLAY_ID = 'dsh-swarm-agy-overlay';
    const OVERLAY_KEY = 'dsh-swarm-agy:overlay-open';
    const LAST_SWARM_KEY = 'dsh-swarm-agy:overlay-swarm';
    // Auto-open sekali per sesi untuk swarm yang masih aktif.
    const AUTO_WINDOW_MS = 30 * 60 * 1000; // hanya swarm yang diperbarui <= 30 menit
    const AUTO_POLL_MS = 20000;            // cek tiap 20 detik
    const AUTO_MAX_TICKS = 30;             // berhenti setelah ~10 menit
    const AUTO_OPENED_PREFIX = 'dsh-swarm-agy:autoopened:';
    const AUTO_CLOSED_PREFIX = 'dsh-swarm-agy:autoclosed:';
    const LAUNCHER_CSS = `
      #${FAB_ID} {
        position: fixed; right: 16px; bottom: 92px; z-index: 99990;
        width: 40px; height: 40px; border-radius: 50%;
        display: flex; align-items: center; justify-content: center;
        cursor: pointer; padding: 0;
        border: 1px solid var(--dsw-alias-border-l1, rgba(150,150,160,.35));
        background: var(--dsw-alias-bg-layer-1, #202126);
        color: var(--dsw-alias-label-primary, #fff);
        box-shadow: 0 6px 18px rgba(0,0,0,.35);
        transition: transform .12s ease, background .12s ease;
      }
      #${FAB_ID}:active { transform: scale(.94); }
      #${FAB_ID}:hover { background: var(--dsw-alias-bg-layer-2, #2a2b31); }
      #${FAB_ID}[data-active="true"] { display: none; }
      #${OVERLAY_ID} {
        /* Must sit above dsh-mobile-responsive's top bar (z-index 100005) or the
           panel header and its close button end up under it on iPhone. */
        position: fixed; inset: 0; z-index: 100010; display: flex;
        justify-content: flex-end; pointer-events: none;
      }
      #${OVERLAY_ID}[hidden] { display: none; }
      #${OVERLAY_ID} > .dsa-panel {
        pointer-events: auto; display: flex; flex-direction: column;
        width: min(560px, 100vw); height: 100dvh; max-height: 100%;
        background: var(--dsw-alias-bg-base, #16181d);
        border-left: 1px solid var(--dsw-alias-border-l1, rgba(150,150,160,.35));
        box-shadow: -12px 0 32px rgba(0,0,0,.45);
      }
      #${OVERLAY_ID} > .dsa-panel > header {
        display: flex; align-items: center; gap: 8px;
        padding: 10px 12px; flex: 0 0 auto;
        border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(150,150,160,.25));
        color: var(--dsw-alias-label-primary, #fff);
        font: 600 13px/1.2 system-ui, -apple-system, sans-serif;
      }
      #${OVERLAY_ID} > .dsa-panel > header > span { flex: 1 1 auto; min-width: 0; }
      #${OVERLAY_ID} > .dsa-panel > header > button,
      #${OVERLAY_ID} > .dsa-panel > header > a {
        height: 26px; display: inline-flex; align-items: center; justify-content: center;
        padding: 0 8px; border-radius: 6px; font-size: 11px; line-height: 1;
        border: 1px solid var(--dsw-alias-border-l1, rgba(150,150,160,.3));
        background: transparent; color: inherit; cursor: pointer; text-decoration: none;
      }
      #${OVERLAY_ID} > .dsa-panel > iframe {
        flex: 1 1 auto; width: 100%; height: 100%; min-height: 0;
        border: 0; display: block; background: transparent;
      }
      @media (max-width: 820px) {
        /* dsh-mobile-responsive styles every role=dialog as a 96vw rounded card
           with margin:auto !important, which shrank this panel and hid its header. */
        #${OVERLAY_ID} > .dsa-panel {
          flex: 0 0 auto;
          width: 100% !important; max-width: none !important;
          height: 100% !important; max-height: none !important;
          margin: 0 !important; border-radius: 0 !important;
          border-left: 0; box-sizing: border-box;
          padding-top: env(safe-area-inset-top, 0px);
          padding-bottom: env(safe-area-inset-bottom, 0px);
        }
      }
    `;

    function swarmLogoSvg() {
      return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="2.5"></circle><circle cx="6" cy="17" r="2.5"></circle><circle cx="18" cy="17" r="2.5"></circle><line x1="10.7" y1="7.2" x2="7.3" y2="14.8"></line><line x1="13.3" y1="7.2" x2="16.7" y2="14.8"></line><line x1="8.5" y1="17" x2="15.5" y2="17"></line></svg>';
    }

    function mountFloatingLauncher() {
      if (typeof document === 'undefined') return () => {};
      // A plugin reload keeps the old <style> node, so always refresh its text;
      // reusing it verbatim left stale CSS (old z-index) live after reloads.
      let style = document.getElementById(LAUNCHER_STYLE_ID);
      if (!style) {
        style = document.createElement('style');
        style.id = LAUNCHER_STYLE_ID;
        document.head.appendChild(style);
      }
      if (style.textContent !== LAUNCHER_CSS) style.textContent = LAUNCHER_CSS;

      const fab = document.createElement('button');
      fab.id = FAB_ID;
      fab.type = 'button';
      fab.title = 'Swarm Agy — papan swarm';
      fab.setAttribute('aria-label', 'Buka papan Swarm Agy');
      fab.innerHTML = swarmLogoSvg();

      const overlay = document.createElement('div');
      overlay.id = OVERLAY_ID;
      overlay.hidden = true;
      overlay.innerHTML = `
        <div class="dsa-panel" role="dialog" aria-modal="true" aria-label="Swarm Agy">
          <header>
            <span>Swarm Agy</span>
            <a href="/swarm-agy/?conversationId=auto" target="_blank" rel="noopener noreferrer" title="Buka di tab baru">↗</a>
            <button type="button" data-dsa-close title="Tutup" aria-label="Tutup Swarm Agy">✕</button>
          </header>
          <iframe title="Antigravity Swarm Board" src="about:blank"></iframe>
        </div>`;
      const frame = overlay.querySelector('iframe');

      const openWith = (swarmId) => {
        const target = swarmId || 'auto';
        const next = `/swarm-agy/?conversationId=${encodeURIComponent(target)}&_r=${Date.now()}`;
        if (frame && frame.getAttribute('src') !== next) frame.setAttribute('src', next);
        overlay.hidden = false;
        fab.dataset.active = 'true';
        try {
          localStorage.setItem(OVERLAY_KEY, '1');
          if (swarmId) localStorage.setItem(LAST_SWARM_KEY, swarmId);
        } catch (_) {}
        return target;
      };
      const open = () => openWith('auto');
      let autoOpenedId = '';
      const close = () => {
        overlay.hidden = true;
        fab.dataset.active = 'false';
        try { localStorage.setItem(OVERLAY_KEY, '0'); } catch (_) {}
        // Jangan buka otomatis lagi untuk swarm yang sama di sesi ini.
        if (autoOpenedId) {
          try { sessionStorage.setItem(`${AUTO_CLOSED_PREFIX}${autoOpenedId}`, '1'); } catch (_) {}
        }
      };

      fab.addEventListener('click', open);
      overlay.querySelector('[data-dsa-close]')?.addEventListener('click', close);
      overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
      const onKey = (event) => { if (event.key === 'Escape' && !overlay.hidden) close(); };
      document.addEventListener('keydown', onKey, true);

      document.body.appendChild(fab);
      document.body.appendChild(overlay);
      let restored = false;
      let lastSwarm = '';
      try {
        restored = localStorage.getItem(OVERLAY_KEY) === '1';
        lastSwarm = localStorage.getItem(LAST_SWARM_KEY) || '';
      } catch (_) {}
      if (restored) openWith(lastSwarm || 'auto');

      // Auto-open sekali per sesi browser: hanya untuk swarm yang masih aktif
      // (ada member belum killed) dan baru diperbarui dalam AUTO_WINDOW_MS.
      let autoTimer = 0;
      let autoTicks = 0;
      const maybeAutoOpen = async () => {
        autoTicks += 1;
        if (autoTicks > AUTO_MAX_TICKS) { stopAuto(); return; }
        if (!overlay.hidden) { stopAuto(); return; }
        // Di layar sempit panel menutup penuh chat: biarkan user membuka sendiri.
        if (typeof window !== 'undefined' && window.innerWidth <= 820) return;
        let list;
        try {
          const res = await fetch('/swarm-agy/api/swarms', { credentials: 'same-origin' });
          if (!res.ok) return;
          const data = await res.json();
          list = Array.isArray(data?.swarms) ? data.swarms : [];
        } catch (_) { return; }
        const now = Date.now();
        const active = list
          .filter(s => s && s.id && (s.memberCount ?? 0) > 0 && (s.activeCount ?? 0) > 0)
          .filter(s => now - Number(s.updatedAt || 0) <= AUTO_WINDOW_MS)
          .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
        const target = active[0];
        if (!target) return;
        try {
          if (sessionStorage.getItem(`${AUTO_OPENED_PREFIX}${target.id}`)) { stopAuto(); return; }
          if (sessionStorage.getItem(`${AUTO_CLOSED_PREFIX}${target.id}`)) { stopAuto(); return; }
        } catch (_) {}
        autoOpenedId = target.id;
        openWith(target.id);
        try { sessionStorage.setItem(`${AUTO_OPENED_PREFIX}${target.id}`, '1'); } catch (_) {}
        stopAuto();
      };
      const stopAuto = () => {
        if (autoTimer) { clearInterval(autoTimer); autoTimer = 0; }
      };
      autoTimer = setInterval(() => { void maybeAutoOpen(); }, AUTO_POLL_MS);
      void maybeAutoOpen();

      return () => {
        stopAuto();
        document.removeEventListener('keydown', onKey, true);
        fab.remove();
        overlay.remove();
        style?.remove();
      };
    }

    const inject = ['slots', 'sidebarRightTabs'];

    function apply(ctx) {
      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {};
        let dispose = null;
        let stopped = false;
        let retry = 0;
        const start = () => {
          if (stopped || dispose) return;
          // Body bisa belum ada saat efek ini jalan; jangan menyerah, coba lagi.
          if (!document.body) {
            retry = setTimeout(start, 300);
            return;
          }
          dispose = mountFloatingLauncher();
        };
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', start, { once: true });
        } else {
          start();
        }
        return () => {
          stopped = true;
          if (retry) clearTimeout(retry);
          document.removeEventListener('DOMContentLoaded', start);
          dispose?.();
        };
      }, 'dsh-swarm-agy: floating launcher');

      const definition = {
        id: SWARM_ID,
        kind: SWARM_KIND,
        title: () => 'Swarm Agy',
        guide: [
          {
            id: 'swarm-agy',
            order: 65,
            title: () => 'Swarm Agy',
            description: () => 'Pantau papan swarm Antigravity (Overview, Board, Members, Graph, Raw)',
            icon: SwarmIcon,
          },
        ],
      };

      ctx.effect(
        () => ctx.sidebarRightTabs.register(definition),
        'dsh-swarm-agy: page type'
      );
      ctx.effect(
        () => ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: SWARM_ID, order: 66, label: () => 'Swarm Agy' }, SwarmSettings)),
        'dsh-swarm-agy: settings section'
      );
      const workspace = ctx.get('uiWorkspace');
      const sessions = ctx.get('sessions');
      const sidebar = ctx.get('sidebarRight');
      const BoardTab = (props) => h(SwarmBody, {
        ...props,
        openSession: workspace?.openSession?.bind(workspace),
        hasSession: (id) => !!sessions?.list.getSnapshot().byId[id],
        openFile: (uri) => {
          if (!sidebar?.openResourceIn || !props.sessionId) return false;
          try {
            const file = new URL(uri);
            if (file.protocol !== 'file:' || file.host || !file.pathname.startsWith('/')) return false;
            const path = decodeURIComponent(file.pathname);
            const encoded = path.split('/').map((part) => encodeURIComponent(part)).join('/');
            sidebar.openResourceIn(props.sessionId,
              `dsh-resource://file/session/${encodeURIComponent(props.sessionId)}/${encoded}`,
              { destination: 'sidebar' });
            return true;
          } catch { return false; }
        },
      });
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab', key: SWARM_ID }, BoardTab)
          ),
        'dsh-swarm-agy: pane body'
      );
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: SWARM_ID }, SwarmTitle)
          ),
        'dsh-swarm-agy: chip title'
      );
    }

    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
