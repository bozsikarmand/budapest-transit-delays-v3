// Kliens-oldali (futásidőben renderelt) UI-szövegek nyelvenként.
// A Base layout az aktuális nyelv szótárát JSON-ként beágyazza az oldalba
// (<script type="application/json" id="i18n">), a kliens-szkriptek onnan olvassák
// (lib/i18n.ts) – így a JS-bundle nyelvfüggetlen, és nincs futásidejű kérés.
// Helyőrzők: {n}, {r}, {perc}, {status} …

const hu = {
  loading: 'betöltés…',
  apiDown: 'az API nem érhető el',
  loadError: 'betöltési hiba',
  error: 'hiba',
  noData: 'nincs adat',
  na: 'n.a.',
  unitMin: '{n} perc',
  unitSec: '{n} mp',
  axisSec: 'mp',
  count: '{n} db',
  vehiclesN: '{n} jármű',
  median: 'medián',
  // áttekintő
  worst: 'legkésőbb',
  worstOf: 'legkésőbb: {r}',
  best: 'legpontosabb',
  bestOf: 'legpontosabb: {r}',
  noAlerts: 'nincs aktív riasztás az elmúlt 24 órában',
  alertsDown: 'a riasztás-napló nem érhető el',
  // vonal / naptár / 3 nap
  minuteMedian: 'perces medián',
  todayMinute: 'ma (perces)',
  noStopObs: 'ehhez az órához nincs megálló-szintű megfigyelés',
  noDaily: 'még nincs kész napi levezetés',
  notEnoughDays: 'még nincs elég nap az adatbázisban',
  // térkép
  mapStatus: 'legutóbbi perc: {perc} UTC · {n} jármű',
  mapNone: 'nincs élő pozíció (a gyűjtő percenként frissíti)',
  unknown: 'ismeretlen',
  // adatminőség
  fetchLine: '{r}: <b>{n}</b> lekérdezés',
  noProbe: 'még nincs probe-mérés',
  noHourly: 'még nincs órai levezetés',
  probeNoKey: 'nincs kulcs',
  // asszisztens
  you: 'Te',
  assistant: 'Asszisztens',
  thinking: 'gondolkodik…',
  sentN: '{n} kérés elküldve ebben a munkamenetben',
  netError: 'Hálózati hiba – próbáld újra.',
  aiNotConfigured: 'Az AI-asszisztens nincs konfigurálva (hiányzik a GROQ_API_KEY titok).',
  aiIpLimit: 'Napi limit elérve (30 kérés/IP). Holnap újra!',
  aiGlobalLimit: 'A mai napi globális limit elfogyott.',
  aiBadMessages: 'Érvénytelen üzenetsor',
  aiBadJson: 'Hibás JSON',
  aiUpstreamError: 'Az AI szolgáltatás hibát adott (HTTP {status}).',
  aiUpstreamUnavailable: 'Az AI szolgáltatás nem érhető el.',
};

export type ClientStrings = typeof hu;
export type ClientKey = keyof ClientStrings;

const en: ClientStrings = {
  loading: 'loading…',
  apiDown: 'the API is unavailable',
  loadError: 'failed to load',
  error: 'error',
  noData: 'no data',
  na: 'n/a',
  unitMin: '{n} min',
  unitSec: '{n} s',
  axisSec: 's',
  count: '{n}',
  vehiclesN: '{n} vehicle|{n} vehicles',
  median: 'median',
  worst: 'most delayed',
  worstOf: 'most delayed: {r}',
  best: 'most punctual',
  bestOf: 'most punctual: {r}',
  noAlerts: 'no active alerts in the last 24 hours',
  alertsDown: 'the alert log is unavailable',
  minuteMedian: 'per-minute median',
  todayMinute: 'today (per minute)',
  noStopObs: 'no stop-level observations for this hour',
  noDaily: 'no daily summary yet',
  notEnoughDays: 'not enough days in the database yet',
  mapStatus: 'latest minute: {perc} UTC · {n} vehicle|latest minute: {perc} UTC · {n} vehicles',
  mapNone: 'no live positions (the collector updates them every minute)',
  unknown: 'unknown',
  fetchLine: '{r}: <b>{n}</b> requests',
  noProbe: 'no health checks yet',
  noHourly: 'no hourly summary yet',
  probeNoKey: 'no key',
  you: 'You',
  assistant: 'Assistant',
  thinking: 'thinking…',
  sentN: '{n} requests sent in this session',
  netError: 'Network error – please try again.',
  aiNotConfigured: 'The AI assistant is not configured (the GROQ_API_KEY secret is missing).',
  aiIpLimit: 'Daily limit reached (30 requests per IP). Try again tomorrow.',
  aiGlobalLimit: 'Today’s global limit has been used up.',
  aiBadMessages: 'Invalid message list',
  aiBadJson: 'Malformed JSON',
  aiUpstreamError: 'The AI service returned an error (HTTP {status}).',
  aiUpstreamUnavailable: 'The AI service is unavailable.',
};

export const CLIENT: Record<'hu' | 'en', ClientStrings> = { hu, en };
