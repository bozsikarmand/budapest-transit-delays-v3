// ---------------------------------------------------------------------------
// AI-asszisztens: Groq proxy per-IP + globális napi limittel (KV-számlálók).
// A v2 AiController portja – a Groq kulcs sosem megy a kliensre.
// ---------------------------------------------------------------------------

import type { Env } from './env';
import { dayOf } from './multiplexer';
import { loadRoutes } from './staticData';

const AI_IP_NAPI_LIMIT = 30;
const AI_GLOBAL_NAPI_LIMIT = 2000;
const AI_MODEL = 'openai/gpt-oss-120b';

export async function apiAi(request: Request, env: Env): Promise<Response> {
  if (!env.GROQ_API_KEY) {
    return Response.json(
      { error: 'Az AI-asszisztens nincs konfigurálva (hiányzik a GROQ_API_KEY titok).', code: 'not_configured' },
      { status: 503 },
    );
  }

  const today = dayOf(new Date());
  const ip = request.headers.get('cf-connecting-ip') ?? 'ismeretlen';

  // Per-IP + globális napi cap (a Groq free közös kvótájának védelmében)
  const ipKey = `ai:${today}:${ip}`;
  const gKey = `ai:global:${today}`;
  const [ipN, gN] = await Promise.all([env.META.get(ipKey), env.META.get(gKey)]);
  if (Number(ipN ?? '0') >= AI_IP_NAPI_LIMIT) {
    return Response.json({ error: 'Napi limit elérve (30 kérés/IP). Holnap újra!', code: 'ip_limit' }, { status: 429 });
  }
  if (Number(gN ?? '0') >= AI_GLOBAL_NAPI_LIMIT) {
    return Response.json({ error: 'A mai napi globális limit elfogyott.', code: 'global_limit' }, { status: 429 });
  }

  // A hibaüzenetek magyarok; a `code` mezőből a kliens a saját nyelvén ír szöveget.
  let uzenetek: Array<{ role: string; content: string }>;
  let angol = false;
  try {
    const body = (await request.json()) as { messages?: Array<{ role: string; content: string }>; lang?: string };
    angol = body.lang === 'en';
    uzenetek = (body.messages ?? []).slice(-20);
    if (uzenetek.length === 0 || uzenetek.some((m) => typeof m.content !== 'string' || m.content.length > 4000)) {
      return Response.json({ error: 'Érvénytelen üzenetsor', code: 'bad_messages' }, { status: 400 });
    }
  } catch {
    return Response.json({ error: 'Hibás JSON', code: 'bad_json' }, { status: 400 });
  }

  // Kompakt kontextus a rendszerprompthoz (1 D1-sor + routes.json KV-cache)
  let kontextus = '';
  try {
    const [perc, routes] = await Promise.all([
      env.DB.prepare(`SELECT minute_key, lines_json FROM minute_compact ORDER BY minute_key DESC LIMIT 1`).first<{ minute_key: string; lines_json: string }>(),
      loadRoutes(env),
    ]);
    if (perc) {
      const parsed = JSON.parse(perc.lines_json) as {
        lines: Record<string, { n: number; med: number; p90: number; late: number }>;
      };
      const top = Object.entries(parsed.lines)
        .filter(([, s]) => s.n > 0)
        .map(([r, s]) => ({ r, ...s, nev: routes?.[r]?.short ?? r }))
        .sort((a, b) => b.med - a.med)
        .slice(0, 12);
      kontextus = `Aktuális perc (${perc.minute_key} UTC) legkésőbb lévő viszonylatai (jelzés: medián mp, p90 mp, minta): ` +
        top.map((t) => `${t.nev}: ${t.med}/${t.p90}/${t.n}`).join('; ');
    }
  } catch {
    // kontextus nélkül is megy
  }

  const rendszermondat =
    `Te a ${angol ? 'Budapest Transit Delays' : 'Késésfigyelő'} v3, egy budapesti közlekedési késésfigyelő ${angol ? 'angol' : 'magyar'} nyelvű asszisztense vagy. ` +
    'A BKK GTFS-RT adatai alapján válaszolsz tömör, segítőkész stílusban. ' +
    (kontextus ? kontextus + '. ' : '') +
    'Ha nincs elég adatod, azt őszintén jelzed.' +
    // Az angol felületről érkező kérdésekre angolul (brit helyesírással) válaszol.
    (angol ? ' Always answer in English (British spelling), whatever language the context is in.' : '');

  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: AI_MODEL,
        temperature: 0.3,
        max_tokens: 800,
        messages: [{ role: 'system', content: rendszermondat }, ...uzenetek],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) {
      return Response.json({ error: `Az AI szolgáltatás hibát adott (HTTP ${r.status}).`, code: 'upstream_error', status: r.status }, { status: 502 });
    }
    const data = (await r.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const valasz = data.choices?.[0]?.message?.content ?? '';

    // sikeres válasz után: számlálók növelése
    await env.META.put(ipKey, String(Number(ipN ?? '0') + 1), { expirationTtl: 40 * 24 * 3600 });
    await env.META.put(gKey, String(Number(gN ?? '0') + 1), { expirationTtl: 40 * 24 * 3600 });

    return Response.json({ reply: valasz });
  } catch (e) {
    return Response.json(
      { error: `Az AI szolgáltatás nem érhető el (${e instanceof Error ? e.name : 'hiba'}).`, code: 'upstream_unavailable' },
      { status: 502 },
    );
  }
}

/** Riasztás-napló az elmúlt 24 órából (a percdoboz helyett – DUPLICATE percekből is látszanak). */
export async function apiAlertsBody(env: Env): Promise<unknown> {
  const ma = dayOf(new Date());
  const tegnapDt = new Date(Date.now() - 24 * 3600 * 1000);
  const tegnap = dayOf(tegnapDt);
  const rows = await env.DB.prepare(
    `SELECT day, seen_at, routes, header FROM alert_log
     WHERE day IN (?, ?) ORDER BY id DESC LIMIT 50`,
  ).bind(ma, tegnap).all<{ day: string; seen_at: string; routes: string | null; header: string }>();
  return (rows.results ?? []).map((r) => ({
    ...r,
    // a régi sorokban ismétlődhet a vonal (lásd decodeAlert)
    routes: r.routes ? [...new Set(JSON.parse(r.routes) as string[])] : [],
  }));
}
