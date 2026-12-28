/**
 * MAIN-world passive network interceptor for *.yuketang.cn pages.
 *
 * Non-destructively observes fetch() and XMLHttpRequest responses containing slide decks
 * (cards/detlist, classroom-report/student/ppt, lesson-summary/presentation, presentation/fetch, etc.)
 * and emits normalized decks via window.postMessage for content.js to cache.
 */
(() => {
  if (window.__YKT_COURSEWARE_HELPER_INTERCEPTOR__) return;
  window.__YKT_COURSEWARE_HELPER_INTERCEPTOR__ = true;

  const SLIDE_API_HINT_RE =
    /(\/cards\/detlist\/|\/classroom-report\/student\/ppt|\/lesson-summary\/student\/presentation|\/lesson\/presentation\/fetch|\/lessonafter\/presentation_detail|\/leaf_info\/)/i;

  function extractUrl(slide) {
    if (!slide || typeof slide !== 'object') return null;
    const keys = [
      'CoverAlt',
      'coverAlt',
      'Original',
      'original',
      'Cover',
      'cover',
      'Image',
      'image',
      'imgUrl',
      'img_url',
      'imageUrl',
      'image_url',
      'Thumbnail',
      'thumbnail',
    ];
    for (const k of keys) {
      const v = slide[k];
      if (typeof v === 'string' && /^https?:\/\//i.test(v)) return v;
    }
    const bg = slide.Background?.Data || slide.background?.data;
    if (typeof bg === 'string' && /^https?:\/\//i.test(bg)) return bg;
    return null;
  }

  function parseClassroomIdFromLocation() {
    const href = location.href;
    const patterns = [
      /\/v2\/web\/studentLog\/(\d+)/i,
      /\/v2\/web\/studentCards\/(\d+)/i,
      /\/pro\/lms\/[^/]+\/(\d+)/i,
      /[?&]classroom_id=(\d+)/i,
    ];
    for (const re of patterns) {
      const m = href.match(re);
      if (m) return m[1];
    }
    return '';
  }

  function inspectAndEmit(requestUrl, payload) {
    if (!payload || typeof payload !== 'object') return;
    const root = payload.data && typeof payload.data === 'object' ? payload.data : payload;
    const candidates = [
      root.Slides,
      root.slides,
      root.slideList,
      root.slide_list,
      root.SlideList,
      root.presentation?.Slides,
      root.presentation?.slides,
      root.content_info?.slides,
      root.content_info?.Slides,
    ];

    let rawSlides = null;
    for (const arr of candidates) {
      if (Array.isArray(arr) && arr.length > 0) {
        rawSlides = arr;
        break;
      }
    }
    if (!rawSlides) return;

    const width = Number(root.Width || root.width || 0);
    const height = Number(root.Height || root.height || 0);
    const slides = [];

    for (let i = 0; i < rawSlides.length; i++) {
      const s = rawSlides[i];
      const url = extractUrl(s);
      if (!url) continue;
      const rawIdx = s?.PageIndex ?? s?.pageIndex ?? s?.Index ?? s?.index ?? s?.Page ?? s?.page;
      const parsedIdx = rawIdx !== null && rawIdx !== undefined && rawIdx !== '' && Number.isFinite(Number(rawIdx))
        ? Number(rawIdx)
        : i + 1;
      slides.push({
        slideId: String(s?.ID || s?.id || s?.SlideID || s?.slide_id || i + 1),
        pageIndex: parsedIdx,
        originalOrder: i,
        url,
        width: Number(s?.Width || s?.width || width || 0),
        height: Number(s?.Height || s?.height || height || 0),
      });
    }

    if (slides.length > 1) {
      slides.sort((a, b) => (a.pageIndex - b.pageIndex) || (a.originalOrder - b.originalOrder));
    }

    if (slides.length === 0) return;

    const urlStr = String(requestUrl || '');
    const idMatch =
      urlStr.match(/detlist\/(\d+)/i) ||
      urlStr.match(/presentation[_-]?id=(\d+)/i) ||
      urlStr.match(/leaf_info\/\d+\/(\d+)/i);
    const cwMatch = urlStr.match(/classroom[_-]?id=(\d+)/i);

    const sourceId = idMatch ? idMatch[1] : String(root.ID || root.id || slides.length);
    const classroomId = cwMatch ? cwMatch[1] : parseClassroomIdFromLocation();
    const title =
      root.Title ||
      root.title ||
      root.Name ||
      root.name ||
      document.title.replace(/\s*[-_|].*雨课堂.*$/i, '').trim() ||
      `页面捕获课件 (${slides.length}页)`;

    window.postMessage(
      {
        __yktHelperCaptured: true,
        deck: {
          id: `captured_${sourceId}`,
          sourceKey: `captured:${sourceId}:${slides.length}`,
          classroomId,
          origin: location.origin,
          title,
          capturedAt: Date.now(),
          pageUrl: location.href,
          slides,
        },
      },
      '*'
    );
  }

  // Hook window.fetch passively
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = async function (...args) {
      const resp = await origFetch.apply(this, args);
      try {
        const reqUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
        if (SLIDE_API_HINT_RE.test(reqUrl)) {
          const clone = resp.clone();
          clone
            .json()
            .then((data) => inspectAndEmit(reqUrl, data))
            .catch(() => {});
        }
      } catch {
        // Never break host page fetch
      }
      return resp;
    };
  }

  // Hook XMLHttpRequest passively
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__yktHelperUrl = String(url || '');
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    try {
      const reqUrl = this.__yktHelperUrl || '';
      if (SLIDE_API_HINT_RE.test(reqUrl)) {
        this.addEventListener('load', () => {
          try {
            if (this.status >= 200 && this.status < 300) {
              const text =
                typeof this.response === 'string'
                  ? this.response
                  : this.responseType === '' || this.responseType === 'text'
                    ? this.responseText
                    : null;
              if (text) {
                inspectAndEmit(reqUrl, JSON.parse(text));
              } else if (this.responseType === 'json' && this.response) {
                inspectAndEmit(reqUrl, this.response);
              }
            }
          } catch {
            // Ignore non-JSON payloads
          }
        });
      }
    } catch {
      // Never break host page XHR
    }
    return origSend.apply(this, args);
  };
})();
