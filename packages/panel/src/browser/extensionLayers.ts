/**
 * Password managers and other extensions draw their menus in elements they add beside `#root`,
 * often in the top layer above an open dialog. effect/ui's modal dialogs block presses and focus
 * outside themselves and make a hovered outside element `inert`, except in live regions. A live
 * region that is `off` announces nothing, so marking those elements as one keeps their menus usable.
 */
const PAGE = new Set(["head", "body", "script", "style", "link", "template", "noscript"]);

export const keepExtensionsUsable = (root: HTMLElement) => {
  const { documentElement, body } = root.ownerDocument;
  const mark = () => {
    for (const parent of [documentElement, body]) {
      for (const child of Array.from(parent.children)) {
        if (child !== root && !PAGE.has(child.localName) && !child.hasAttribute("aria-live")) {
          child.setAttribute("aria-live", "off");
        }
      }
    }
  };
  mark();
  const observer = new MutationObserver(mark);
  observer.observe(documentElement, { childList: true });
  observer.observe(body, { childList: true });
};
