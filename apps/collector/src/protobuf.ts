/**
 * Minimalista protobuf wire-reader – csak amihez a collectornak köze van.
 *
 * A GTFS-RT FeedMessage fejléce:
 *   field 1 (FeedHeader, wire 2) -> benne field 3 (timestamp, varint)
 * Ez a 10 ms-os free-tier CPU-korlát miatt szándékosan allokáció-mentes,
 * csak a fejlécig olvas – a teljes decode a fázis 2 szeletelt parse-lánca.
 *
 * Számformátum: a BKK timestamp-jei (< 2^40) a JS number pontosságán belül vannak.
 */

const WIRETYPE_VARINT = 0;
const WIRETYPE_BLOB = 2;

/** LEB128 varint olvasás. Visszaadja: [érték, új pozíció]. */
export function readVarint(bytes: Uint8Array, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  let b: number;
  do {
    b = bytes[pos++];
    result += (b & 0x7f) * 2 ** shift;
    shift += 7;
  } while ((b & 0x80) !== 0 && pos < bytes.length);
  return [result, pos];
}

/** Egy mező tartalmának átugrása (wire-type alapján). Visszaadja az új pozíciót. */
function skipField(bytes: Uint8Array, pos: number, wireType: number): number {
  switch (wireType) {
    case WIRETYPE_VARINT: {
      const [, next] = readVarint(bytes, pos);
      return next;
    }
    case 1: // 64-bit
      return pos + 8;
    case WIRETYPE_BLOB: {
      const [len, next] = readVarint(bytes, pos);
      return next + len;
    }
    case 5: // 32-bit
      return pos + 4;
    default:
      throw new Error(`Ismeretlen wire-type: ${wireType}`);
  }
}

/** Kinyeri a feed_timestamp-et a FeedMessage-ből (mp), vagy null ha nem dekódolható. */
export function extractFeedTimestamp(payload: Uint8Array): number | null {
  try {
    let pos = 0;
    while (pos < payload.length) {
      const [tag, afterTag] = readVarint(payload, pos);
      pos = afterTag;
      const field = Math.floor(tag / 8); // >> 3
      const wire = tag & 7;
      if (field === 1 && wire === WIRETYPE_BLOB) {
        const [len, afterLen] = readVarint(payload, pos);
        const header = payload.subarray(afterLen, afterLen + len);
        let h = 0;
        while (h < header.length) {
          const [htag, hafterTag] = readVarint(header, h);
          h = hafterTag;
          const hfield = Math.floor(htag / 8);
          const hwire = htag & 7;
          if (hfield === 3 && hwire === WIRETYPE_VARINT) {
            const [ts] = readVarint(header, h);
            return ts;
          }
          h = skipField(header, h, hwire);
        }
        return null;
      }
      pos = skipField(payload, pos, wire);
    }
    return null;
  } catch {
    return null;
  }
}
