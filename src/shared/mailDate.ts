const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** The names of zones that RFC 5322 gives a meaning, in hours from UTC. */
const ZONES = new Map([
  ["", 0],
  ["z", 0],
  ["ut", 0],
  ["utc", 0],
  ["gmt", 0],
  ["edt", -4],
  ["est", -5],
  ["cdt", -5],
  ["cst", -6],
  ["mdt", -6],
  ["mst", -7],
  ["pdt", -7],
  ["pst", -8],
]);

/** The longest a date is without its comments, with room to spare. */
const MAX_DATE = 100;

const WEEKDAY =
  "(?:(?:mon|tue|tues|wed|wednes|thu|thur|thurs|fri|sat|satur|sun)(?:day)? ?,? ?)?";
const DAY = "(?<day>\\d\\d?)";
const MONTH = "(?<month>[a-z]{3,9})\\.?";
const YEAR = "(?<year>[1-9]\\d{3}|\\d\\d)";
const TIME =
  "(?<hour>\\d\\d?) ?: ?(?<minute>\\d\\d)(?: ?: ?(?<second>\\d\\d))?";
const ZONE =
  "(?: ?(?:(?:gmt|utc?) ?)?(?<offset>[+-]\\d\\d:?\\d\\d)| (?<zone>[a-z]{1,3})|(?=$| \\d{4}$))";
const FORMS = [
  // As RFC 5322 has it, the forms of old included.
  `${WEEKDAY}${DAY}[ -]${MONTH}[ -]${YEAR} ${TIME}${ZONE}`,
  // As `Date.prototype.toString` has it, and people in the United States.
  `${WEEKDAY}${MONTH} ${DAY},? ${YEAR} ${TIME}${ZONE}`,
  // As `date` and `ctime` have it.
  `${WEEKDAY}${MONTH} ${DAY} ${TIME}${ZONE} ${YEAR}`,
  // As `Date.prototype.toISOString` has it, which Resend uses.
  `(?<year>[1-9]\\d{3})-(?<month>\\d\\d)-${DAY}t${TIME}(?<fraction>\\.\\d{1,9})?(?:z|(?<offset>[+-]\\d\\d:?\\d\\d))`,
].map((form) => new RegExp(`^${form}$`));

/**
 * The text without its comments, which can stand in one another, each as a
 * space. Undefined when one never ends, unless the text was cut (`isCut`).
 */
function withoutComments(raw: string, isCut: boolean): string | undefined {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\") i++;
    else if (ch === "(") {
      if (depth++ === 0) parts.push(raw.slice(from, i));
    } else if (ch === ")" && depth > 0 && --depth === 0) from = i + 1;
  }
  if (depth === 0) parts.push(raw.slice(from));
  else if (!isCut) return undefined;
  return parts.join(" ");
}

/**
 * The moment that a `Date` header names, in epoch milliseconds, however it is
 * written: with comments, white space, a zone by name or by number, or in one
 * of the forms that mail programs use in place of the standard one. Without a
 * zone it counts as UTC, as in `Date.parse` on Convex.
 *
 * Undefined when it can't be read for certain: `Date.parse` finds a time in
 * `x 1` too, and takes the 31st of February for a day in March. The name of the
 * weekday isn't compared with the date. Takes linear time for any input.
 */
export function readDate(
  raw: string,
  { isCut = false } = {},
): number | undefined {
  const date = withoutComments(raw, isCut)
    ?.replace(/\s+/g, " ")
    .trim()
    // Resend puts it in quotes.
    .replace(/^"(.*)"$/, "$1")
    .toLowerCase();
  if (date === undefined || date.length > MAX_DATE) return undefined;
  for (const form of FORMS) {
    const found = form.exec(date)?.groups;
    if (found) return momentOf(found);
  }
  return undefined;
}

function momentOf(
  found: Record<string, string | undefined>,
): number | undefined {
  const { month = "", offset, zone = "", fraction = "." } = found;
  const [day, hour, minute, second] = (
    ["day", "hour", "minute", "second"] as const
  ).map((k) => Number(found[k] ?? 0)) as [number, number, number, number];
  let year = Number(found.year);
  if (year < 100) year += year < 50 ? 2000 : 1900;
  const at = /^\d/.test(month)
    ? Number(month) - 1
    : MONTHS.findIndex((m) => m.startsWith(month));
  const [, sign, hours, minutes] =
    /^([+-])(\d\d):?(\d\d)$/.exec(offset ?? "") ?? [];
  const ahead =
    sign === undefined
      ? (ZONES.get(zone) ?? Number.NaN) * 60
      : Number(`${sign}1`) * (Number(hours) * 60 + Number(minutes));
  if (
    Number.isNaN(ahead) ||
    Number(hours ?? 0) > 23 ||
    Number(minutes ?? 0) > 59 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    at < 0 ||
    // The 31st of February would be a day in March.
    new Date(Date.UTC(year, at, day)).getUTCMonth() !== at
  ) {
    return undefined;
  }
  const milliseconds = Number(fraction.slice(1, 4).padEnd(3, "0"));
  return (
    Date.UTC(year, at, day, hour, minute, second, milliseconds) - ahead * 60_000
  );
}
