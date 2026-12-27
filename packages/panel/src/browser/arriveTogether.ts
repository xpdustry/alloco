/**
 * Marks sections busy until none of them awaits its first read, so that they show at once instead
 * of pushing each other down. Happens once: what loads later, such as in a dialog, shows as usual.
 */
export const arriveTogether = (sections: HTMLElement) => {
  const arrived = () => sections.querySelector("[data-awaited]") === null;
  sections.ariaBusy = arrived() ? null : "true";
  // Hears of new content before it is painted.
  const arrivals = new MutationObserver(() => {
    if (arrived()) stop();
  });
  const stop = () => {
    arrivals.disconnect();
    sections.ariaBusy = null;
  };
  if (!arrived())
    arrivals.observe(sections, {
      childList: true,
      subtree: true,
      attributeFilter: ["data-awaited"],
    });
  return stop;
};
