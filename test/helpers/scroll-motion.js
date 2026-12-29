// A remote desktop can prefer reduced motion. These tests specifically
// exercise compositor layers, so request motion before mounting the patch.
export function enableScrollMotion(t) {
  const matchMedia = window.matchMedia.bind(window);
  const preference = Object.assign(new window.EventTarget(), { matches: false });
  t.mock.method(window, "matchMedia", (query) =>
    query === "(prefers-reduced-motion: reduce)" ? preference : matchMedia(query),
  );
}
