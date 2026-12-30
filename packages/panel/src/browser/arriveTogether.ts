const AWAITED = "[data-screen] [data-awaited], [data-shown] [data-awaited]";

/**
 * Marks a screen as arriving until neither it nor the sidebar beside it awaits a first read, so that
 * they show at once, or until it is told to stop. Happens once: what loads later, such as in a dialog, shows as usual.
 */
export const arriveTogether = (screen: HTMLElement, shell: HTMLElement) => {
  const arrived = () => shell.querySelector(AWAITED) === null;
  // Hears of new content before it is painted.
  const arrivals = new MutationObserver(() => {
    if (arrived()) stop();
  });
  const stop = () => {
    arrivals.disconnect();
    delete screen.dataset["arriving"];
  };
  if (arrived()) stop();
  else {
    screen.dataset["arriving"] = "";
    arrivals.observe(shell, {
      childList: true,
      subtree: true,
      attributeFilter: ["data-awaited"],
    });
  }
  return stop;
};
