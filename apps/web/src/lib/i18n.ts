// Kliens-oldali i18n: a Base által beágyazott JSON-ból olvas (nincs szótár a bundle-ben).
import type { ClientKey, ClientStrings } from '../i18n/client';

interface I18nData {
  lang: 'hu' | 'en';
  locale: string;
  routes: Record<string, string>;
  s: ClientStrings;
}

const data: I18nData = JSON.parse(document.getElementById('i18n')?.textContent ?? '{}');

export const lang = data.lang ?? 'hu';
export const locale = data.locale ?? 'hu-HU';

/** Szöveg kulccsal, {nev} helyőrzők behelyettesítésével. */
export function t(key: ClientKey, vars: Record<string, string | number> = {}, count?: number): string {
  // 'egyes|többes' alak: count === 1 esetén az első (angolul '1 vehicle', '2 vehicles')
  const forms = (data.s?.[key] ?? key).split('|');
  const s = forms.length > 1 && count !== 1 ? forms[1] : forms[0];
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

/** Oldal-útvonal az aktuális nyelven (pl. route('line') → '/en/line/'). */
export const route = (key: string): string => data.routes?.[key] ?? '/';

const numFmt = new Intl.NumberFormat(locale);
export const fmtNum = (n: number): string => numFmt.format(n);

const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'YYYY-MM-DD' → magyarul változatlan, angolul '8 Dec 2026'. */
export function fmtDay(day: string): string {
  if (lang !== 'en' || !/^\d{4}-\d{2}-\d{2}/.test(day)) return day;
  return `${Number(day.slice(8, 10))} ${MONTHS_EN[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
}

/** ISO időbélyeg → magyarul 'MM-DD HH:MM', angolul '8 Dec 14:05'. */
export function fmtDayTime(iso: string): string {
  const hhmm = iso.slice(11, 16);
  if (lang !== 'en' || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return `${iso.slice(5, 10)} ${hhmm}`;
  return `${Number(iso.slice(8, 10))} ${MONTHS_EN[Number(iso.slice(5, 7)) - 1]} ${hhmm}`;
}

/** 'MM-DD HH' (órai kulcs) → angolul '8 Dec 14:00'. */
export function fmtMonthDayHour(s: string): string {
  const m = /^(\d{2})-(\d{2}) (\d{2})$/.exec(s);
  if (lang !== 'en' || !m) return s;
  return `${Number(m[2])} ${MONTHS_EN[Number(m[1]) - 1]} ${m[3]}:00`;
}

/** Másodperc → „N perc" (≥10 perc) vagy „N mp" / „N min", „N s". */
export const mpPerc = (mp: number): string =>
  mp >= 600 ? t('unitMin', { n: fmtNum(Math.round(mp / 60)) }) : t('unitSec', { n: fmtNum(mp) });
