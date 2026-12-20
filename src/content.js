/**
 * Isolated-world content script for *.yuketang.cn.
 *
 * 1. Bridges passively captured slide decks from page-interceptor.js -> background.js
 * 2. Renders a clean Shadow-DOM floating launch pill on Yuketang pages to open the Workspace
 */
(() => {
  if (window.__YKT_COURSEWARE_HELPER_CONTENT__) return;
  window.__YKT_COURSEWARE_HELPER_CONTENT__ = true;

  let capturedCountOnTab = 0;
  let badgeEl = null;

  // Listen for captured slide payloads from MAIN-world page-interceptor.js
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || !data.__yktHelperCaptured || !data.deck) return;

    capturedCountOnTab += 1;
    updateBadge();

    try {
      chrome.runtime.sendMessage({
        type: 'CAPTURED_DECK',
        deck: data.deck,
      });
    } catch {
      // Extension context may be invalidated on reload
    }
  });

  function updateBadge() {
    if (!badgeEl) return;
    if (capturedCountOnTab > 0) {
      badgeEl.textContent = `已捕获 ${capturedCountOnTab}`;
      badgeEl.style.display = 'inline-flex';
    } else {
      badgeEl.style.display = 'none';
    }
  }

  function mountFloatingButton() {
    if (document.getElementById('ykt-courseware-helper-host')) return;
    const host = document.createElement('div');
    host.id = 'ykt-courseware-helper-host';
    host.style.cssText =
      'position:fixed;right:20px;bottom:24px;z-index:2147483640;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;';

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .wrap {
          display: flex;
          align-items: center;
          gap: 6px;
          background: linear-gradient(135deg, #1d4ed8 0%, #2563eb 55%, #0284c7 100%);
          color: #ffffff;
          border-radius: 999px;
          padding: 8px 14px;
          box-shadow: 0 8px 24px rgba(37, 99, 235, 0.35), 0 2px 6px rgba(15, 23, 42, 0.15);
          cursor: pointer;
          user-select: none;
          transition: transform 0.18s ease, box-shadow 0.18s ease, opacity 0.18s ease;
          font-size: 13px;
          font-weight: 600;
          line-height: 1;
        }
        .wrap:hover {
          transform: translateY(-2px);
          box-shadow: 0 12px 28px rgba(37, 99, 235, 0.45), 0 4px 10px rgba(15, 23, 42, 0.18);
        }
        .icon {
          width: 16px;
          height: 16px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }
        .badge {
          display: none;
          align-items: center;
          background: #10b981;
          color: #ffffff;
          font-size: 11px;
          font-weight: 700;
          padding: 2px 7px;
          border-radius: 999px;
          margin-left: 2px;
        }
        .close {
          margin-left: 4px;
          width: 18px;
          height: 18px;
          border-radius: 50%;
          border: none;
          background: rgba(255, 255, 255, 0.2);
          color: #ffffff;
          font-size: 12px;
          line-height: 18px;
          text-align: center;
          cursor: pointer;
          padding: 0;
          flex-shrink: 0;
        }
        .close:hover {
          background: rgba(255, 255, 255, 0.35);
        }
      </style>
      <div class="wrap" id="openBtn" title="打开长江雨课堂课件下载与去重合并工作台">
        <span class="icon">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/>
            <path d="M12 7v6"/>
            <path d="m9 10 3 3 3-3"/>
          </svg>
        </span>
        <span>课件下载 / 合并</span>
        <span class="badge" id="capBadge"></span>
        <button class="close" id="closeBtn" title="暂时隐藏悬浮按钮">×</button>
      </div>
    `;

    const openBtn = shadow.getElementById('openBtn');
    const closeBtn = shadow.getElementById('closeBtn');
    badgeEl = shadow.getElementById('capBadge');

    openBtn.addEventListener('click', (e) => {
      if (e.target === closeBtn) return;
      try {
        chrome.runtime.sendMessage({
          type: 'OPEN_WORKSPACE',
          origin: location.origin,
          pageUrl: location.href,
        });
      } catch {
        // Ignore if extension reloaded
      }
    });

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      host.remove();
    });

    document.documentElement.appendChild(host);
    updateBadge();
  }

  if (document.body) {
    mountFloatingButton();
  } else {
    document.addEventListener('DOMContentLoaded', mountFloatingButton, { once: true });
  }
})();
