const dateFormat = new Intl.DateTimeFormat("ro-RO", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Chisinau",
});

const relativeFormat = new Intl.RelativeTimeFormat("ro", { numeric: "auto" });

const dayFormat = new Intl.DateTimeFormat("ro-RO", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: "Europe/Chisinau",
});

const DAY_MS = 24 * 60 * 60 * 1000;

const dayParts = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "numeric",
  year: "numeric",
  timeZone: "Europe/Chisinau",
});

// The calendar day it is in Chisinau at that moment, counted from 1970.
export function chisinauDay(ms: number) {
  const p = Object.fromEntries(dayParts.formatToParts(ms).map((part) => [part.type, part.value]));
  return Math.round(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / DAY_MS);
}

// Fixed time zone so the server and the browser print the same thing.
export function formatDate(iso: string) {
  return dateFormat.format(new Date(iso));
}

export function formatDay(iso: string) {
  return dayFormat.format(new Date(iso));
}

// Romanian puts "de" after the number from 20 on, but not for 101 to 119, 201 to 219 and so on.
export function howMany(n: number, noun: string) {
  const rest = n % 100;
  return n >= 20 && (rest === 0 || rest >= 20) ? `${n} de ${noun}` : `${n} ${noun}`;
}

// Two letters for an avatar, from the part of the email before the @.
export function initials(email: string) {
  const letters = email.split("@")[0].replace(/[^\p{L}\p{N}]/gu, "");
  return (letters.slice(0, 2) || "?").toUpperCase();
}

// Short relative time for lists, and the full date once it is older than a week.
export function timeAgo(iso: string, now = Date.now()) {
  const at = new Date(iso).getTime();
  const minutes = Math.round((at - now) / 60000);
  if (minutes > -1) return "chiar acum";
  if (minutes > -60) return relativeFormat.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours > -24) return relativeFormat.format(hours, "hour");
  // "ieri" and "alaltăieri" are calendar days: at 23:00 a report from yesterday morning is 37 hours old
  const days = chisinauDay(at) - chisinauDay(now);
  if (days > -7) return relativeFormat.format(days, "day");
  return formatDate(iso);
}
