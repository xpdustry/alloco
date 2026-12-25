import * as Crypto from "@alloco/core/crypto/Crypto.ts";

const LETTERS_AND_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A secret made up for a variable that says to generate one: `length` letters and digits. */
export const madeUpSecret = (length: number) => Crypto.randomText(LETTERS_AND_DIGITS, length);
