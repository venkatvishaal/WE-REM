// Page MAIN world, document_start (registered by the service worker for granted origins; kept out of the detector bundle).
// A hidden tab suspends requestAnimationFrame outright, so portals that render inside rAF never paint during a
// background check. If the page *starts* hidden, drive rAF from a timer until it becomes visible. The decision must be
// made here, at document_start: later, visibilityState may already read 'visible' and the initial state is lost.
// Hidden-tab timers are still throttled (~1/s), so this makes rendering slow, not instant.
(() => {
  if (document.visibilityState === 'visible') return;
  const raf = window.requestAnimationFrame; // originals, restored as-is (a bound copy would change identity)
  const caf = window.cancelAnimationFrame;
  window.requestAnimationFrame = (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16);
  window.cancelAnimationFrame = (id: number) => window.clearTimeout(id);
  // Lets the worker's MAIN-world probe see the shim took. Not a DOM marker: documentElement can be null at document_start.
  Object.defineProperty(window, '__jtRafShim', { value: true, configurable: true, enumerable: false });
  const restore = () => {
    if (document.visibilityState !== 'visible') return;
    window.requestAnimationFrame = raf;
    window.cancelAnimationFrame = caf;
    delete (window as any).__jtRafShim;
    document.removeEventListener('visibilitychange', restore);
  };
  document.addEventListener('visibilitychange', restore);
})();
