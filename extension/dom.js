// In-page engine for Claude in Firefox. Injected into agent tabs only (never into
// the user's other tabs), in the extension's content-script sandbox.
//
// Firefox extensions have no DevTools-protocol input, so everything the agent
// does to a page happens here, with DOM events:
//   - text goes in through document.execCommand('insertText'), which the page
//     sees as real (trusted) input events, with undo, in inputs and rich editors
//   - clicks, hovers, drags and keys are dispatched as pointer/mouse/keyboard
//     events, and the browser default each would cause (focus, caret moves,
//     form submit, Tab focus, scrolling) is carried out here
//   - CSS :hover is emulated by copying :hover rules onto an attribute
//   - dialogs (alert/confirm/prompt/print) are answered so a tab never blocks
// It walks open and closed shadow roots (openOrClosedShadowRoot, a Firefox
// content-script API) and same-origin iframes. Cross-origin iframes get their
// own copy of this file and are addressed by frame from the background script.
(() => {
  if (window.__claudeDom) return;
  const HUD = '__claude_pilot_hud_host__';
  const HOVER_ATTR = 'data-claude-hover';
  const HOVER_STYLE = '__claude_hover_css__';
  const page = window.wrappedJSObject || window;

  // ---------------------------------------------------------------------------
  // Walking the DOM
  // ---------------------------------------------------------------------------
  function shadowOf(el) {
    if (el.shadowRoot) return el.shadowRoot;
    // Closed shadow roots are only reachable through the extension API, and in
    // practice they only appear on custom elements (tag names with "-").
    if (!el.localName || !el.localName.includes('-')) return null;
    try {
      return el.openOrClosedShadowRoot || null;
    } catch {
      return null;
    }
  }

  function roots(doc = document, out = []) {
    out.push(doc);
    for (const el of doc.querySelectorAll('*')) {
      if (el.id === HUD) continue;
      const sr = shadowOf(el);
      if (sr) roots(sr, out);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let d = null;
        try {
          d = el.contentDocument;
        } catch {}
        if (d?.documentElement) roots(d, out);
      }
    }
    return out;
  }

  function all(sel) {
    const out = [];
    for (const r of roots()) for (const el of r.querySelectorAll(sel)) out.push(el);
    return out;
  }

  function one(sel) {
    const fast = document.querySelector(sel);
    if (fast) return fast;
    for (const r of roots()) {
      if (r === document) continue;
      const el = r.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  const byUid = uid => one(`[data-claude-uid="${CSS.escape(uid)}"]`);
  const target = () => one('[data-claude-target="1"]');

  // Box in top-level viewport CSS pixels (adds same-origin iframe offsets).
  function box(el) {
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window) {
      let f = null;
      try {
        f = win.frameElement;
      } catch {}
      if (!f) break;
      const fr = f.getBoundingClientRect();
      x += fr.left + f.clientLeft;
      y += fr.top + f.clientTop;
      win = win.parent;
    }
    return {x, y, width: r.width, height: r.height, cx: x + r.width / 2, cy: y + r.height / 2};
  }

  // The element at a top-level viewport point, through shadow roots and
  // same-origin iframes. Returns the point in that element's own document too.
  // A cross-origin iframe is returned as {frame, x, y} (coordinates inside it).
  function hit(x, y) {
    let doc = document;
    let el = document.elementFromPoint(x, y);
    for (let i = 0; el && i < 16; i++) {
      const sr = shadowOf(el);
      if (sr?.elementFromPoint) {
        const inner = sr.elementFromPoint(x, y);
        if (inner && inner !== el) {
          el = inner;
          continue;
        }
      }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        const r = el.getBoundingClientRect();
        const fx = x - r.left - el.clientLeft;
        const fy = y - r.top - el.clientTop;
        let d = null;
        try {
          d = el.contentDocument;
        } catch {}
        if (d) {
          const inner = d.elementFromPoint(fx, fy);
          if (inner) {
            doc = d;
            x = fx;
            y = fy;
            el = inner;
            continue;
          }
        } else {
          let frameId = null;
          try {
            frameId = browser.runtime.getFrameId(el);
          } catch {}
          return {el, frame: frameId, x: fx, y: fy, doc};
        }
      }
      break;
    }
    return {el, x, y, doc};
  }
  const atPoint = (x, y) => hit(x, y).el;

  // Focused element, inside shadow roots and same-origin iframes.
  function deepActive() {
    let a = document.activeElement;
    for (let i = 0; a && i < 16; i++) {
      const sr = shadowOf(a);
      if (sr?.activeElement) {
        a = sr.activeElement;
        continue;
      }
      if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
        let d = null;
        try {
          d = a.contentDocument;
        } catch {}
        if (d?.activeElement && d.activeElement !== d.body) {
          a = d.activeElement;
          continue;
        }
      }
      break;
    }
    return a || document.body;
  }

  const clean = s => String(s || '').trim().replace(/\s+/g, ' ');

  // Roughly the accessible name: aria-label, aria-labelledby, <label>, text,
  // placeholder/title/alt, then icon alt text, then name/id.
  function label(el) {
    let s = clean(el.getAttribute('aria-label'));
    if (!s) {
      const ids = el.getAttribute('aria-labelledby');
      const rootNode = el.getRootNode();
      if (ids && rootNode.getElementById) {
        s = clean(ids.split(/\s+/).map(id => rootNode.getElementById(id)?.innerText || '').join(' '));
      }
    }
    if (!s && el.labels?.length) s = clean(el.labels[0].innerText);
    const tag = el.tagName;
    if (!s && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') s = clean(el.innerText);
    if (!s) s = clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'));
    if (!s && tag === 'INPUT' && /^(submit|button|reset)$/i.test(el.type)) s = clean(el.value);
    if (!s) {
      const icon = el.querySelector?.('img[alt], [aria-label], svg title');
      if (icon) s = clean(icon.getAttribute('alt') || icon.getAttribute('aria-label') || icon.textContent);
    }
    if (!s) s = clean(el.getAttribute('name') || el.id);
    return s;
  }

  // Element, then its scrollable ancestors (crossing shadow roots and frames),
  // ending with the page.
  function* scrollChain(el) {
    const seen = new Set();
    for (let n = el; n; ) {
      if (n.nodeType === 1 && !seen.has(n)) {
        seen.add(n);
        const st = (n.ownerDocument.defaultView || window).getComputedStyle(n);
        const canY = /(auto|scroll|overlay)/.test(st.overflowY) && n.scrollHeight > n.clientHeight + 1;
        const canX = /(auto|scroll|overlay)/.test(st.overflowX) && n.scrollWidth > n.clientWidth + 1;
        if (canY || canX) yield n;
      }
      if (n.parentElement) n = n.parentElement;
      else if (n.getRootNode?.().host) n = n.getRootNode().host;
      else {
        let f = null;
        try {
          f = n.ownerDocument?.defaultView?.frameElement;
        } catch {}
        n = f || null;
      }
    }
    yield document.scrollingElement || document.documentElement;
  }

  // Parent element, stepping out of shadow roots.
  const parentOf = n => n.parentElement || n.getRootNode?.().host || null;

  const INTERACTIVE =
    'a, button, input:not([type="hidden"]), textarea, select, summary, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="option"], [role="slider"], [contenteditable=""], [contenteditable="true"], [tabindex="0"]';
  const FOCUSABLE =
    'a[href], button:not([disabled]), input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [tabindex], [contenteditable=""], [contenteditable="true"], iframe';

  // Same-origin iframes that are still loading (cross-origin ones are skipped).
  function framesPending() {
    let n = 0;
    for (const f of document.querySelectorAll('iframe')) {
      const src = f.getAttribute('src') || '';
      if (!src || src.startsWith('javascript:')) continue;
      try {
        const d = f.contentDocument;
        if (d && (d.readyState === 'loading' || (d.URL === 'about:blank' && !src.startsWith('about:')))) n++;
      } catch {}
    }
    return n;
  }

  // ---------------------------------------------------------------------------
  // Snapshot and locate
  // ---------------------------------------------------------------------------
  const NATIVE = 'a, button, input, textarea, select, summary, [role], [contenteditable]';

  function nextUid(el) {
    let uid = el.getAttribute('data-claude-uid');
    if (!uid) {
      const n = window.__claudeNextUid || 1;
      uid = `e${n}`;
      window.__claudeNextUid = n + 1;
      el.setAttribute('data-claude-uid', uid);
    }
    return uid;
  }

  function snapshot(limit, viewportOnly, query) {
    const words = String(query || '')
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(w => w.length > 1);
    const vh = innerHeight;
    const vw = innerWidth;
    const labels = new Map();
    const items = [];
    let more = false;
    for (const el of all(INTERACTIVE)) {
      const b = box(el);
      if (b.width < 2 || b.height < 2) continue;
      const st = (el.ownerDocument.defaultView || window).getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none') continue;
      if (viewportOnly && !words.length && (b.y + b.height < 0 || b.y > vh || b.x + b.width < 0 || b.x > vw)) continue;
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || '';
      const type = el.getAttribute('type') || '';
      const lab = label(el).slice(0, 60);
      if (!lab && !el.matches(NATIVE)) continue; // unlabeled tabindex divs are noise
      // Skip a nested control that just repeats its parent (e.g. <a><button>Buy</button></a>).
      let dup = false;
      for (let p = el.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) {
        if (labels.has(p) && labels.get(p) === lab) {
          dup = true;
          break;
        }
      }
      if (dup) continue;
      let href = tag === 'a' ? el.getAttribute('href') || '' : '';
      if (href && !href.startsWith('javascript:')) {
        try {
          const u = new URL(href, el.ownerDocument.baseURI);
          href = u.origin === location.origin ? u.pathname + u.search : u.href;
        } catch {}
      }
      let val = '';
      if (tag === 'select') val = el.selectedOptions?.[0]?.text?.trim() || '';
      else if ((tag === 'input' && !/^(checkbox|radio|submit|button|reset|image|file)$/i.test(type)) || tag === 'textarea')
        val = String(el.value || '');
      const states = [];
      if (/^(checkbox|radio)$/i.test(type)) states.push(el.checked ? 'checked' : 'unchecked');
      else if (el.hasAttribute('aria-checked')) states.push(el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') states.push('disabled');
      if (el.hasAttribute('aria-expanded')) states.push(el.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed');
      if (el.getAttribute('aria-selected') === 'true') states.push('selected');
      let score = 0;
      if (words.length) {
        const hay = `${tag} ${type} ${role} ${lab} ${href} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('name') || ''}`.toLowerCase();
        score = words.filter(w => hay.includes(w)).length;
        if (!score) continue;
      }
      // Keep the same uid for an element across snapshots so diffs stay small
      // and earlier uids remain valid.
      const uid = nextUid(el);
      labels.set(el, lab);
      items.push({uid, tag, type, role, label: lab, href: href.slice(0, 80), value: val.slice(0, 40), state: states.join(','), score});
      if (!words.length && items.length >= limit) {
        more = true;
        break;
      }
    }
    let out = items;
    if (words.length) out = items.sort((a, b) => b.score - a.score).slice(0, limit);
    return {
      title: document.title,
      url: location.href,
      elements: out.map(({score, ...e}) => e),
      ...(words.length ? {matches: items.length} : {}),
      ...(more ? {more: true} : {}),
    };
  }

  function kindOf(el) {
    if (!el) return 'other';
    const tag = el.tagName.toLowerCase();
    const type = (el.type || '').toLowerCase();
    const role = el.getAttribute?.('role') || '';
    if (tag === 'select') return 'select';
    if ((tag === 'input' && /^(checkbox|radio)$/.test(type)) || /^(checkbox|radio|switch|menuitemcheckbox)$/.test(role)) return 'check';
    if (tag === 'input' && /^(date|time|datetime-local|month|week|color)$/.test(type)) return 'picker';
    if (tag === 'input' && type === 'range') return 'range';
    if (tag === 'textarea' || (tag === 'input' && !/^(button|submit|reset|image|file|range|color)$/.test(type))) return 'text';
    if (el.isContentEditable) return 'editable';
    return 'other';
  }

  // Finds the target (uid, selector, text, or a point), marks it with
  // markAttr, scrolls it into view, moves the visible cursor there.
  async function locate({uid, selector, text, x, y, label: lbl, clickAnim, markAttr, forInput, instant}) {
    window.__claudeInstant = instant;
    let el = null;
    let point = null;
    if (uid) el = byUid(uid);
    if (!el && selector) {
      try {
        el = one(selector);
      } catch {}
    }
    if (!el && text) {
      const needle = text.trim().toLowerCase();
      const list = all(`${INTERACTIVE}, label, [aria-label], [title]`).filter(n => {
        const b = box(n);
        return b.width > 1 && b.height > 1;
      });
      const name = n => label(n).toLowerCase();
      el = list.find(n => name(n) === needle) || list.find(n => name(n).includes(needle)) || null;
    }
    if (el && forInput && el.tagName === 'LABEL' && el.control) el = el.control;
    if (!el && typeof x === 'number' && typeof y === 'number') {
      point = {x, y};
      const h = hit(x, y);
      if (h.frame != null) {
        // A cross-origin iframe: the background script repeats the action inside it.
        if (window.__claudePilotOverlay) await window.__claudePilotOverlay.moveTo(x, y, lbl || 'Clicking', 200);
        return {found: true, frame: h.frame, fx: h.x, fy: h.y, rect: {x, y, width: 0, height: 0, cx: x, cy: y}, label: `${x},${y}`};
      }
      el = h.el;
    }
    if (!el && !point) {
      // Offer the closest controls so the model can retry without a new snapshot.
      const words = String(text || selector || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1);
      const scored = [];
      for (const n of all(INTERACTIVE)) {
        const b = box(n);
        if (b.width < 2 || b.height < 2) continue;
        const name = label(n).slice(0, 50);
        if (!name) continue;
        const lower = name.toLowerCase();
        const score = words.filter(w => lower.includes(w)).length;
        if (words.length && !score) continue;
        scored.push({score, line: `[${nextUid(n)}] ${n.getAttribute('role') || n.tagName.toLowerCase()} "${name}"`});
      }
      scored.sort((a, b) => b.score - a.score);
      return {found: false, near: scored.slice(0, 5).map(s => s.line), stale: Boolean(uid)};
    }

    if (el && markAttr) {
      all(`[${markAttr}]`).forEach(n => n.removeAttribute(markAttr));
      el.setAttribute(markAttr, '1');
    }
    let scrolled = false;
    if (el && !point) {
      const pre = box(el);
      if (pre.y < 0 || pre.y + pre.height > innerHeight || pre.x < 0 || pre.x + pre.width > innerWidth) {
        el.scrollIntoView({behavior: 'instant', block: 'center', inline: 'center'});
        scrolled = true;
      }
    }
    const b = point ? {x: point.x, y: point.y, width: 0, height: 0, cx: point.x, cy: point.y} : box(el);
    const tag = el ? el.tagName.toLowerCase() : '';
    const type = el?.type || '';
    const kind = kindOf(el);
    const elLabel = (el ? label(el) : '').slice(0, 40) || tag || `${x},${y}`;
    if (window.__claudePilotOverlay) {
      const rect = point ? null : b;
      if (clickAnim) await window.__claudePilotOverlay.clickAt(b.cx, b.cy, lbl || elLabel, rect);
      else await window.__claudePilotOverlay.moveTo(b.cx, b.cy, lbl || elLabel, 200, rect);
    }
    const a = el?.closest?.('a[href]');
    return {
      found: true,
      rect: b,
      tag,
      type,
      kind,
      scrolled,
      label: elLabel,
      options: tag === 'select' ? Array.from(el.options).slice(0, 40).map(o => o.text.trim()) : undefined,
      checked: kind === 'check' ? ('checked' in el ? el.checked : el.getAttribute('aria-checked') === 'true') : undefined,
      // Likely to load a new page: a real link or a form submit button.
      nav: (() => {
        if (a) {
          const h = a.getAttribute('href') || '';
          return !h.startsWith('#') && !/^javascript:/i.test(h) && a.target !== '_blank' && !a.hasAttribute('download');
        }
        const btn = el?.closest?.('button, input[type="submit"], input[type="image"]');
        return Boolean(btn?.form && (btn.type || 'submit') === 'submit');
      })(),
    };
  }

  // ---------------------------------------------------------------------------
  // Synthetic input
  // ---------------------------------------------------------------------------
  const MOD_KEYS = {alt: 'altKey', option: 'altKey', ctrl: 'ctrlKey', control: 'ctrlKey', meta: 'metaKey', cmd: 'metaKey', command: 'metaKey', win: 'metaKey', windows: 'metaKey', shift: 'shiftKey'};
  function modsOf(spec) {
    const m = {altKey: false, ctrlKey: false, metaKey: false, shiftKey: false};
    for (const k of String(spec || '').toLowerCase().split('+')) if (MOD_KEYS[k.trim()]) m[MOD_KEYS[k.trim()]] = true;
    return m;
  }

  const BUTTON = {left: 0, middle: 1, right: 2};
  const BUTTONS = {left: 1, middle: 4, right: 2};
  let pressed = 0; // buttons bitmask held down (drags)

  function fire(el, type, init = {}) {
    const win = el.ownerDocument?.defaultView || window;
    let Ctor = win.MouseEvent;
    if (type.startsWith('pointer')) Ctor = win.PointerEvent || win.MouseEvent;
    else if (type.startsWith('drag') || type === 'drop') Ctor = win.DragEvent;
    else if (type === 'wheel') Ctor = win.WheelEvent;
    const leaves = /^(mouse|pointer)(enter|leave)$/.test(type);
    const ev = new Ctor(type, {
      bubbles: !leaves,
      cancelable: !leaves,
      composed: true,
      view: win,
      detail: 0,
      button: 0,
      buttons: pressed,
      ...(Ctor === win.PointerEvent ? {pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1, pressure: pressed ? 0.5 : 0} : {}),
      ...init,
    });
    return el.dispatchEvent(ev);
  }

  // The chain of elements a pointer is "inside" (target up to the root).
  function chain(el) {
    const out = [];
    for (let n = el; n; n = parentOf(n)) out.push(n);
    return out;
  }

  let hoverEl = null;
  // Move the pointer onto el at (x, y) in el's document: leave/out events for
  // the old target, over/enter for the new one, then a move.
  function pointerTo(el, x, y, mods = {}) {
    const base = {clientX: x, clientY: y, screenX: x, screenY: y, ...mods};
    if (hoverEl !== el) {
      const oldChain = hoverEl && hoverEl.isConnected ? chain(hoverEl) : [];
      const newChain = chain(el);
      if (hoverEl && hoverEl.isConnected) {
        fire(hoverEl, 'pointerout', {...base, relatedTarget: el});
        fire(hoverEl, 'mouseout', {...base, relatedTarget: el});
        for (const n of oldChain) if (!newChain.includes(n)) {
          fire(n, 'pointerleave', {...base, relatedTarget: el});
          fire(n, 'mouseleave', {...base, relatedTarget: el});
        }
      }
      fire(el, 'pointerover', {...base, relatedTarget: hoverEl});
      fire(el, 'mouseover', {...base, relatedTarget: hoverEl});
      for (const n of [...newChain].reverse()) if (!oldChain.includes(n)) {
        fire(n, 'pointerenter', {...base, relatedTarget: hoverEl});
        fire(n, 'mouseenter', {...base, relatedTarget: hoverEl});
      }
      hoverEl = el;
      cssHover(el);
    }
    fire(el, 'pointermove', base);
    fire(el, 'mousemove', base);
  }

  // CSS :hover can't be set from script, so :hover rules are copied with the
  // pseudo-class replaced by an attribute, which is put on the hovered chain.
  function cssHover(el) {
    for (const n of all(`[${HOVER_ATTR}]`)) n.removeAttribute(HOVER_ATTR);
    if (!el) return;
    for (const n of chain(el)) n.setAttribute?.(HOVER_ATTR, '');
    const doc = el.ownerDocument;
    if (doc.getElementById(HOVER_STYLE)) return;
    const rules = [];
    const walk = (list, wrap) => {
      for (const r of list) {
        if (r.cssRules && r.conditionText !== undefined && !r.selectorText) {
          const inner = [];
          walk(r.cssRules, x => inner.push(x));
          if (inner.length) wrap(`@${r.constructor.name === 'CSSSupportsRule' ? 'supports' : 'media'} ${r.conditionText} {${inner.join('\n')}}`);
        } else if (r.selectorText && r.selectorText.includes(':hover')) {
          wrap(r.cssText.replace(r.selectorText, r.selectorText.replace(/:hover\b/g, `[${HOVER_ATTR}]`)));
        }
      }
    };
    const sheets = [...doc.styleSheets];
    for (const r of roots(doc)) if (r !== doc && r.styleSheets) sheets.push(...r.styleSheets);
    for (const s of sheets) {
      try {
        walk(s.cssRules, x => rules.push(x));
      } catch {} // cross-origin stylesheet the extension can't read
    }
    if (!rules.length) return;
    const style = doc.createElement('style');
    style.id = HOVER_STYLE;
    style.textContent = rules.join('\n');
    (doc.head || doc.documentElement).appendChild(style);
    // Rules inside shadow roots only apply there: copy them into each root too.
    for (const r of roots(doc)) {
      if (r === doc || !r.host || r.getElementById?.(HOVER_STYLE)) continue;
      const own = [];
      for (const s of r.styleSheets || []) {
        try {
          walk(s.cssRules, x => own.push(x));
        } catch {}
      }
      if (!own.length) continue;
      const st = doc.createElement('style');
      st.id = HOVER_STYLE;
      st.textContent = own.join('\n');
      r.appendChild(st);
    }
  }

  function clearHover() {
    for (const n of all(`[${HOVER_ATTR}]`)) n.removeAttribute(HOVER_ATTR);
    hoverEl = null;
  }

  function focusTarget(el) {
    // Clicking focuses the nearest focusable ancestor, or blurs the current one.
    let f = null;
    for (let n = el; n; n = parentOf(n)) {
      if (n.matches?.(FOCUSABLE)) {
        f = n;
        break;
      }
    }
    const active = deepActive();
    if (f) {
      if (active !== f) {
        f.focus({preventScroll: true});
        // In a background tab the window has no focus, so Firefox moves focus
        // without firing events: send them so frameworks notice.
        if (!f.ownerDocument.hasFocus()) {
          const win = f.ownerDocument.defaultView;
          f.dispatchEvent(new win.FocusEvent('focus', {relatedTarget: null}));
          f.dispatchEvent(new win.FocusEvent('focusin', {bubbles: true, composed: true}));
        }
      }
    } else if (active && active !== active.ownerDocument.body) {
      active.blur?.();
    }
    return f;
  }

  // Resolve the element and local point for an action: a marked element, or a
  // top-level viewport point.
  function where(sel, x, y) {
    if (sel) {
      const el = one(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      // Aim at the middle, but at what is actually on top there (a label over
      // an input, a span inside a button), as a real click would.
      const b = box(el);
      const h = hit(b.cx, b.cy);
      const onTop = h.el && (h.el === el || el.contains(h.el) || chain(h.el).includes(el)) ? h.el : el;
      return {el: onTop, x: r.left + r.width / 2, y: r.top + r.height / 2, top: b};
    }
    const h = hit(x, y);
    if (!h.el) return null;
    return {el: h.el, x: h.x, y: h.y, top: {cx: x, cy: y}};
  }

  // A click: move, press, focus, release, click (and dblclick / contextmenu).
  // Returns the href when a link would open a new tab or window (a synthetic
  // click can't open one; the background script opens it in the agent group).
  function click(sel, x, y, {button = 'left', clicks = 1, modifiers = ''} = {}) {
    const w = where(sel, x, y);
    if (!w) return {ok: false};
    const {el} = w;
    const mods = modsOf(modifiers);
    const b = BUTTON[button] ?? 0;
    const base = {clientX: w.x, clientY: w.y, screenX: w.x, screenY: w.y, button: b, ...mods};
    pointerTo(el, w.x, w.y, mods);
    let newTab = null;
    const link = el.closest?.('a[href]');
    if (b === 0 && link && (link.target === '_blank' || mods.ctrlKey || mods.metaKey || mods.shiftKey) && !link.hasAttribute('download')) {
      // Stop the page from trying (popup blockers refuse synthetic clicks).
      const stop = e => e.preventDefault();
      el.ownerDocument.defaultView.addEventListener('click', stop, {once: true});
      newTab = link.href;
    }
    for (let n = 1; n <= clicks; n++) {
      pressed = BUTTONS[button] || 1;
      const okDown = fire(el, 'pointerdown', {...base, detail: n});
      const notCancelled = fire(el, 'mousedown', {...base, detail: n}) && okDown;
      if (n === 1 && notCancelled && b === 0) focusTarget(el);
      pressed = 0;
      fire(el, 'pointerup', {...base, detail: n});
      fire(el, 'mouseup', {...base, detail: n});
      if (b === 0) fire(el, 'click', {...base, detail: n});
      else if (b === 1) fire(el, 'auxclick', {...base, detail: n});
      if (b === 2) fire(el, 'contextmenu', {...base, detail: n});
    }
    if (clicks === 2 && b === 0) fire(el, 'dblclick', {...base, detail: 2});
    return {ok: true, newTab};
  }

  function hover(sel, x, y) {
    const w = where(sel, x, y);
    if (!w) return {ok: false};
    pointerTo(w.el, w.x, w.y);
    return {ok: true};
  }

  // Mouse path for stealth mode: one move per call, the background paces them.
  function moveTo(x, y) {
    const h = hit(x, y);
    if (h.el) pointerTo(h.el, h.x, h.y);
  }

  // Drag from one point to another (top-level viewport px). Range inputs get
  // their value set (the native thumb ignores synthetic mouse events); HTML5
  // draggables get a full drag-and-drop sequence; everything else gets
  // pointer/mouse down, moves and up (sliders, sortable lists, canvas).
  function drag(from, to, steps = 12) {
    const a = hit(from.x, from.y);
    const z = hit(to.x, to.y);
    if (!a.el || !z.el) return {ok: false};
    const range = a.el.closest?.('input[type="range"]');
    if (range) {
      const r = range.getBoundingClientRect();
      const min = Number(range.min || 0);
      const max = Number(range.max || 100);
      const step = Number(range.step) || 1;
      const off = to.x - (from.x - a.x) - r.left;
      let v = min + Math.min(1, Math.max(0, off / r.width)) * (max - min);
      v = Math.round((v - min) / step) * step + min;
      setNativeValue(range, String(v));
      range.dispatchEvent(new Event('input', {bubbles: true}));
      range.dispatchEvent(new Event('change', {bubbles: true}));
      return {ok: true, kind: 'range'};
    }
    const draggable = a.el.closest?.('[draggable="true"], a[href]:not([draggable="false"]), img:not([draggable="false"])');
    pointerTo(a.el, a.x, a.y);
    pressed = 1;
    fire(a.el, 'pointerdown', {clientX: a.x, clientY: a.y, button: 0, detail: 1});
    fire(a.el, 'mousedown', {clientX: a.x, clientY: a.y, button: 0, detail: 1});
    if (draggable) {
      const dt = new (page.DataTransfer || DataTransfer)();
      const at = (el, x, y) => ({clientX: x, clientY: y, dataTransfer: dt});
      const started = fire(draggable, 'dragstart', at(draggable, a.x, a.y));
      if (started) {
        fire(draggable, 'drag', at(draggable, a.x, a.y));
        let over = null;
        let accepted = false;
        for (let i = 1; i <= steps; i++) {
          const px = from.x + ((to.x - from.x) * i) / steps;
          const py = from.y + ((to.y - from.y) * i) / steps;
          const h = hit(px, py);
          if (!h.el) continue;
          if (h.el !== over) {
            if (over) fire(over, 'dragleave', at(over, h.x, h.y));
            fire(h.el, 'dragenter', at(h.el, h.x, h.y));
            over = h.el;
          }
          fire(draggable, 'drag', at(draggable, h.x, h.y));
          accepted = !fire(h.el, 'dragover', at(h.el, h.x, h.y)); // cancelled = drop allowed
        }
        if (over && accepted) fire(over, 'drop', at(over, z.x, z.y));
        else if (over) fire(over, 'dragleave', at(over, z.x, z.y));
        fire(draggable, 'dragend', at(draggable, z.x, z.y));
        pressed = 0;
        fire(z.el, 'mouseup', {clientX: z.x, clientY: z.y, button: 0, detail: 1});
        return {ok: true, kind: 'html5', dropped: Boolean(over && accepted)};
      }
    }
    for (let i = 1; i <= steps; i++) {
      const px = from.x + ((to.x - from.x) * i) / steps;
      const py = from.y + ((to.y - from.y) * i) / steps;
      const h = hit(px, py);
      // Pointer capture: libraries listen on the element they pressed or on
      // the document, so moves go to both the element under the pointer and
      // the pressed one.
      const init = {clientX: h.x ?? px, clientY: h.y ?? py, button: 0};
      if (h.el) pointerTo(h.el, init.clientX, init.clientY);
      if (h.el !== a.el) {
        fire(a.el, 'pointermove', init);
        fire(a.el, 'mousemove', init);
      }
    }
    pressed = 0;
    fire(z.el, 'pointerup', {clientX: z.x, clientY: z.y, button: 0, detail: 1});
    fire(z.el, 'mouseup', {clientX: z.x, clientY: z.y, button: 0, detail: 1});
    if (z.el === a.el || a.el.contains(z.el)) fire(z.el, 'click', {clientX: z.x, clientY: z.y, button: 0, detail: 1});
    return {ok: true, kind: 'pointer'};
  }

  // ---------------------------------------------------------------------------
  // Text and keys
  // ---------------------------------------------------------------------------
  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  const isTextField = el => el && ((el.tagName === 'INPUT' && kindOf(el) === 'text') || el.tagName === 'TEXTAREA');
  const isEditable = el => el && (isTextField(el) || el.isContentEditable);

  // Put the caret at the end of el, or select everything in it.
  function selectIn(el, all_) {
    const doc = el.ownerDocument;
    if (isTextField(el)) {
      try {
        if (all_) el.select();
        else el.setSelectionRange(el.value.length, el.value.length);
      } catch {} // email/number inputs have no selection API
      return;
    }
    const range = doc.createRange();
    range.selectNodeContents(el);
    if (!all_) range.collapse(false);
    const sel = (el.getRootNode().getSelection?.() || doc.getSelection());
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function editingHost(el) {
    let n = el;
    while (n && parentOf(n)?.isContentEditable) n = parentOf(n);
    return n;
  }

  // Insert text where the caret is, as typed input. execCommand makes the
  // browser do it, so the page gets trusted beforeinput/input events and undo
  // works. Falls back to setting the value when the command is refused.
  function insert(text) {
    const el = deepActive();
    if (!isEditable(el)) return false;
    const doc = el.ownerDocument;
    if (el.isContentEditable) {
      const sel = el.getRootNode().getSelection?.() || doc.getSelection();
      const host = editingHost(el);
      if (!sel.rangeCount || !host.contains(sel.anchorNode)) selectIn(host, false);
    }
    let ok = false;
    try {
      ok = doc.execCommand('insertText', false, text);
    } catch {}
    if (ok) return true;
    if (isTextField(el)) {
      let s = el.value.length;
      let e = s;
      try {
        s = el.selectionStart ?? s;
        e = el.selectionEnd ?? e;
      } catch {}
      setNativeValue(el, el.value.slice(0, s) + text + el.value.slice(e));
      try {
        el.setSelectionRange(s + text.length, s + text.length);
      } catch {}
      el.dispatchEvent(new (el.ownerDocument.defaultView.InputEvent)('input', {bubbles: true, inputType: 'insertText', data: text}));
      return true;
    }
    return false;
  }

  const KEY_DEFS = {
    enter: ['Enter', 'Enter', 13],
    return: ['Enter', 'Enter', 13],
    tab: ['Tab', 'Tab', 9],
    escape: ['Escape', 'Escape', 27],
    esc: ['Escape', 'Escape', 27],
    backspace: ['Backspace', 'Backspace', 8],
    delete: ['Delete', 'Delete', 46],
    space: [' ', 'Space', 32],
    arrowup: ['ArrowUp', 'ArrowUp', 38],
    arrowdown: ['ArrowDown', 'ArrowDown', 40],
    arrowleft: ['ArrowLeft', 'ArrowLeft', 37],
    arrowright: ['ArrowRight', 'ArrowRight', 39],
    up: ['ArrowUp', 'ArrowUp', 38],
    down: ['ArrowDown', 'ArrowDown', 40],
    left: ['ArrowLeft', 'ArrowLeft', 37],
    right: ['ArrowRight', 'ArrowRight', 39],
    home: ['Home', 'Home', 36],
    end: ['End', 'End', 35],
    pageup: ['PageUp', 'PageUp', 33],
    pagedown: ['PageDown', 'PageDown', 34],
    insert: ['Insert', 'Insert', 45],
  };

  function keyDef(name) {
    const k = name.toLowerCase();
    if (KEY_DEFS[k]) return KEY_DEFS[k];
    if (/^f([1-9]|1[0-2])$/.test(k)) return [k.toUpperCase(), k.toUpperCase(), 111 + Number(k.slice(1))];
    if ([...name].length === 1) {
      const up = name.toUpperCase();
      const code = /[a-z]/i.test(name) ? `Key${up}` : /\d/.test(name) ? `Digit${name}` : '';
      return [name, code, /[a-z0-9]/i.test(name) ? up.charCodeAt(0) : name.charCodeAt(0)];
    }
    return [name, name, 0];
  }

  function tabbables(doc) {
    return all(FOCUSABLE).filter(el => {
      if (el.ownerDocument !== doc && !doc.contains(el)) return el.getRootNode()?.host && doc.contains(el.getRootNode().host);
      if (el.tabIndex < 0 || el.disabled) return false;
      const b = el.getBoundingClientRect();
      return b.width > 0 && b.height > 0;
    });
  }

  function scrollPage(dy) {
    const se = document.scrollingElement || document.documentElement;
    se.scrollBy({top: dy, behavior: 'instant'});
  }

  // One key or combo ("Enter", "ctrl+a", "shift+Tab", "x"). Fires the key
  // events, then does what the browser would have done if the page didn't
  // cancel the keydown.
  function press(combo) {
    const parts = combo.split('+').filter(Boolean);
    const main = parts.pop() || combo;
    const mods = modsOf(parts.join('+'));
    let [key, code, keyCode] = keyDef(main);
    if (mods.shiftKey && key.length === 1) key = key.toUpperCase();
    const el = deepActive();
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const init = {key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true, view: win, ...mods};
    const go = el.dispatchEvent(new win.KeyboardEvent('keydown', init));
    const printable = key.length === 1 && !mods.ctrlKey && !mods.metaKey && !mods.altKey;
    let typed = go;
    if (go && (printable || key === 'Enter')) {
      typed = el.dispatchEvent(new win.KeyboardEvent('keypress', {...init, charCode: key.charCodeAt(0)}));
    }
    let result = null;
    if (go && typed) result = defaultAction(el, key, mods, printable);
    el.dispatchEvent(new win.KeyboardEvent('keyup', {...init, cancelable: false}));
    return result || {};
  }

  function defaultAction(el, key, mods, printable) {
    const doc = el.ownerDocument;
    const cmd = mods.ctrlKey || mods.metaKey;
    if (printable) {
      if (isEditable(el)) insert(key);
      else if (key === ' ') {
        if (el.matches?.('button, [role="button"], input[type="checkbox"], input[type="radio"], summary')) el.click();
        else scrollPage(mods.shiftKey ? -innerHeight * 0.8 : innerHeight * 0.8);
      }
      return null;
    }
    if (cmd) {
      const k = key.toLowerCase();
      if (k === 'a') {
        if (isEditable(el)) selectIn(el.isContentEditable ? editingHost(el) : el, true);
        else doc.execCommand('selectAll');
      } else if (k === 'z') doc.execCommand(mods.shiftKey ? 'redo' : 'undo');
      else if (k === 'y') doc.execCommand('redo');
      else if (k === 'backspace' && isEditable(el)) {
        if (!doc.execCommand('deleteWordBackward')) doc.execCommand('delete');
      }
      return null;
    }
    switch (key) {
      case 'Enter': {
        if (el.tagName === 'TEXTAREA') insert('\n');
        else if (el.isContentEditable) {
          if (mods.shiftKey) doc.execCommand('insertLineBreak');
          else if (!doc.execCommand('insertParagraph')) doc.execCommand('insertLineBreak');
        } else if (el.tagName === 'INPUT' && el.form) {
          // Implicit submission: the form's default button is clicked, or the
          // form submits when it has none.
          const btn = el.form.querySelector('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]');
          if (btn) {
            if (!btn.disabled) btn.click();
          } else el.form.requestSubmit();
          return {submitted: true};
        } else if (el.matches?.('a[href], button, [role="button"], [role="link"], summary, input[type="button"], input[type="submit"]')) {
          el.click();
        }
        return null;
      }
      case 'Backspace':
        if (isEditable(el)) doc.execCommand('delete');
        return null;
      case 'Delete':
        if (isEditable(el)) doc.execCommand('forwardDelete');
        return null;
      case 'Tab': {
        const list = tabbables(doc);
        const i = list.indexOf(el);
        const next = list[(i + (mods.shiftKey ? -1 : 1) + list.length) % list.length];
        if (next) {
          next.focus();
          if (!doc.hasFocus()) {
            el.dispatchEvent(new doc.defaultView.FocusEvent('blur'));
            next.dispatchEvent(new doc.defaultView.FocusEvent('focus'));
          }
        }
        return null;
      }
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'Home':
      case 'End':
        if (isTextField(el)) {
          try {
            const p = el.selectionStart;
            const n = key === 'Home' ? 0 : key === 'End' ? el.value.length : key === 'ArrowLeft' ? Math.max(0, p - 1) : Math.min(el.value.length, el.selectionEnd + 1);
            el.setSelectionRange(n, n);
          } catch {}
        } else if (!el.isContentEditable && (key === 'Home' || key === 'End')) scrollPage(key === 'Home' ? -1e7 : 1e7);
        return null;
      case 'ArrowUp':
      case 'ArrowDown':
        if (el.tagName === 'SELECT') {
          const i = Math.min(el.options.length - 1, Math.max(0, el.selectedIndex + (key === 'ArrowDown' ? 1 : -1)));
          if (i !== el.selectedIndex) {
            el.selectedIndex = i;
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
          }
        } else if (!isEditable(el)) scrollPage(key === 'ArrowDown' ? 40 : -40);
        return null;
      case 'PageDown':
      case 'PageUp':
        if (!isEditable(el)) scrollPage((key === 'PageDown' ? 1 : -1) * innerHeight * 0.85);
        return null;
      case 'Escape':
        clearHover();
        return null;
      default:
        return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Fields
  // ---------------------------------------------------------------------------
  function selectOption(value) {
    const el = target();
    const v = value.trim().toLowerCase();
    const opts = Array.from(el.options);
    const opt = opts.find(o => o.value === value) || opts.find(o => o.text.trim().toLowerCase() === v) || opts.find(o => o.text.trim().toLowerCase().includes(v));
    if (!opt) return {ok: false, options: opts.slice(0, 40).map(o => o.text.trim())};
    el.focus({preventScroll: true});
    setNativeValue(el, opt.value);
    el.dispatchEvent(new Event('input', {bubbles: true}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
    return {ok: true, text: opt.text.trim()};
  }

  // Date, time and colour inputs: set the exact value (typing goes into
  // locale-ordered segments). Firefox blanks a value it can't parse.
  function setPicker(value) {
    const el = target();
    if (!el) return {ok: false};
    el.focus({preventScroll: true});
    const before = el.value;
    setNativeValue(el, value);
    if (value && !el.value) {
      setNativeValue(el, before);
      return {ok: false};
    }
    el.dispatchEvent(new Event('input', {bubbles: true}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
    return {ok: true};
  }

  // Focus the marked field and put the caret in it (or select its text).
  function focusField(clear) {
    const el = target();
    if (!el) return false;
    const host = el.isContentEditable ? editingHost(el) : el;
    if (deepActive() !== host && !host.contains(deepActive())) {
      host.focus({preventScroll: true});
    }
    selectIn(host, clear);
    return true;
  }

  // Remove the selected text (after focusField(true)).
  function deleteSelection() {
    const el = deepActive();
    if (!isEditable(el)) return;
    if (!el.ownerDocument.execCommand('delete') && isTextField(el) && el.value) {
      setNativeValue(el, '');
      el.dispatchEvent(new (el.ownerDocument.defaultView.InputEvent)('input', {bubbles: true, inputType: 'deleteContentBackward'}));
    }
  }

  function fieldValue() {
    const el = target();
    if (!el) return null;
    return el.isContentEditable ? editingHost(el).innerText : el.value;
  }

  function change() {
    const el = deepActive();
    if (isTextField(el)) el.dispatchEvent(new Event('change', {bubbles: true}));
  }

  // Files arrive as base64 from the companion (it reads them from disk). They
  // are built in the page's own world, which is what lets the page read them.
  function upload(files, markAttr) {
    const el = one(`[${markAttr}="1"]`);
    if (!el) return {ok: false};
    const PageDT = page.DataTransfer;
    const PageFile = page.File;
    const dt = new PageDT();
    for (const f of files) {
      const bin = Uint8Array.from(atob(f.base64), c => c.charCodeAt(0));
      dt.items.add(new PageFile(cloneInto([bin], page), f.name, cloneInto({type: f.type || 'application/octet-stream', lastModified: f.lastModified || Date.now()}, page)));
    }
    if (el.tagName === 'INPUT' && el.type === 'file') {
      el.files = dt.files;
      el.dispatchEvent(new Event('input', {bubbles: true}));
      el.dispatchEvent(new Event('change', {bubbles: true}));
      return {ok: true, dropped: false};
    }
    const r = el.getBoundingClientRect();
    const init = {clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, dataTransfer: dt};
    fire(el, 'dragenter', init);
    fire(el, 'dragover', init);
    fire(el, 'drop', init);
    return {ok: true, dropped: true};
  }

  // ---------------------------------------------------------------------------
  // Page hooks: dialogs never block an agent tab, console messages and errors
  // are reported. Installed into each agent document (and frame) once.
  // ---------------------------------------------------------------------------
  function send(msg) {
    try {
      browser.runtime.sendMessage(msg).catch(() => {});
    } catch {}
  }

  function installHooks() {
    if (window.__claudeHooks) return;
    window.__claudeHooks = true;
    const record = (type, message, answer) => send({claude: 'dialog', text: `${type}: ${String(message ?? '').slice(0, 120)} (${answer})`});
    try {
      exportFunction(m => record('alert', m, 'accepted'), page, {defineAs: 'alert'});
      exportFunction(m => (record('confirm', m, 'accepted'), true), page, {defineAs: 'confirm'});
      exportFunction((m, d) => (record('prompt', m, 'accepted'), d == null ? '' : String(d)), page, {defineAs: 'prompt'});
      exportFunction(() => record('print', '', 'skipped'), page, {defineAs: 'print'});
    } catch {}
    const fmt = v => {
      try {
        if (typeof v === 'string') return v;
        if (v instanceof page.Error || v instanceof Error) return `${v.name}: ${v.message}`;
        const s = JSON.stringify(v);
        return s === undefined ? String(v) : s;
      } catch {
        try {
          return String(v);
        } catch {
          return '[object]';
        }
      }
    };
    try {
      for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
        const orig = page.console[level];
        if (typeof orig !== 'function') continue;
        exportFunction(
          function (...args) {
            send({claude: 'console', level: level === 'warn' ? 'warning' : level, text: args.map(fmt).join(' ').slice(0, 400)});
            const pa = new page.Array();
            for (const a of args) pa.push(a);
            return orig.apply(page.console, pa);
          },
          page.console,
          {defineAs: level},
        );
      }
    } catch {}
    window.addEventListener('error', e => {
      if (e.message) send({claude: 'console', level: 'exception', text: `${e.message}${e.filename ? ` (${e.filename}:${e.lineno})` : ''}`});
    });
    window.addEventListener('unhandledrejection', e => send({claude: 'console', level: 'exception', text: `Unhandled rejection: ${fmt(e.reason)}`}));
  }

  // ---------------------------------------------------------------------------
  // Eval: the page's own world first (sees page globals), the extension
  // sandbox when the page's Content-Security-Policy forbids eval.
  // ---------------------------------------------------------------------------
  async function evaluate(src) {
    const finish = async v => {
      if (typeof v === 'function') v = await v();
      if (v === undefined) return 'null';
      try {
        const s = JSON.stringify(v);
        return s === undefined ? 'null' : s;
      } catch {
        return JSON.stringify(String(v));
      }
    };
    let pageFn = null;
    try {
      pageFn = page.eval(`(async () => {\n${src}\n})`);
    } catch (e) {
      if (!/EvalError|unsafe-eval|Content Security/i.test(`${e?.name} ${e?.message}`)) throw new Error(`${e?.name || 'Error'}: ${e?.message || e}`);
    }
    if (pageFn) {
      try {
        const v = await pageFn();
        // Serialize in the page so page objects need no cross-world access.
        if (typeof v === 'function') return await finish(v);
        return page.JSON.stringify(v === undefined ? null : v) ?? 'null';
      } catch (e) {
        throw new Error(`${e?.name || 'Error'}: ${e?.message || e}`);
      }
    }
    // Sandbox: same DOM, page globals through window.wrappedJSObject.
    const fn = new Function(`return (async () => {\n${src}\n})`)();
    return {sandbox: true, value: await finish(await fn())};
  }

  window.__claudeDom = {
    framesPending,
    roots,
    all,
    one,
    byUid,
    box,
    hit,
    atPoint,
    label,
    shadowOf,
    scrollChain,
    deepActive,
    INTERACTIVE,
    snapshot,
    locate,
    click,
    hover,
    moveTo,
    clearHover,
    drag,
    press,
    insert,
    selectOption,
    setPicker,
    focusField,
    deleteSelection,
    fieldValue,
    change,
    upload,
    installHooks,
    evaluate,
    target,
  };
})();
