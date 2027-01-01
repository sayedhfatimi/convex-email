/** What a header says can be as long as a mail. */
const MAX_TYPE = 255;
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const STORABLE = new RegExp(
  `^${TOKEN}/${TOKEN}(?:; *${TOKEN}=(?:${TOKEN}|"[ !#-[\\]-~]+"))*$`,
);

/**
 * The type to store a file with: `type`, or "" where that isn't written as one.
 * Convex refuses to store a file whose type it can't read, such as `pdf` or
 * `image/png x`, and mail has such types. A bit stricter than Convex is.
 */
export const storableType = (type: string): string =>
  type.length <= MAX_TYPE && STORABLE.test(type) ? type : "";
