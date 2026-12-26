(() => {
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.id || !runtime.onMessage || typeof runtime.sendMessage !== 'function') return;
  if (globalThis.omniListReader?.runtime === runtime) return;
  globalThis.omniListReader?.stop?.();
  const lifetime = new AbortController();
  const {signal} = lifetime;
  const reader = {runtime, stop};
  globalThis.omniListReader = reader;
  let url = '', started = 0, last = 0, chapter = null, config = null, movement = 0, completionSent = false;
  let timer, scrollTimer, epoch = 0;
  const visible = () => !signal.aborted && document.visibilityState === 'visible' && document.hasFocus();
  const text = selector => {
    if (!selector) return null;
    try {
      const element = document.querySelector(selector);
      return element?.getAttribute('content') || element?.textContent?.trim() || null;
    } catch {
      return null;
    }
  };
  function stop() {
    lifetime.abort();
    clearTimeout(timer);
    clearTimeout(scrollTimer);
    epoch++;
    try { runtime.onMessage.removeListener(onMessage); } catch { /* Already detached. */ }
    if (globalThis.omniListReader === reader) delete globalThis.omniListReader;
  }
  function connected() {
    try { return globalThis.chrome?.runtime === runtime && runtime.id && typeof runtime.sendMessage === 'function'; }
    catch { return false; }
  }
  async function send(payload) {
    // An open chapter can outlive its extension context. Access itself can throw.
    if (!connected()) return stop();
    try { return await runtime.sendMessage(payload); }
    catch (error) {
      if (!connected() || /extension context invalidated/i.test(error?.message)) stop();
      return null;
    }
  }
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
    if (!root) return;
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
  }, {passive: true, signal});
  for (const event of ['focus', 'pageshow', 'popstate', 'hashchange']) addEventListener(event, schedule, {signal});
  document.addEventListener('visibilitychange', () => {
    if (!visible()) {
      clearTimeout(timer);
      started = Date.now();
      movement = 0;
    } else schedule();
  }, {signal});
  function onMessage(message, sender, reply) {
    if (message?.type === 'reader-ping') reply(true);
    if (message?.type === 'reader-navigation') schedule();
  }
  try { runtime.onMessage.addListener(onMessage); }
  catch { return stop(); }
  schedule();
})();
