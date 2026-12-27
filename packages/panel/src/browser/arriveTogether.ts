/**
 * Marks sections as arriving until none of them awaits its first read, so that they show at once instead
 * of pushing each other down. Happens once: what loads later, such as in a dialog, shows as usual.
 */
export const arriveTogether = (sections: HTMLElement) => {
  const arrived = () => sections.querySelector("[data-awaited]") === null;
  sections.toggleAttribute("data-arriving", !arrived());
  // Hears of new content before it is painted.
  const arrivals = new MutationObserver(() => {
    if (arrived()) stop();
  });
  const stop = () => {
    arrivals.disconnect();
    sections.removeAttribute("data-arriving");
  };
  if (!arrived())
    arrivals.observe(sections, {
      childList: true,
      subtree: true,
      attributeFilter: ["data-awaited"],
    });
  return stop;
};
