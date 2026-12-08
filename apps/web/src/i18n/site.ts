// Kétnyelvű oldal (hu + en) közös, build-idejű adatai: útvonalak, navigáció,
// lábléc. Csak .astro frontmatterből importáljuk, így nem kerül kliens-bundle-be.
// A magyar oldalak a régi URL-eken maradnak, az angolok az /en/ alatt, angol sluggal.

export type Lang = 'hu' | 'en';
export const LANGS: Lang[] = ['hu', 'en'];

export type PageKey =
  | 'overview'
  | 'line'
  | 'map'
  | 'analysis'
  | 'compare'
  | 'calendar'
  | 'quality'
  | 'threeDays'
  | 'assistant'
  | 'features'
  | 'methodology';

/** Oldalkulcs → nyelvenkénti útvonal (záró perjellel, ahogy az assets kiszolgálja). */
export const ROUTES: Record<PageKey, Record<Lang, string>> = {
  overview: { hu: '/', en: '/en/' },
  line: { hu: '/vonal/', en: '/en/line/' },
  map: { hu: '/terkep/', en: '/en/map/' },
  analysis: { hu: '/elemzes/', en: '/en/analysis/' },
  compare: { hu: '/osszehasonlitas/', en: '/en/compare/' },
  calendar: { hu: '/naptar/', en: '/en/calendar/' },
  quality: { hu: '/adatminoseg/', en: '/en/data-quality/' },
  threeDays: { hu: '/haromnap/', en: '/en/three-days/' },
  assistant: { hu: '/asszisztens/', en: '/en/assistant/' },
  features: { hu: '/funkciok/', en: '/en/features/' },
  methodology: { hu: '/modszertan/', en: '/en/methodology/' },
};

export const NAV: Array<{ key: PageKey; icon: string; label: Record<Lang, string> }> = [
  { key: 'overview', icon: '⌂', label: { hu: 'Áttekintő', en: 'Overview' } },
  { key: 'line', icon: '𝌆', label: { hu: 'Vonal részletesen', en: 'Line details' } },
  { key: 'map', icon: '◎', label: { hu: 'Térkép', en: 'Map' } },
  { key: 'analysis', icon: '∿', label: { hu: 'Elemzés', en: 'Analysis' } },
  { key: 'compare', icon: '⇄', label: { hu: 'Összehasonlítás', en: 'Compare' } },
  { key: 'calendar', icon: '▦', label: { hu: 'Naptár', en: 'Calendar' } },
  { key: 'quality', icon: '✓', label: { hu: 'Adatminőség', en: 'Data quality' } },
  { key: 'threeDays', icon: '≋', label: { hu: '3 nap egyben', en: '3 days at once' } },
  { key: 'assistant', icon: '✦', label: { hu: 'AI-asszisztens', en: 'AI assistant' } },
  { key: 'features', icon: '⚙', label: { hu: 'Funkciók', en: 'Features' } },
  { key: 'methodology', icon: '✎', label: { hu: 'Módszertan (MDX)', en: 'Methodology (MDX)' } },
];

export const SITE = {
  hu: {
    brand: 'Késésfigyelő',
    descriptor: '',
    titleSuffix: 'Késésfigyelő v3',
    description:
      'Budapesti közösségi közlekedés késésfigyelője – percenként friss adatok a BKK GTFS-RT feedjeiből, a Cloudflare free tieren.',
    footer: ['Adat: BKK OpenData (CC BY 4.0)', 'Percenként gyűjtve · Cloudflare free tier'],
    switchLabel: 'English',
    switchTitle: 'Angol nyelvű változat',
  },
  en: {
    brand: 'Késésfigyelő',
    descriptor: 'Budapest transit delays',
    titleSuffix: 'Késésfigyelő – Budapest transit delays',
    description:
      'Budapest public transport delay tracker – data refreshed every minute from the BKK GTFS-RT feeds, running on the Cloudflare free tier.',
    footer: ['Data: BKK OpenData (CC BY 4.0)', 'Collected every minute · Cloudflare free tier'],
    switchLabel: 'Magyar',
    switchTitle: 'Hungarian version',
  },
} as const;

/** Intl-locale a szám- és dátumformázáshoz. */
export const LOCALE: Record<Lang, string> = { hu: 'hu-HU', en: 'en-GB' };
