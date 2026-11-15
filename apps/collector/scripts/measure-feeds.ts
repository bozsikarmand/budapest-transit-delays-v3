/**
 * Feed-mérő szkript (fázis 1 deliverable: CPU-reális adatok a parse-tervhez).
 *
 * Mit csinál:
 *  1. letölti a 3 GTFS-RT feedet a BKK API-kulccsal (BKK_API_KEY env/.dev.vars);
 *  2. elmenti őket a samples/ mappa alá (gitignore-olva) offline fejlesztéshez;
 *  3. megméri: méret, fejléc-kinyerés ideje, teljes top-szintű bejárás ideje –
 *     ez utóbbi ad alsó becslést a fázis 2 parse-lánc szeletméretéhez.
 *
 * Futtatás:  npm run measure   (a repo gyökeréből)
 */

import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEED_URLS, RT_FEEDS } from '../src/feeds';
import { extractFeedTimestamp, readVarint } from '../src/protobuf';

const here = dirname(fileURLToPath(import.meta.url));
const samplesDir = join(here, '..', '..', '..', 'samples');
mkdirSync(samplesDir, { recursive: true });

// .dev.vars betöltése (wrangler dev mellett úgyis ott van a kulcs)
const devVars = join(here, '..', '.dev.vars');
if (existsSync(devVars)) {
  for (const line of readFileSync(devVars, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

const apiKey = process.env.BKK_API_KEY;
if (!apiKey) {
  console.error('Hiányzik a BKK_API_KEY (export BKK_API_KEY=... vagy .dev.vars).');
  process.exit(1);
}

/** Teljes top-szintű bejárás: minden mező tagjét olvassuk, blobokat számolunk. */
function scanTopLevel(payload: Uint8Array): { fields: number; entities: number } {
  let pos = 0;
  let fields = 0;
  let entities = 0;
  while (pos < payload.length) {
    const [tag, afterTag] = readVarint(payload, pos);
    pos = afterTag;
    const wire = tag & 7;
    const field = Math.floor(tag / 8);
    fields++;
    if (wire === 0) {
      const [, next] = readVarint(payload, pos);
      pos = next;
    } else if (wire === 2) {
      const [len, next] = readVarint(payload, pos);
      pos = next + len;
      if (field === 2) entities++; // FeedEntity-k
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      throw new Error(`ismeretlen wire-type: ${wire}`);
    }
  }
  return { fields, entities };
}

function timeIt(fn: () => void, iterations: number): number {
  // Bemelegítés JIT-nek
  fn();
  const start = performance.now();
  for (let i = 0; i < iterations; i++) fn();
  return (performance.now() - start) / iterations;
}

const summary: Array<Record<string, unknown>> = [];

for (const feed of RT_FEEDS) {
  const url = `${FEED_URLS[feed]}?key=${encodeURIComponent(apiKey)}`;
  process.stdout.write(`↳ ${feed} letöltése… `);

  const started = performance.now();
  const response = await fetch(url, { headers: { Accept: '*/*' } });
  const wallMs = performance.now() - started;

  if (response.status !== 200) {
    console.log(`HTTP ${response.status} – kihagyva`);
    summary.push({ feed, http_status: response.status });
    continue;
  }

  const payload = new Uint8Array(await response.arrayBuffer());
  const feedTs = extractFeedTimestamp(payload);

  const samplePath = join(samplesDir, `${feed.toLowerCase()}.pb`);
  writeFileSync(samplePath, payload);

  const headerMs = timeIt(() => extractFeedTimestamp(payload), 50);
  const scanMs = timeIt(() => scanTopLevel(payload), 20);

  const row = {
    feed,
    bytes: payload.length,
    mb: +(payload.length / 1_048_576).toFixed(2),
    feed_timestamp: feedTs,
    wall_ms: Math.round(wallMs),
    header_extract_ms: +headerMs.toFixed(3),
    top_scan_ms: +scanMs.toFixed(2),
    entities: scanTopLevel(payload).entities,
    mb_per_cpu_s: +((payload.length / 1_048_576) / (scanMs / 1000)).toFixed(1),
  };
  summary.push(row);
  console.log(`${row.mb} MB, ${row.entities} entitás, top-scan ${row.top_scan_ms} ms`);
}

console.log('\n=== Összefoglaló (fázis 2 szeletméretezéshez) ===');
console.table(summary);
console.log(
  `\nFree-tier CPU-limit: 10 ms/invocation → a teljes parse-többlet ` +
    `(mezõdekódolás, allokáció) a top-scan időn felül jön; ` +
    `a szeletelési küszöbt ehhez képest ~2-4 ms/invocation.`,
);
