const field =
  'textarea,[contenteditable="true"],input:not([type]),input:is([type="text"],[type="search"],[type="email"],[type="url"],[type="tel"],[type="password"],[type="number"])';

export function trackKeyboard(installed: boolean) {
  const root = document.documentElement;
  const viewport = window.visualViewport;
  let nativeVisible: boolean | undefined;
  let frame = 0;
  function update() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const focused = document.activeElement?.matches(field) && !document.hidden;
      const inset = viewport && viewport.scale === 1 ? window.innerHeight - viewport.height : 0;
      const visible = focused && (nativeVisible ?? inset > 90);
      root.toggleAttribute('data-keyboard', !!visible);
      if (visible && viewport && inset > 90) {
        root.style.setProperty('--typing-height', viewport.height + 'px');
      } else root.style.removeProperty('--typing-height');
      if (!focused) nativeVisible = undefined;
    });
  }
  if (installed)
    window.addEventListener('herspace-keyboard', (event) => {
      if (event instanceof CustomEvent && typeof event.detail === 'boolean') {
        nativeVisible = event.detail;
        update();
      }
    });
  document.addEventListener('focusin', update);
  document.addEventListener('focusout', update);
  document.addEventListener('visibilitychange', update);
  window.addEventListener('resize', update);
  viewport?.addEventListener('resize', update);

  // A completed tap excludes pan gestures. Keep focus transitions and button actions native.
  document.addEventListener(
    'click',
    (event) => {
      const active = document.activeElement;
      if (
        !(active instanceof HTMLElement) ||
        !active.matches(field) ||
        !(event.target instanceof Element) ||
        event.target.closest(
          'input,textarea,select,label,button,a,summary,[role="button"],[contenteditable]',
        )
      )
        return;
      active.blur();
    },
    true,
  );
}
