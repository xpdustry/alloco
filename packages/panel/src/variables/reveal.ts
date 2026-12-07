/** Holds one secret's plaintext in local memory only; releasing increments a generation counter to discard in-flight reveal responses. */

const COPIED_MS = 1200;

type Busy = "reveal" | "copy" | null;

interface RevealSnapshot {
  readonly shown: string | null;
  readonly busy: Busy;
  readonly copied: boolean;
}

const HIDDEN: RevealSnapshot = { shown: null, busy: null, copied: false };

export class SecretReveal {
  readonly #open: () => Promise<string | null>;
  readonly #copy: (text: string, onCopied: () => void) => Promise<void>;
  readonly #listeners = new Set<() => void>();
  #snapshot = HIDDEN;
  #generation = 0;

  constructor(
    open: () => Promise<string | null>,
    copy: (text: string, onCopied: () => void) => Promise<void>,
  ) {
    this.#open = open;
    this.#copy = copy;
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = () => this.#snapshot;

  readonly release = () => {
    this.#generation += 1;
    this.#set(HIDDEN);
  };

  readonly toggle = async () => {
    if (this.#snapshot.shown !== null) {
      this.#set({ ...this.#snapshot, shown: null });
      return;
    }
    const generation = this.#generation;
    const text = await this.#reveal("reveal");
    if (text !== null && generation === this.#generation)
      this.#set({ ...this.#snapshot, shown: text });
  };

  readonly copyOut = async () => {
    const generation = this.#generation;
    const text = this.#snapshot.shown ?? (await this.#reveal("copy"));
    if (text === null || generation !== this.#generation) return;
    await this.#copy(text, () => {
      if (generation !== this.#generation) return;
      this.#set({ ...this.#snapshot, copied: true });
      setTimeout(() => {
        if (generation === this.#generation) this.#set({ ...this.#snapshot, copied: false });
      }, COPIED_MS);
    });
  };

  async #reveal(why: Exclude<Busy, null>) {
    const generation = this.#generation;
    this.#set({ ...this.#snapshot, busy: why });
    const text = await this.#open();
    if (generation !== this.#generation) return null;
    this.#set({ ...this.#snapshot, busy: null });
    return text;
  }

  #set(snapshot: RevealSnapshot) {
    this.#snapshot = snapshot;
    for (const notify of this.#listeners) notify();
  }
}
