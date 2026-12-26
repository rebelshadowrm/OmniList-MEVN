(() => {
  if (globalThis.omniListReader) return;
  globalThis.omniListReader = true;
  let url = '', started = 0, last = 0, chapter = null, config = null, movement = 0, completionSent = false;
  let timer, scrollTimer, epoch = 0;
  const visible = () => document.visibilityState === 'visible' && document.hasFocus();
  const text = selector => {
    if (!selector) return null;
    try {
      const element = document.querySelector(selector);
      return element?.getAttribute('content') || element?.textContent?.trim() || null;
    } catch {
      return null;
    }
  };
  const send = payload => chrome.runtime.sendMessage(payload).catch(() => null);
  const schedule = () => {
    clearTimeout(timer);
    if (visible()) timer = setTimeout(() => { void observe(); }, 1800);
  };
  async function observe() {
    if (!visible()) return;
    if (url !== location.href || !config) {
      url = location.href;
      const revision = ++epoch;
      config = null;
      const result = await send({type: 'reader-config', url});
      if (revision !== epoch || url !== location.href || !visible()) return;
      config = result?.value;
      if (!config) return;
      started = Date.now();
      last = 0;
      chapter = null;
      movement = 0;
      completionSent = false;
      schedule();
      return;
    }
    const current = text(config.chapterSelector) || config.chapter;
    if (!current) return;
    if (chapter && chapter !== current) {
      started = Date.now();
      last = 0;
      movement = 0;
      completionSent = false;
    }
    chapter = current;
    const root = document.scrollingElement;
    const bottom = Math.max(0, root.scrollHeight - root.clientHeight);
    const fraction = bottom ? Math.min(1, root.scrollTop / bottom) : 0;
    let end = false;
    if (config.endSelector) {
      try {
        const marker = document.querySelector(config.endSelector)?.getBoundingClientRect();
        end = !!marker && marker.height > 0 && marker.top < innerHeight && marker.bottom > 0;
      } catch { /* Invalid selectors cannot confirm completion. */ }
    } else {
      end = bottom >= 250 && fraction >= 0.97;
    }
    const completed = config.automaticCompletion !== false && !completionSent && end && movement >= 180 && Date.now() - started >= 1500;
    if (!completed && Date.now() - last < 1200) return;
    const observedAt = new Date().toISOString();
    last = Date.now();
    completionSent ||= completed;
    const nextLinks = new Set([...document.querySelectorAll('link[rel~="next"][href], a[rel~="next"][href]')]
      .map(link=>link.href).filter(Boolean));
    const response = await send({type: 'reading', url, title: text(config.titleSelector) || document.title, chapter, completed,
      nextUrl:nextLinks.size===1?[...nextLinks][0]:null,position: config.trackPosition ? fraction : null, observedAt});
    if (completed && !response?.ok) completionSent = false;
  }
  let previous = 0;
  addEventListener('scroll', () => {
    const current = document.scrollingElement?.scrollTop ?? 0;
    if (visible() && url === location.href) movement += Math.max(0, current - previous);
    previous = current;
    if (visible() && !scrollTimer) scrollTimer = setTimeout(() => {
      scrollTimer = null;
      void observe();
    }, 200);
  }, {passive: true});
  for (const event of ['focus', 'pageshow', 'popstate', 'hashchange']) addEventListener(event, schedule);
  document.addEventListener('visibilitychange', () => {
    if (!visible()) {
      clearTimeout(timer);
      started = Date.now();
      movement = 0;
    } else schedule();
  });
  chrome.runtime.onMessage.addListener(message => {
    if (message.type === 'reader-navigation') schedule();
  });
  schedule();
})();
