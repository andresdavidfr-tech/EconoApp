/**
 * Conectores de fuentes oficiales (solo servidor).
 * Cada función devuelve valores ya validados; si una fuente cambia su formato o devuelve
 * algo fuera de rango, el valor se descarta (nunca se pisa un dato con uno dudoso).
 */

export interface LiveValue {
  id: string;        // id de la variable del monitor
  value: number;
  date: string;      // fecha real del dato (YYYY-MM-DD)
  tol?: number | null; // tolerancia relativa vs. valor actual (null = sin control)
  extra?: { compra?: number };
  history?: { date: string; value: number }[]; // serie real que reemplaza a la cargada a mano
  srcId?: number;    // id de la variable en la fuente (uso interno)
}

const UA = 'Mozilla/5.0 (compatible; EconoApp/1.0; +https://github.com/andresdavidfr-tech/EconoApp)';

export const normalize = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

async function getText(url: string, timeoutMs = 10000): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: '*/*', 'User-Agent': UA, 'Accept-Language': 'es-AR,es;q=0.9' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${new URL(url).host}`);
  return res.text();
}

async function getJson(url: string, timeoutMs = 10000): Promise<any> {
  return JSON.parse(await getText(url, timeoutMs));
}

const isIsoDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s);
const daysBetween = (a: string, b: string) =>
  Math.abs(Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / 86400000;

/* ----------------------------- INDEC ----------------------------- */
// API de Series de Tiempo (datos.gob.ar). Se piden valores crudos y se calcula la variación
// localmente, para no depender de cómo expresa la API los porcentajes.

export async function fetchSeries(id: string, last: number): Promise<{ date: string; value: number }[]> {
  const j = await getJson(`https://apis.datos.gob.ar/series/api/series/?ids=${id}&last=${last}&format=json`);
  const rows = j?.data;
  if (!Array.isArray(rows)) throw new Error(`INDEC ${id}: respuesta inesperada`);
  return rows
    .map((r: any[]) => ({ date: String(r[0]), value: Number(r[1]) }))
    .filter(r => isIsoDate(r.date) && Number.isFinite(r.value));
}

export function ipcMensual(rows: { date: string; value: number }[]): LiveValue | null {
  const hist: { date: string; value: number }[] = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    const gap = daysBetween(a.date, b.date);
    if (a.value < 1000 || b.value < 1000 || gap < 26 || gap > 35) continue; // no es el índice IPC mensual
    const pct = (b.value / a.value - 1) * 100;
    if (pct < -2 || pct > 25) continue;
    hist.push({ date: b.date.slice(0, 10), value: Number(pct.toFixed(1)) });
  }
  const last = hist[hist.length - 1];
  if (!last || last.date !== rows[rows.length - 1].date.slice(0, 10)) return null;
  return { id: 'ipc_inflacion_mensual', value: last.value, date: last.date, tol: null, history: hist.length >= 3 ? hist : undefined };
}

export function emaeInteranual(rows: { date: string; value: number }[]): LiveValue | null {
  const hist: { date: string; value: number }[] = [];
  for (let i = 12; i < rows.length; i++) {
    const a = rows[i - 12], b = rows[i];
    const gap = daysBetween(a.date, b.date);
    if (a.value < 50 || a.value > 1000 || gap < 330 || gap > 400) continue;
    const pct = (b.value / a.value - 1) * 100;
    if (pct < -30 || pct > 30) continue;
    hist.push({ date: b.date.slice(0, 10), value: Number(pct.toFixed(1)) });
  }
  const last = hist[hist.length - 1];
  if (!last || last.date !== rows[rows.length - 1].date.slice(0, 10)) return null;
  return { id: 'emae_actividad_indec', value: last.value, date: last.date, tol: null, history: hist.length >= 3 ? hist : undefined };
}

export async function fetchIndec(): Promise<LiveValue[]> {
  const settled = await Promise.allSettled([
    fetchSeries('148.3_INIVELNAL_DICI_M_26', 25).then(ipcMensual),
    fetchSeries('143.3_NO_PR_2004_A_21', 37).then(emaeInteranual),
  ]);
  const out = settled.flatMap(s => (s.status === 'fulfilled' && s.value ? [s.value] : []));
  if (out.length === 0) {
    const err = settled.find(s => s.status === 'rejected') as PromiseRejectedResult | undefined;
    throw err?.reason instanceof Error ? err.reason : new Error('INDEC: sin datos válidos');
  }
  return out;
}

/* ---------------------- RIPTE (Series de Tiempo) ---------------------- */
// El id de la serie se descubre con el buscador de la API (no se fija a mano) y se recuerda en memoria.

const seriesIdCache = new Map<string, string>();
const seriesTextCache = new Map<string, string>();
export const getSeriesText = (id: string) => seriesTextCache.get(id) ?? '';

export async function discoverSeries(query: string, accept: (text: string) => boolean, freq = 'P1M'): Promise<string> {
  const cached = seriesIdCache.get(`${query}|${freq}`);
  if (cached) return cached;
  const j = await getJson(`https://apis.datos.gob.ar/series/api/search/?q=${encodeURIComponent(query)}&limit=30`);
  const items: any[] = Array.isArray(j?.data) ? j.data : [];
  for (const it of items) {
    const f = it?.field;
    if (!f?.id) continue;
    if (freq && !String(f.frequency ?? '').includes(freq) && String(f.frequency ?? '')) continue; // solo la periodicidad pedida
    const text = normalize(`${f.title ?? ''} ${f.description ?? ''}`);
    if (accept(text)) {
      seriesIdCache.set(`${query}|${freq}`, String(f.id));
      seriesTextCache.set(String(f.id), text);
      return String(f.id);
    }
  }
  throw new Error(`Series de Tiempo: no se encontró una serie para "${query}"`);
}

export function ripteFromRows(rows: { date: string; value: number }[]): LiveValue | null {
  const valid = rows.filter(r => r.value > 100_000 && r.value < 100_000_000); // nivel en pesos, no índice
  const last = valid[valid.length - 1];
  if (!last || valid.length < 2) return null;
  return {
    id: 'ripte_salario_estable', value: Number(last.value.toFixed(2)), date: last.date.slice(0, 10), tol: null,
    history: valid.length >= 3 ? valid.map(r => ({ date: r.date.slice(0, 10), value: Number(r.value.toFixed(2)) })) : undefined
  };
}

export async function fetchRipte(): Promise<LiveValue[]> {
  const id = await discoverSeries('ripte', t =>
    (t.includes('ripte') || t.includes('remuneracion imponible promedio')) &&
    !/(indice|base|decreciente|variacion|var\.)/.test(t)
  );
  const v = ripteFromRows(await fetchSeries(id, 25));
  if (!v) throw new Error('RIPTE: la serie encontrada no tiene el formato esperado');
  return [v];
}

/* ------------------------------ BNA ------------------------------ */

const toNum = (s: string) => Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s);

export function parseBnaUsd(html: string): { compra: number; venta: number } | null {
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const m = /d[oó]lar\s+u\.?\s?s\.?\s?a\.?\s+\$?\s*([\d.]+(?:,\d+)?)\s+\$?\s*([\d.]+(?:,\d+)?)/i.exec(text);
  if (!m) return null;
  const compra = toNum(m[1]), venta = toNum(m[2]);
  if (!Number.isFinite(compra) || !Number.isFinite(venta) || compra <= 0 || venta < compra) return null;
  return { compra, venta };
}

export async function fetchBna(today: string): Promise<LiveValue[]> {
  const targets: [string, string][] = [
    ['https://www.bna.com.ar/Cotizador/Monedasv2', 'bna_dolar_billete'],
    ['https://www.bna.com.ar/Cotizador/Divisasv2', 'bna_dolar_divisa'],
  ];
  const settled = await Promise.allSettled(
    targets.map(async ([url, id]) => {
      const q = parseBnaUsd(await getText(url));
      if (!q) throw new Error(`BNA ${id}: formato no reconocido`);
      return { id, value: q.venta, date: today, tol: 0.15, extra: { compra: q.compra } } as LiveValue;
    })
  );
  const out = settled.flatMap(s => (s.status === 'fulfilled' ? [s.value] : []));
  if (out.length === 0) {
    const err = settled.find(s => s.status === 'rejected') as PromiseRejectedResult | undefined;
    throw err?.reason instanceof Error ? err.reason : new Error('BNA no disponible');
  }
  return out;
}

/* ------------------- INDEC: IPC con variación mensual e interanual ------------------- */

export interface IpcIndec {
  monthly: number;            // variación mensual % (del índice nivel general nacional)
  monthlyPrev?: number;
  yoy?: number;               // variación interanual %
  date: string;               // mes de referencia (YYYY-MM-DD, primer día del mes)
  history: { date: string; value: number }[];
}

/** Calcula mensual/interanual a partir del nivel del índice (series INDEC vía datos.gob.ar). */
export function ipcFromIndex(rows: { date: string; value: number }[]): IpcIndec | null {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const hist: { date: string; value: number }[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1], b = sorted[i];
    const gap = daysBetween(a.date, b.date);
    if (a.value < 100 || b.value < 100 || gap < 26 || gap > 35) continue;
    const pct = (b.value / a.value - 1) * 100;
    if (pct < -3 || pct > 40) continue;
    hist.push({ date: b.date.slice(0, 10), value: Number(pct.toFixed(1)) });
  }
  const lastRow = sorted[sorted.length - 1];
  const last = hist[hist.length - 1];
  if (!lastRow || !last || last.date !== lastRow.date.slice(0, 10)) return null;
  const yearAgoKey = `${Number(lastRow.date.slice(0, 4)) - 1}${lastRow.date.slice(4, 7)}`;
  const yearAgo = sorted.find(r => r.date.slice(0, 7).replace('-', '') === yearAgoKey.replace('-', ''));
  const yoy = yearAgo && yearAgo.value > 0 ? Number(((lastRow.value / yearAgo.value - 1) * 100).toFixed(1)) : undefined;
  return {
    monthly: last.value,
    monthlyPrev: hist.length >= 2 ? hist[hist.length - 2].value : undefined,
    yoy,
    date: last.date,
    history: hist.slice(-24),
  };
}

export async function fetchIpcIndec(): Promise<IpcIndec> {
  const rows = await fetchSeries('148.3_INIVELNAL_DICI_M_26', 40);
  const ipc = ipcFromIndex(rows);
  if (!ipc) throw new Error('INDEC IPC: serie sin dato mensual consistente');
  return ipc;
}

/* ------------- BCRA Régimen de Transparencia: plazos fijos ------------- */

export interface PlazoFijoBcra { entidad: string; codigo?: number; tna: number; fecha?: string }

/** TEA (%) → TNA (%) a 30 días. */
export const teaToTna30 = (teaPct: number) =>
  (Math.pow(1 + teaPct / 100, 30 / 365) - 1) * (365 / 30) * 100;

export function parsePlazosFijos(json: any): PlazoFijoBcra[] {
  const list: any[] = Array.isArray(json) ? json : Array.isArray(json?.results) ? json.results : [];
  const best = new Map<string, PlazoFijoBcra>();
  for (const r of list) {
    const name = String(r?.descripcionEntidad ?? r?.nombreCompleto ?? '').trim();
    const dias = Number(r?.plazoMinimoInvertirDias);
    let tea = Number(r?.tasaEfectivaAnualMinima);
    if (!name || !Number.isFinite(tea) || tea <= 0) continue;
    if (tea <= 3) tea *= 100; // viene como fracción
    if (!(dias >= 1 && dias <= 30)) continue;
    if (/uva|ajust|precancel|d[oó]lar|usd|cer\b/i.test(String(r?.denominacion ?? ''))) continue;
    const tna = teaToTna30(tea);
    if (!(tna >= 1 && tna <= 300)) continue;
    const prev = best.get(name);
    if (!prev || tna > prev.tna) {
      best.set(name, {
        entidad: name,
        codigo: Number.isFinite(Number(r?.codigoEntidad)) ? Number(r.codigoEntidad) : undefined,
        tna: Number(tna.toFixed(2)),
        fecha: isIsoDate(r?.fechaInformacion) ? String(r.fechaInformacion).slice(0, 10) : undefined,
      });
    }
  }
  return [...best.values()];
}

export async function fetchPlazosFijosBcra(): Promise<PlazoFijoBcra[]> {
  const json = await getJson('https://api.bcra.gob.ar/transparencia/v1.0/PlazosFijos', 12000);
  const out = parsePlazosFijos(json);
  if (out.length < 3) throw new Error('BCRA Transparencia: respuesta sin plazos fijos reconocibles');
  return out;
}

/* ---------------- Banco Central do Brasil (SGS) ---------------- */

export interface SgsPoint { date: string; value: number }

/** SGS devuelve fechas dd/MM/yyyy y valores como texto. */
export function parseSgs(json: any): SgsPoint[] {
  if (!Array.isArray(json)) return [];
  return json
    .map((r: any) => {
      const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(r?.data ?? ''));
      const value = Number(String(r?.valor ?? '').replace(',', '.'));
      return m && Number.isFinite(value) ? { date: `${m[3]}-${m[2]}-${m[1]}`, value } : null;
    })
    .filter((x): x is SgsPoint => !!x)
    .sort((a, b) => a.date.localeCompare(b.date));
}

export async function fetchSgs(code: number, last = 13): Promise<SgsPoint[]> {
  const pts = parseSgs(await getJson(`https://api.bcb.gov.br/dados/serie/bcdata.sgs.${code}/dados/ultimos/${last}?formato=json`));
  if (pts.length === 0) throw new Error(`BCB SGS ${code}: sin datos`);
  return pts;
}


/* ------------- INDEC / MECON vía Series de Tiempo: variables periódicas ------------- */

export interface PeriodicValue {
  value: number;
  date: string;               // período de referencia (YYYY-MM-DD)
  history: { date: string; value: number }[];
  seriesId: string;
}

const toPct = (x: number) => (x > 0 && x <= 1.2 ? x * 100 : x); // algunas series vienen como fracción

/** Nivel de una serie descubierta por texto, con la transformación indicada. */
export async function fetchPeriodic(opts: {
  query: string;
  accept: (text: string) => boolean;
  freq: 'P1M' | 'P3M' | 'P6M';
  last: number;
  min: number; max: number;
  fixedId?: string;
  transform?: (x: number) => number;
}): Promise<PeriodicValue> {
  const id = opts.fixedId ?? await discoverSeries(opts.query, opts.accept, opts.freq);
  const tf = opts.transform ?? ((x: number) => x);
  const rows = (await fetchSeries(id, opts.last))
    .map(r => ({ date: r.date.slice(0, 10), value: Number(tf(r.value).toFixed(2)) }))
    .filter(r => r.value >= opts.min && r.value <= opts.max)
    .sort((a, b) => a.date.localeCompare(b.date));
  const last = rows[rows.length - 1];
  if (!last) throw new Error(`Serie ${id}: sin valores dentro del rango esperado`);
  return { value: last.value, date: last.date, history: rows, seriesId: id };
}

export { toPct };

/** Variación mensual (%) a partir de un índice mensual (IPIM, etc.). */
export function monthlyPctFromIndex(rows: { date: string; value: number }[]): { value: number; date: string; history: { date: string; value: number }[] } | null {
  const r = ipcFromIndex(rows);
  return r ? { value: r.monthly, date: r.date, history: r.history } : null;
}
