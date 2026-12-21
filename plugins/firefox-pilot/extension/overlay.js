// Visible agent cursor, target highlight, status banner and REC badge, drawn
// in a closed-off shadow root so pages can't restyle it.
(() => {
  if (window.__claudePilotOverlay) {
    return;
  }

  const HOST_ID = '__claude_pilot_hud_host__';
  let host = document.getElementById(HOST_ID);
  if (!host) {
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;';
    (document.documentElement || document.body).appendChild(host);
  }

  const shadow = host.shadowRoot || host.attachShadow({mode: 'open'});
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .root {
        position: fixed;
        inset: 0;
        pointer-events: none;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .banner {
        position: fixed;
        top: 10px;
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 14px;
        border-radius: 999px;
        background: rgba(31, 30, 29, 0.9);
        border: 1px solid rgba(217, 119, 87, 0.55);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        color: #f8fafc;
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 0.01em;
        backdrop-filter: blur(8px);
        transition: opacity 220ms ease;
        opacity: 0.94;
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #e8875f;
        box-shadow: 0 0 10px #e8875f;
        animation: pulse 1.5s infinite ease-in-out;
      }
      @keyframes pulse {
        0%, 100% { transform: scale(1); opacity: 1; }
        50% { transform: scale(1.35); opacity: 0.65; }
      }
      .bracket-box {
        position: fixed;
        pointer-events: none;
        opacity: 0;
        transition: opacity 150ms ease, left 120ms ease, top 120ms ease, width 120ms ease, height 120ms ease;
        border-radius: 6px;
        background: rgba(217, 119, 87, 0.08);
        box-shadow: 0 0 0 2px rgba(217, 119, 87, 0.9), 0 0 18px rgba(201, 100, 66, 0.35);
      }
      .cursor-wrap {
        position: fixed;
        left: 0;
        top: 0;
        transform: translate3d(40px, 40px, 0);
        will-change: transform;
        display: flex;
        align-items: flex-start;
        gap: 6px;
        opacity: 0;
        transition: opacity 180ms ease;
      }
      .cursor-svg {
        width: 26px;
        height: 26px;
        filter: drop-shadow(0 3px 6px rgba(0, 0, 0, 0.45));
        transform-origin: 3px 3px;
      }
      .cursor-label {
        margin-top: 16px;
        padding: 4px 10px;
        border-radius: 999px;
        background: linear-gradient(135deg, rgba(201, 100, 66, 0.96), rgba(217, 119, 87, 0.96));
        color: #ffffff;
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        box-shadow: 0 4px 14px rgba(201, 100, 66, 0.35);
        border: 1px solid rgba(255, 255, 255, 0.25);
      }
      .rec {
        position: fixed;
        top: 10px;
        right: 12px;
        display: none;
        align-items: center;
        gap: 6px;
        padding: 4px 10px;
        border-radius: 999px;
        background: rgba(31, 30, 29, 0.9);
        color: #fecaca;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.06em;
      }
      .rec i {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #ef4444;
        animation: pulse 1.2s infinite ease-in-out;
      }
      .ripple {
        position: fixed;
        width: 14px;
        height: 14px;
        margin-left: -7px;
        margin-top: -7px;
        border-radius: 50%;
        border: 2.5px solid #e8875f;
        background: rgba(217, 119, 87, 0.25);
        animation: rippleAnim 520ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
      }
      @keyframes rippleAnim {
        0% { transform: scale(0.5); opacity: 1; }
        100% { transform: scale(3.4); opacity: 0; }
      }
    </style>
    <div class="root">
      <div class="banner" id="banner"><span class="dot"></span><span id="banner-text">Claude in Firefox • Active</span></div>
      <div class="rec" id="rec"><i></i>REC</div>
      <div class="bracket-box" id="bracket"></div>
      <div class="cursor-wrap" id="cursor">
        <svg class="cursor-svg" viewBox="0 0 28 28" fill="none">
          <defs>
            <linearGradient id="claudeGrad" x1="0" y1="0" x2="28" y2="28" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="#f0a07c"/>
              <stop offset="100%" stop-color="#c96442"/>
            </linearGradient>
          </defs>
          <path d="M4 3L23 12.5L14.5 15L11.5 24L4 3Z" fill="url(#claudeGrad)" stroke="#0F172A" stroke-width="2" stroke-linejoin="round"/>
        </svg>
        <div class="cursor-label" id="cursor-label">Claude</div>
      </div>
    </div>
  `;

  const cursorEl = shadow.getElementById('cursor');
  const cursorLabelEl = shadow.getElementById('cursor-label');
  const bracketEl = shadow.getElementById('bracket');
  const bannerTextEl = shadow.getElementById('banner-text');
  const rootEl = shadow.querySelector('.root');
  const recEl = shadow.getElementById('rec');

  function setRecording(on) {
    recEl.style.display = on ? 'flex' : 'none';
  }

  let currentX = window.innerWidth * 0.5;
  let currentY = window.innerHeight * 0.4;
  let highlightTimer = null;

  function setStatus(text) {
    if (text) {
      bannerTextEl.textContent = text;
    }
  }

  function showHighlight(rect) {
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      bracketEl.style.opacity = '0';
      return;
    }
    const pad = 4;
    bracketEl.style.left = `${rect.x - pad}px`;
    bracketEl.style.top = `${rect.y - pad}px`;
    bracketEl.style.width = `${rect.width + pad * 2}px`;
    bracketEl.style.height = `${rect.height + pad * 2}px`;
    bracketEl.style.opacity = '1';
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      bracketEl.style.opacity = '0';
    }, 1400);
  }

  function spawnRipple(x, y) {
    const r = document.createElement('div');
    r.className = 'ripple';
    r.style.left = `${x}px`;
    r.style.top = `${y}px`;
    rootEl.appendChild(r);
    setTimeout(() => r.remove(), 560);
  }

  function moveTo(targetX, targetY, label = '', durationMs = 340, rect = null) {
    return new Promise(resolve => {
      cursorEl.style.opacity = '1';
      if (label) {
        cursorLabelEl.textContent = label;
        cursorLabelEl.style.display = 'block';
        setStatus(`Claude • ${label}`);
      } else {
        cursorLabelEl.style.display = 'none';
      }
      if (rect) {
        showHighlight(rect);
      }

      const startX = currentX;
      const startY = currentY;
      const dx = targetX - startX;
      const dy = targetY - startY;
      const dist = Math.hypot(dx, dy);
      const dur = dist < 4 ? 30 : Math.min(260, Math.max(110, durationMs));
      const ctrlX = (startX + targetX) / 2 - dy * 0.14;
      const ctrlY = (startY + targetY) / 2 + dx * 0.14;
      const start = performance.now();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        currentX = targetX;
        currentY = targetY;
        cursorEl.style.transform = `translate3d(${targetX}px, ${targetY}px, 0)`;
        resolve({x: targetX, y: targetY});
      };
      // Background tab: nobody sees the animation, rAF doesn't run and timers are
      // throttled to ~1s, so jump straight to the target instead of waiting.
      if (window.__claudeInstant || document.visibilityState === 'hidden') {
        finish();
        return;
      }
      setTimeout(finish, dur + 120);

      function step(now) {
        if (done) return;
        const t = Math.min(1, (now - start) / dur);
        const ease = 1 - Math.pow(1 - t, 3);
        const inv = 1 - ease;
        const x = inv * inv * startX + 2 * inv * ease * ctrlX + ease * ease * targetX;
        const y = inv * inv * startY + 2 * inv * ease * ctrlY + ease * ease * targetY;
        currentX = x;
        currentY = y;
        cursorEl.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        if (t < 1) {
          requestAnimationFrame(step);
        } else {
          finish();
        }
      }
      requestAnimationFrame(step);
    });
  }

  async function clickAt(x, y, label = 'Clicking', rect = null) {
    await moveTo(x, y, label, 200, rect);
    spawnRipple(x, y);
  }

  window.__claudePilotOverlay = {
    setStatus,
    showHighlight,
    spawnRipple,
    moveTo,
    clickAt,
    setRecording,
  };
})();
