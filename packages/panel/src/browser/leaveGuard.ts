import type { createHistoryRouter } from "./historyRouter.ts";

type Router = Pick<ReturnType<typeof createHistoryRouter>, "guarded" | "setBlocker" | "onDrop">;

type Ask = () => void;

interface Step {
  readonly go: () => void;
  readonly drop: () => void;
  readonly waived: ReadonlySet<Ask>;
  readonly asked: Ask | null;
}

/**
 * Holds a step away until every holder has let it go, asking one holder at a time. `settle` runs its
 * action after a moment, and starts over when called again before that.
 */
export const createLeaveGuard = (router: Router, settle: (action: () => void) => void) => {
  const holders = new Set<Ask>();
  let step: Step | null = null;
  let onDrop: (() => void) | null = null;
  let bracing = false;

  const stay = () => {
    const held = step;
    step = null;
    held?.drop();
  };
  router.onDrop(stay);

  const proceed = (held: Step) => {
    const next = [...holders].find((ask) => !held.waived.has(ask));
    if (next === undefined && bracing) {
      step = { ...held, asked: null };
      return;
    }
    if (next === undefined) {
      step = null;
      held.go();
      return;
    }
    step = { ...held, asked: next };
    next();
  };

  const begin = (go: () => void) => {
    stay();
    proceed({ go, drop: onDrop ?? (() => {}), waived: new Set(), asked: null });
  };

  const unbrace = () => {
    bracing = false;
    if (holders.size === 0) router.setBlocker(null);
    if (step !== null && step.asked === null) proceed(step);
  };

  return {
    isBraced: () => bracing,
    /** Holds a step for a moment: what was just typed may be about to add a holder. */
    brace: () => {
      if (!bracing) router.setBlocker(begin);
      bracing = true;
      settle(unbrace);
    },
    hold: (ask: Ask) => {
      const holder = () => ask();
      holders.add(holder);
      router.setBlocker(begin);
      return () => {
        holders.delete(holder);
        if (holders.size === 0 && !bracing) router.setBlocker(null);
        if (step?.asked === holder) proceed(step);
      };
    },
    release: () => {
      if (step === null || step.asked === null) return;
      proceed({ ...step, waived: new Set([...step.waived, step.asked]) });
    },
    stay,
    mayLeave: (answer: (leave: boolean) => void) => {
      onDrop = () => answer(false);
      router.guarded(() => answer(true));
      onDrop = null;
    },
  };
};
