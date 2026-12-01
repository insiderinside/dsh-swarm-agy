(() => {
  const params = new URLSearchParams(location.search);

  function detectThemeFromDoc(doc, fgColor) {
    try {
      const root = doc.documentElement;
      const body = doc.body;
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

  function extractTokensFromDoc(doc) {
    const rootStyle = getComputedStyle(doc.documentElement);
    const bodyStyle = getComputedStyle(doc.body);
    const pick = (...names) => {
      for (const n of names) {
        const v = bodyStyle.getPropertyValue(n).trim() || rootStyle.getPropertyValue(n).trim();
        if (v) return v;
      }
      return '';
    };

    const bg = pick('--dsw-alias-bg-base', '--dsh-bg') || bodyStyle.backgroundColor;
    const fg = pick('--dsw-alias-label-primary', '--dsh-fg') || bodyStyle.color;
    const theme = detectThemeFromDoc(doc, fg);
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
  }

  function applyTokens(tokens, theme) {
    const root = document.documentElement;
    if (theme === 'dark' || theme === 'light') {
      root.dataset.theme = theme;
      root.style.colorScheme = theme;
    }
    if (!tokens || typeof tokens !== 'object') return;
    for (const [k, v] of Object.entries(tokens)) {
      if (typeof v === 'string' && v) root.style.setProperty(k, v);
    }
  }

  try {
    if (window.parent && window.parent !== window) {
      const { tokens, theme } = extractTokensFromDoc(window.parent.document);
      applyTokens(tokens, theme);
    }
  } catch {
    // ignore cross-origin restrictions
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent) return;
    if (ev.data && ev.data.type === 'dsh-swarm-theme') {
      applyTokens(ev.data.tokens, ev.data.theme);
    }
  });

  window.sidecar = {
    conversationId: params.get('conversationId') || 'auto',
    fetch(path, init) {
      let target = String(path || '');
      if (target.startsWith('/api/')) {
        target = '.' + target;
      } else if (target === '/narrator_bootstrap.js') {
        target = './narrator_bootstrap.js';
      }
      return window.fetch(target, init);
    },
    ui: {
      toggleConversation(convId) {
        try {
          window.parent?.postMessage({ type: 'dsh-swarm-open-conv', conversationId: convId }, '*');
        } catch {}
      },
      toggleAuxPane(opts) {
        try {
          window.parent?.postMessage({ type: 'dsh-swarm-aux-pane', opts }, '*');
        } catch {}
      },
    },
  };
})();
