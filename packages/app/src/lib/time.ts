import i18n, { currentLocale, type AppLocale } from "../i18n";

const relativeTimeFormats = new Map<string, Intl.RelativeTimeFormat>();
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const timeMediumFormats = new Map<string, Intl.DateTimeFormat>();

function getRelativeTimeFormat(locale: AppLocale): Intl.RelativeTimeFormat {
  let formatter = relativeTimeFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeTimeFormats.set(locale, formatter);
  }
  return formatter;
}

function getDateTimeFormat(locale: AppLocale): Intl.DateTimeFormat {
  let formatter = dateTimeFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    dateTimeFormats.set(locale, formatter);
  }
  return formatter;
}

function getDateFormat(locale: AppLocale): Intl.DateTimeFormat {
  let formatter = dateFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
    dateFormats.set(locale, formatter);
  }
  return formatter;
}

function getTimeMediumFormat(locale: AppLocale): Intl.DateTimeFormat {
  let formatter = timeMediumFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { timeStyle: "medium" });
    timeMediumFormats.set(locale, formatter);
  }
  return formatter;
}

export function formatRelative(
  value: string | null,
  now = new Date(),
  locale: AppLocale = currentLocale(),
): string {
  if (!value) return i18n.t("time.noActivity", { lng: locale });
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return i18n.t("time.unknown", { lng: locale });
  }
  const relativeTime = getRelativeTimeFormat(locale);
  const seconds = Math.round((timestamp - now.getTime()) / 1_000);
  const absolute = Math.abs(seconds);
  if (absolute < 60) return relativeTime.format(seconds, "second");
  if (absolute < 3_600) {
    return relativeTime.format(Math.round(seconds / 60), "minute");
  }
  if (absolute < 86_400) {
    return relativeTime.format(Math.round(seconds / 3_600), "hour");
  }
  return relativeTime.format(Math.round(seconds / 86_400), "day");
}

export function formatDateTime(
  value: string | null,
  locale: AppLocale = currentLocale(),
): string {
  if (!value) return i18n.t("time.unknown", { lng: locale });
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    return i18n.t("time.unknown", { lng: locale });
  }
  return getDateTimeFormat(locale).format(date);
}

export function formatDate(
  value: string | null,
  locale: AppLocale = currentLocale(),
): string {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime())
    ? getDateFormat(locale).format(date)
    : i18n.t("time.unknown", { lng: locale });
}

export function formatTimeMedium(
  value: string,
  locale: AppLocale = currentLocale(),
): string {
  return getTimeMediumFormat(locale).format(new Date(value));
}
