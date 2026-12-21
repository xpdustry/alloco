import { createContext } from "react";

/**
 * Set while a phone shows an open file as a screen of its own, with the header to itself. `null` on
 * the desktop, and while the tree lies over the file.
 */
export const FileScreen = createContext<{ readonly onTree: () => void } | null>(null);
