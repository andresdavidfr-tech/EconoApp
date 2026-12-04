import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { ARGENTINA_ECONOMIC_VARIABLES, ECONOMIC_TOPICS } from "./src/data";
import { BRAZIL_ECONOMIC_VARIABLES, BRAZIL_ECONOMIC_TOPICS } from "./src/brazilData";
import { syncVariablesToCurrentDate, getArgentinaTodayDate } from "./src/dailySync";
import { EconomicVariable } from "./src/types";
import { fetchBna, fetchIpcIndec, fetchPlazosFijosBcra, fetchSgs, fetchSeries, fetchRipte, fetchPeriodic, getSeriesText, toPct, emaeInteranual, monthlyPctFromIndex, type PeriodicValue } from "./src/liveSources";
import { isRateOrPercentageUnit } from "./src/dailySync";
import { computeBankRates, computeBrazilBankRates, updateActiveBankRate } from "./src/fixedTermData";
import { getDailyNewsBriefing, DailyBriefing } from "./src/dailyNews";
import { runTripleCheckValidation, TripleCheckReport } from "./src/newsValidation";

const PORT = Number(process.env.PORT) || 3000;

// Memory store for economic variables to persist updates in memory during runtime sessions
let variablesStore: EconomicVariable[] = [...ARGENTINA_ECONOMIC_VARIABLES];
let lastSyncTimestamp = new Date().toISOString();

// --- Control de frecuencia: cada fuente se consulta como máximo una vez por intervalo, aunque lleguen muchas visitas ---
const syncGate = new Map<string, { last: number; promise: Promise<void> | null }>();
function gated(name: string, ttlMs: number, fn: () => Promise<unknown>, force = false): Promise<void> {
  const g = syncGate.get(name) ?? { last: 0, promise: null };
  syncGate.set(name, g);
  if (g.promise) return g.promise; // ya hay una consulta en curso: se espera esa misma
  if (!force && Date.now() - g.last < ttlMs) return Promise.resolve();
  g.last = Date.now();
  g.promise = fn().then(() => {}, () => {}).finally(() => { g.promise = null; });
  return g.promise;
}

// Marca cuándo una fuente oficial actualizó una variable, para que un proveedor de respaldo no la pise
const officialFreshAt: Record<string, number> = {};
function isOfficialFresh(id: string, ms = 20 * 60 * 1000): boolean {
  return Date.now() - (officialFreshAt[id] || 0) < ms;
}

function arDateOf(iso: string | undefined, fallback: string): string {
  if (!iso) return fallback;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return fallback;
  const d = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(t));
  return d > fallback ? fallback : d;
}

/**
 * Aplica la actualización de una cotización de mercado sincronizando el valor actual con su serie histórica
 */
function applyVariableRateUpdate(
  v: EconomicVariable,
  venta: number,
  compra: number,
  today: string,
  description: string
) {
  v.value = venta;
  v.live = true;
  v.fetchedAt = new Date().toISOString();
  v.lastUpdated = today;
  v.description = description;

  if (Array.isArray(v.history) && v.history.length > 0) {
    const lastIdx = v.history.length - 1;
    if (v.history[lastIdx].date === today) {
      v.history[lastIdx].value = venta;
    } else {
      v.history.push({ date: today, value: venta });
    }
  } else {
    v.history = [{ date: today, value: venta }];
  }

  if (v.history.length >= 2) {
    const prev = v.history[v.history.length - 2].value;
    v.prevPublishedValue = prev;
    v.change = Number((venta - prev).toFixed(2));
    v.changePercent = prev !== 0 ? Number(((v.change / prev) * 100).toFixed(2)) : 0;
    v.comparisonLabel = 'vs. rueda anterior (24h)';
  }
}

const BANK_NAME_TO_ID: Record<string, string> = {
  "BANCO DE LA NACION ARGENTINA": "banco_nacion",
  "BANCO DE GALICIA Y BUENOS AIRES S.A.": "banco_galicia",
  "BANCO BBVA ARGENTINA S.A.": "banco_bbva",
  "BANCO SANTANDER ARGENTINA S.A.": "banco_santander",
  "BANCO DE LA PROVINCIA DE BUENOS AIRES": "banco_provincia",
  "BANCO MACRO S.A.": "banco_macro",
  "INDUSTRIAL AND COMMERCIAL BANK OF CHINA (ARGENTINA) S.A.U.": "banco_icbc",
  "BANCO DE LA CIUDAD DE BUENOS AIRES": "banco_ciudad",
  "BANCO PATAGONIA S.A.": "banco_patagonia",
  "BANCO CREDICOOP COOPERATIVO LIMITADO": "banco_credicoop",
  "BANCO BICA S.A.": "banco_bica",
  "BANCO CMF S.A.": "banco_cmf",
  "BANCO HIPOTECARIO S.A.": "banco_hipotecario",
  "BANCO VOII S.A.": "banco_voii",
  "BANCO DEL SOL S.A.": "banco_del_sol",
  "BANCO MERIDIAN S.A.": "banco_meridian"
};

/** Dólar tarjeta = minorista BNA (billete) × 1,30. Se recalcula tras cualquier actualización del BNA o de DolarApi. */
function recomputeTarjeta() {
  const bnaVar = variablesStore.find(x => x.id === "bna_dolar_billete");
  const tarjetaVar = variablesStore.find(x => x.id === "dolar_tarjeta");
  if (!bnaVar || !tarjetaVar) return;
  const expectedVenta = Number((bnaVar.value * 1.30).toFixed(2));
  const prevBna = bnaVar.prevPublishedValue || (bnaVar.value - bnaVar.change);
  const expectedPrev = Number((prevBna * 1.30).toFixed(2));
  tarjetaVar.value = expectedVenta;
  tarjetaVar.prevPublishedValue = expectedPrev;
  tarjetaVar.change = Number((expectedVenta - expectedPrev).toFixed(2));
  tarjetaVar.changePercent = bnaVar.changePercent;
  tarjetaVar.lastUpdated = bnaVar.lastUpdated;
  tarjetaVar.live = bnaVar.live;
  tarjetaVar.fetchedAt = bnaVar.fetchedAt;
  tarjetaVar.comparisonLabel = bnaVar.comparisonLabel;
  tarjetaVar.description = `Tipo de cambio para consumos en moneda extranjera con tarjeta en el exterior (alícuota 30% sobre minorista BNA: $${bnaVar.value.toFixed(2)} × 1,30 = $${expectedVenta.toFixed(2)}).`;
}

/**
 * Relevamiento en tiempo real de la inflación de Argentina mediante API pública (INDEC)
 */
async function syncExternalInflation() {
  // Fuente directa: INDEC (serie del índice IPC nacional vía API de Series de Tiempo de datos.gob.ar)
  try {
    const ipc = await fetchIpcIndec();
    const v = variablesStore.find(x => x.id === "ipc_inflacion_mensual");
    if (v) {
      v.value = ipc.monthly;
      v.live = true;
      v.fetchedAt = new Date().toISOString();
      v.lastUpdated = ipc.date;
      v.source = "INDEC";
      v.sourceUrl = "https://www.indec.gob.ar/indec/web/Nivel4-Tema-3-5-31";
      if (ipc.monthlyPrev !== undefined) {
        v.prevPublishedValue = ipc.monthlyPrev;
        v.change = Number((ipc.monthly - ipc.monthlyPrev).toFixed(2));
        v.changePercent = v.change;
        v.changeUnit = 'p.p.';
      }
      v.history = ipc.history;
      const ia = ipc.yoy !== undefined ? `${ipc.yoy.toLocaleString('es-AR')}%` : "s/d";
      v.description = `Variación mensual del IPC nacional (nivel general) calculada sobre el índice oficial del INDEC (${ipc.monthly.toLocaleString('es-AR')}% mensual, interanual: ${ia}).`;
      officialFreshAt["ipc_inflacion_mensual"] = Date.now();
      console.log(`[Sync INDEC] IPC ${ipc.monthly}% mensual (${ia} i.a.), mes de referencia ${ipc.date}`);
      return;
    }
  } catch (err) {
    console.warn("[Sync INDEC] IPC directo no disponible, se conserva el último valor oficial:", (err as Error).message);
  }
}

/**
 * Relevamiento en tiempo real de tasas de plazo fijo de bancos informadas al BCRA
 */
async function syncExternalPlazoFijoRates() {
  // Fuente directa: BCRA, Régimen de Transparencia (tasas informadas por las entidades; TEA → TNA a 30 días)
  try {
    const rows = await fetchPlazosFijosBcra();
    const today = getArgentinaTodayDate();
    let applied = 0;
    for (const r of rows) {
      const bankId = BANK_NAME_TO_ID[r.entidad.toUpperCase().trim()];
      if (!bankId) continue;
      updateActiveBankRate(bankId, r.tna, today);
      applied++;
      if (bankId === "banco_nacion") {
        const bnaVar = variablesStore.find(x => x.id === "tasa_plazo_fijo_bna");
        if (bnaVar) {
          const tem = (r.tna * 30) / 365;
          applyVariableRateUpdate(bnaVar, r.tna, r.tna, today,
            `Tasa nominal anual a 30 días del Banco de la Nación Argentina según el Régimen de Transparencia del BCRA (${r.tna.toFixed(2)}% TNA | ${tem.toFixed(2)}% mensual), convertida desde la TEA informada.`);
          officialFreshAt["tasa_plazo_fijo_bna"] = Date.now();
        }
      }
    }
    if (applied >= 3) {
      console.log(`[Sync BCRA Transparencia] ${applied} tasas de plazo fijo actualizadas`);
      return;
    }
    console.warn("[Sync BCRA Transparencia] pocas entidades reconocidas, se usa respaldo");
  } catch (err) {
    console.warn("[Sync BCRA Transparencia] no disponible, se conserva el último valor oficial:", (err as Error).message);
  }
}

/**
 * ==============================================================================
 * INTEGRACIÓN CON APIS OFICIALES DEL BANCO CENTRAL (BCRA) v4.0
 * Documentación oficial: https://www.bcra.gob.ar/apis-banco-central/
 * Base: https://api.bcra.gob.ar/estadisticas/v4.0/
 * ==============================================================================
 */
interface BcraCatalogItem {
  idVariable: number;
  descripcion: string;
  categoria: string;
  ultFechaInformada: string;
  ultValorInformado: number;
}

interface BcraSeriesDetail {
  fecha: string;
  valor: number;
}

// In-memory cache para no saturar los límites de la API del BCRA y garantizar latencia ultrabaja
let bcraCatalogCache: { data: BcraCatalogItem[]; timestamp: number } | null = null;
const bcraSeriesCache = new Map<number, { data: BcraSeriesDetail[]; timestamp: number }>();
const BCRA_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos de retención

async function fetchBcraOfficialCatalog(): Promise<BcraCatalogItem[]> {
  const now = Date.now();
  if (bcraCatalogCache && now - bcraCatalogCache.timestamp < BCRA_CACHE_TTL_MS) {
    return bcraCatalogCache.data;
  }
  const res = await fetch("https://api.bcra.gob.ar/estadisticas/v4.0/monetarias", {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; EconoApp/1.0; +https://www.bcra.gob.ar)",
      "Accept": "application/json"
    },
    signal: AbortSignal.timeout(9000)
  });
  if (!res.ok) throw new Error(`BCRA API error HTTP ${res.status}`);
  const json = await res.json();
  const results: BcraCatalogItem[] = Array.isArray(json?.results) ? json.results : [];
  bcraCatalogCache = { data: results, timestamp: now };
  return results;
}

async function fetchBcraOfficialSeries(idVariable: number, days = 200): Promise<BcraSeriesDetail[]> {
  const now = Date.now();
  const cacheKey = idVariable * 10000 + days;
  const cached = bcraSeriesCache.get(cacheKey);
  if (cached && now - cached.timestamp < BCRA_CACHE_TTL_MS) {
    return cached.data;
  }
  const headers = { "User-Agent": "Mozilla/5.0 (compatible; EconoApp/1.0; +https://www.bcra.gob.ar)", "Accept": "application/json" };
  const base = `https://api.bcra.gob.ar/estadisticas/v4.0/Monetarias/${idVariable}`;
  const today = getArgentinaTodayDate();
  const from = new Date(Date.parse(today) - days * 86400000).toISOString().slice(0, 10);
  // Ventana explícita (evita depender del tope por defecto); si la API la rechaza, se reintenta sin parámetros
  let res = await fetch(`${base}?desde=${from}&hasta=${today}&limit=1000`, { headers, signal: AbortSignal.timeout(9000) });
  if (res.status === 400 || res.status === 422) {
    res = await fetch(base, { headers, signal: AbortSignal.timeout(9000) });
  }
  if (!res.ok) throw new Error(`BCRA series error id ${idVariable}: HTTP ${res.status}`);
  const json = await res.json();
  const detalle: BcraSeriesDetail[] = json?.results?.[0]?.detalle || json?.results || [];
  bcraSeriesCache.set(cacheKey, { data: detalle, timestamp: now });
  return detalle;
}

const normText = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

interface BcraSpec {
  varId: string;
  ids: number[];            // ids candidatos en el catálogo del BCRA
  keywords: string[];       // la descripción del catálogo debe contener alguno (evita aplicar una variable equivocada)
  min: number; max: number; // rango absoluto plausible
  rate?: boolean;           // tasa: la variación se expresa en p.p.
  comparison: string;
  source: string;
  skipIfFresh?: boolean;    // no pisar una cotización oficial más específica (BNA)
  describe: (v: EconomicVariable) => string;
}

const fmtNum = (n: number) => n.toLocaleString("es-AR", { minimumFractionDigits: 2 });

/** Aplica una variable del BCRA: valida descripción y rango, ordena la serie y usa la fecha real del dato. */
async function applyBcraSpec(catalog: BcraCatalogItem[], spec: BcraSpec): Promise<void> {
  const v = variablesStore.find(x => x.id === spec.varId);
  if (!v) return;
  if (spec.skipIfFresh && isOfficialFresh(spec.varId)) return;
  const item = spec.ids
    .map(id => catalog.find(x => x.idVariable === id))
    .find(it => it && spec.keywords.some(k => normText(it.descripcion || "").includes(k)));
  if (!item) {
    console.warn(`[Sync BCRA] ${spec.varId}: no hay una variable en el catálogo que coincida (${spec.keywords.join("/")}); se conserva el valor anterior`);
    return;
  }
  const today = getArgentinaTodayDate();
  let points: BcraSeriesDetail[] = [];
  try { points = await fetchBcraOfficialSeries(item.idVariable); } catch {}
  points = points
    .filter(p => Number.isFinite(p?.valor) && typeof p?.fecha === "string" && /^\d{4}-\d{2}-\d{2}/.test(p.fecha) && p.fecha.slice(0, 10) <= today)
    .sort((a, b) => b.fecha.localeCompare(a.fecha)); // más reciente primero, sin asumir el orden de la API

  let curVal = item.ultValorInformado;
  let curDate = String(item.ultFechaInformada || "").slice(0, 10);
  let prevVal: number | undefined;
  if (points.length >= 2) {
    curVal = points[0].valor;
    curDate = points[0].fecha.slice(0, 10);
    prevVal = points[1].valor;
    v.history = points.slice(0, 180).reverse().map(pt => ({ date: pt.fecha.slice(0, 10), value: Number(pt.valor.toFixed(2)) }));
  }
  if (!Number.isFinite(curVal) || curVal < spec.min || curVal > spec.max || !curDate || curDate > today) {
    console.warn(`[Sync BCRA] ${spec.varId}: dato descartado (valor ${curVal}, fecha ${curDate})`);
    return;
  }
  if (prevVal === undefined) prevVal = v.lastUpdated < curDate ? v.value : v.prevPublishedValue;
  const change = prevVal === undefined ? 0 : Number((curVal - prevVal).toFixed(2));

  v.value = Number(curVal.toFixed(2));
  v.live = true;
  v.fetchedAt = new Date().toISOString();
  v.lastUpdated = curDate;
  if (prevVal !== undefined) v.prevPublishedValue = Number(prevVal.toFixed(2));
  v.change = change;
  v.changePercent = spec.rate ? change : (prevVal ? Number(((change / prevVal) * 100).toFixed(2)) : 0);
  if (spec.rate) v.changeUnit = "p.p.";
  v.comparisonLabel = spec.comparison;
  v.source = spec.source;
  v.sourceUrl = "https://www.bcra.gob.ar/apis-banco-central/";
  v.description = spec.describe(v);
  officialFreshAt[spec.varId] = Date.now();
}

const BCRA_SPECS: BcraSpec[] = [
  { varId: "reservas_brutas", ids: [1], keywords: ["reserva"], min: 1000, max: 500000, comparison: "vs. cierre anterior BCRA", source: "BCRA",
    describe: v => `Total de Reservas Internacionales del Banco Central de la República Argentina obtenidas mediante API oficial de bcra.gob.ar (US$ ${v.value.toLocaleString("es-AR")} millones al ${v.lastUpdated}).` },
  { varId: "bna_dolar_divisa", ids: [5], keywords: ["mayorista", "a 3500", "tipo de cambio"], min: 10, max: 100000, comparison: "vs. rueda anterior BCRA", source: "BCRA (Com. A 3500)", skipIfFresh: true,
    describe: v => `Tipo de cambio mayorista de referencia oficial publicado por el BCRA (Com. A 3500) vía API institucional ($${fmtNum(v.value)}).` },
  { varId: "valor_uva", ids: [31], keywords: ["uva", "adquisitivo"], min: 1, max: 1e7, comparison: "vs. día anterior BCRA", source: "BCRA",
    describe: v => `Valor diario oficial de la Unidad de Valor Adquisitivo (UVA) fijado por el BCRA conforme a la Ley 27.271 e integrado por API institucional ($${fmtNum(v.value)}).` },
  { varId: "coeficiente_cer", ids: [30], keywords: ["cer", "estabilizacion"], min: 0.1, max: 1e7, comparison: "vs. día anterior BCRA", source: "BCRA",
    describe: v => `Coeficiente de Estabilización de Referencia (CER) elaborado diariamente por el BCRA e integrado vía API institucional (${fmtNum(v.value)}).` },
  { varId: "indice_icl", ids: [40], keywords: ["locacion", "icl"], min: 0.1, max: 1e6, comparison: "vs. día anterior BCRA", source: "BCRA",
    describe: v => `Índice para Contratos de Locación (ICL) oficial del BCRA elaborado para indexar contratos de locación habitacional según la Ley 27.551 (${fmtNum(v.value)}).` },
  { varId: "tasa_badlar", ids: [7, 35], keywords: ["badlar"], min: 0, max: 500, rate: true, comparison: "vs. rueda anterior BCRA", source: "BCRA",
    describe: v => `Tasa BADLAR de bancos privados en pesos promedio ponderada informada oficialmente por la API del BCRA (${fmtNum(v.value)}% TNA).` },
];

/**
 * Cotización minorista del BNA (billete y divisa) leída directamente de bna.com.ar.
 * Es la fuente prioritaria: DolarApi (billete) y la mayorista del BCRA (divisa) solo se usan si el BNA no responde.
 */
async function syncBnaOfficial() {
  try {
    const today = getArgentinaTodayDate();
    const rows = await fetchBna(today);
    let applied = 0;
    for (const r of rows) {
      const v = variablesStore.find(x => x.id === r.id);
      if (!v || !(r.value > 100 && r.value < 100000)) continue;
      if (v.live && Math.abs(r.value / v.value - 1) > 0.15) {
        console.warn(`[Sync BNA] ${r.id}: valor ${r.value} descartado (difiere más de 15% del anterior ${v.value})`);
        continue;
      }
      const compra = r.extra?.compra ?? r.value;
      const kind = r.id === "bna_dolar_billete" ? "billete" : "divisa";
      applyVariableRateUpdate(
        v, r.value, compra, today,
        `Cotización del dólar ${kind} (venta) publicada por el Banco de la Nación Argentina. Compra: $${fmtNum(compra)} | Venta: $${fmtNum(r.value)}.`
      );
      v.source = "BNA";
      v.sourceUrl = "https://www.bna.com.ar/Personas";
      officialFreshAt[r.id] = Date.now();
      applied++;
    }
    if (applied > 0) console.log(`[Sync BNA] ${applied} cotizaciones actualizadas desde bna.com.ar`);
  } catch (err) {
    console.warn("[Sync BNA] No se pudo leer bna.com.ar; se usan las fuentes de respaldo:", (err as Error).message);
  }
}

/**
 * Brasil: variables con serie pública del Banco Central do Brasil (SGS), consultadas directamente.
 * El resto de las variables brasileñas sigue siendo de referencia estática.
 */
const BCB_SGS_MAP: Array<{ id: string; code: number; min: number; max: number; kind: "level" | "rate" }> = [
  { id: "bcb_dolar_ptax_venda", code: 1, min: 1, max: 20, kind: "level" },
  { id: "bcb_dolar_ptax_compra", code: 10813, min: 1, max: 20, kind: "level" },
  { id: "bcb_selic_meta", code: 432, min: 0, max: 100, kind: "rate" },
  { id: "ibge_ipca_mensal", code: 433, min: -3, max: 10, kind: "level" },
];

async function syncBrazilBcb() {
  const today = getArgentinaTodayDate();
  await Promise.all(BCB_SGS_MAP.map(async spec => {
    try {
      const v = BRAZIL_ECONOMIC_VARIABLES.find(x => x.id === spec.id);
      if (!v) return;
      const pts = (await fetchSgs(spec.code, spec.kind === "level" && spec.code === 433 ? 24 : 20)).filter(p => p.date <= today);
      const last = pts[pts.length - 1];
      if (!last || last.value < spec.min || last.value > spec.max) return;
      const prev = pts[pts.length - 2];
      v.value = last.value;
      v.live = true;
      v.fetchedAt = new Date().toISOString();
      v.lastUpdated = last.date;
      if (prev) {
        v.prevPublishedValue = prev.value;
        v.change = Number((last.value - prev.value).toFixed(4));
        v.changePercent = spec.kind === "rate" ? v.change : (prev.value ? Number(((v.change / Math.abs(prev.value)) * 100).toFixed(2)) : 0);
      }
      // Se conserva la historia larga existente y se incorporan los puntos reales de la serie
      const byDate = new Map((v.history || []).map(h => [h.date, h.value] as [string, number]));
      for (const p of pts) byDate.set(p.date, p.value);
      v.history = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({ date, value }));
    } catch (err) {
      console.warn(`[Sync BCB] ${spec.id}: ${(err as Error).message}`);
    }
  }));
}

/**
 * Variables periódicas de organismos oficiales (INDEC, MECON, Sec. de Trabajo) vía la API de Series de Tiempo de datos.gob.ar.
 * Cada serie se valida (rango plausible, fecha no futura); si falla, la variable conserva su último valor de referencia.
 */
function applyPeriodicUpdate(varId: string, pv: { value: number; date: string; history: { date: string; value: number }[] }, meta: { source: string; sourceUrl: string; description: (v: EconomicVariable) => string }) {
  const v = variablesStore.find(x => x.id === varId);
  if (!v) return;
  const today = getArgentinaTodayDate();
  if (pv.date > today) { console.warn(`[Sync oficial] ${varId}: fecha futura ${pv.date}, descartado`); return; }
  if (v.live && v.lastUpdated > pv.date) return; // no se retrocede a un dato más viejo
  const hist = pv.history.slice(-36);
  v.value = pv.value;
  v.live = true;
  v.fetchedAt = new Date().toISOString();
  v.lastUpdated = pv.date;
  v.history = hist;
  v.source = meta.source;
  v.sourceUrl = meta.sourceUrl;
  const prev = hist.length >= 2 ? hist[hist.length - 2].value : undefined;
  if (prev !== undefined) {
    v.prevPublishedValue = prev;
    v.change = Number((pv.value - prev).toFixed(2));
    const rate = isRateOrPercentageUnit(v.unit);
    v.changePercent = rate ? v.change : (prev !== 0 ? Number(((v.change / Math.abs(prev)) * 100).toFixed(2)) : 0);
    v.changeUnit = rate ? "p.p." : "%";
  }
  v.description = meta.description(v);
  officialFreshAt[varId] = Date.now();
}

async function syncIndecSeries() {
  const INDEC = "INDEC";
  const jobs: Array<[string, () => Promise<void>]> = [
    ["emae_actividad_indec", async () => {
      const e = emaeInteranual(await fetchSeries("143.3_NO_PR_2004_A_21", 37));
      if (!e) throw new Error("EMAE sin dato consistente");
      applyPeriodicUpdate("emae_actividad_indec", e as any, { source: INDEC, sourceUrl: "https://www.indec.gob.ar/indec/web/Nivel4-Tema-3-9-48",
        description: v => `Variación interanual del Estimador Mensual de Actividad Económica (EMAE) del INDEC, calculada sobre la serie original (${fmtNum(v.value)}% i.a.).` });
    }],
    ["ripte_salario_estable", async () => {
      const [r] = await fetchRipte();
      applyPeriodicUpdate("ripte_salario_estable", r as any, { source: "MECON / Sec. Trabajo", sourceUrl: "https://www.argentina.gob.ar/trabajo/seguridadsocial/ripte",
        description: v => `Remuneración Imponible Promedio de los Trabajadores Estables (RIPTE) publicada por la Secretaría de Trabajo ($${fmtNum(v.value)}).` });
    }],
    ["ipim_mayorista_indec", async () => {
      const m = monthlyPctFromIndex(await fetchSeries("448.1_NIVEL_GENERAL_0_0_13_46", 40));
      if (!m) throw new Error("IPIM sin dato consistente");
      applyPeriodicUpdate("ipim_mayorista_indec", m, { source: INDEC, sourceUrl: "https://www.indec.gob.ar/indec/web/Nivel4-Tema-3-5-32",
        description: v => `Variación mensual del Índice de Precios Internos al por Mayor (IPIM), nivel general, calculada sobre el índice oficial del INDEC (${fmtNum(v.value)}% mensual).` });
    }],
    ["tasa_desempleo_indec", async () => {
      const pv = await fetchPeriodic({ query: "tasa de desocupacion total aglomerados eph", freq: "P3M", last: 20, min: 0.5, max: 40, transform: toPct,
        accept: t => t.includes("desocupacion") && !/(gba|aip|jovenes|varones|mujeres|region|aglomerado [a-z]{4})/.test(t) });
      applyPeriodicUpdate("tasa_desempleo_indec", pv, { source: INDEC, sourceUrl: "https://www.indec.gob.ar/indec/web/Nivel4-Tema-4-31-58",
        description: v => `Tasa de desocupación de la EPH continua del INDEC (${fmtNum(v.value)}% de la población económicamente activa).` });
    }],
    ["tasa_pobreza_indec", async () => {
      const pv = await fetchPeriodic({ query: "incidencia de la pobreza personas", freq: "P6M", last: 12, min: 1, max: 100, transform: toPct,
        accept: t => t.includes("pobreza") && t.includes("personas") && !/(indigencia|hogares)/.test(t) });
      applyPeriodicUpdate("tasa_pobreza_indec", pv, { source: INDEC, sourceUrl: "https://www.indec.gob.ar/indec/web/Nivel4-Tema-4-46-152",
        description: v => `Incidencia de la pobreza en personas (EPH, INDEC): ${fmtNum(v.value)}% de la población de los aglomerados urbanos relevados.` });
    }],
    ["recaudacion_tributaria_arca", async () => {
      const pv = await fetchPeriodic({ query: "recursos tributarios totales", freq: "P1M", last: 25, min: 1e5, max: 1e9,
        accept: t => t.includes("total") && (t.includes("tributari") || t.includes("recaudacion")) && !/(provincia|iva|ganancias|derechos|bienes personales|combustibles|seguridad)/.test(t) });
      applyPeriodicUpdate("recaudacion_tributaria_arca", pv, { source: "MECON / ARCA", sourceUrl: "https://www.argentina.gob.ar/economia/ingresospublicos/dniaf",
        description: v => `Recaudación tributaria nacional total del mes, en millones de pesos (${v.value.toLocaleString("es-AR")}), según el Ministerio de Economía.` });
    }],
  ];
  for (const [id, key] of [["canasta_basica_total", "total"], ["canasta_basica_alimentaria", "alimentaria"]] as const) {
    jobs.push([id, async () => {
      const pv = await fetchPeriodic({ query: `canasta basica ${key}`, freq: "P1M", last: 25, min: 1e4, max: 1e8,
        accept: t => t.includes(`canasta basica ${key}`) && !/(caba|ciudad|region|noa|nea|cuyo|patagonia|pampeana|indigencia)/.test(t) && (t.includes("gba") || t.includes("gran buenos aires") || t.includes("adulto equivalente") || t.includes("hogar")) });
      // Si la serie es por adulto equivalente, se expresa para el hogar tipo 2 (3,09 adultos equivalentes, coeficiente oficial del INDEC)
      const perAdult = getSeriesText(pv.seriesId).includes("adulto equivalente");
      const k = perAdult ? 3.09 : 1;
      const scaled = { ...pv, value: Number((pv.value * k).toFixed(0)), history: pv.history.map(h => ({ date: h.date, value: Number((h.value * k).toFixed(0)) })) };
      applyPeriodicUpdate(id, scaled, { source: INDEC, sourceUrl: "https://www.indec.gob.ar/indec/web/Nivel4-Tema-4-43-149",
        description: () => `Valor mensual de la canasta básica ${key === "total" ? "total (línea de pobreza)" : "alimentaria (línea de indigencia)"} del INDEC para el hogar tipo 2 (GBA), en pesos.` });
    }]);
  }
  await Promise.all(jobs.map(async ([id, fn]) => {
    try { await fn(); } catch (err) { console.warn(`[Sync INDEC/MECON] ${id}: ${(err as Error).message}`); }
  }));
}

/** Ejecuta todas las sincronizaciones respetando el intervalo de cada fuente. El BNA va primero para tener prioridad. */
async function runAllSyncs(force = false): Promise<void> {
  await gated("bna", 5 * 60 * 1000, syncBnaOfficial, force);
  await Promise.all([
    gated("bcra", 15 * 60 * 1000, syncBCRAOfficialVariables, force),
    gated("inflacion", 6 * 60 * 60 * 1000, syncExternalInflation, force),
    gated("plazo", 60 * 60 * 1000, syncExternalPlazoFijoRates, force),
    gated("brasil", 60 * 60 * 1000, syncBrazilBcb, force),
    gated("indec", 6 * 60 * 60 * 1000, syncIndecSeries, force),
  ]);
  recomputeTarjeta();
}

/**
 * Mapeo e hidratación de variables del monitor con la API oficial del BCRA
 */
async function syncBCRAOfficialVariables() {
  try {
    const catalog = await fetchBcraOfficialCatalog();
    if (!Array.isArray(catalog) || catalog.length === 0) return;

    const findItem = (id: number) => catalog.find(x => x.idVariable === id);

    // 1-6. Reservas, dólar mayorista, UVA, CER, ICL y BADLAR (validados por descripción, rango y fecha)
    await Promise.all(BCRA_SPECS.map(spec => applyBcraSpec(catalog, spec).catch(err => console.warn(`[Sync BCRA] ${spec.varId}:`, err))));

    // 7. Inflación mensual (idVariable: 27) y mediana REM (idVariable: 29): solo si la descripción y el rango coinciden
    //    y la fecha de referencia no es anterior a la ya cargada (evita pisar un dato más nuevo con uno viejo).
    const applyMonthly = (varId: string, id: number, kw: string[], min: number, max: number) => {
      const item = catalog.find(x => x.idVariable === id);
      const v = variablesStore.find(x => x.id === varId);
      if (!item || !v) return;
      if (isOfficialFresh(varId)) return; // el dato directo del INDEC tiene prioridad (y su propia historia)
      const date = String(item.ultFechaInformada || "").slice(0, 10);
      const okDesc = kw.some(k => normText(item.descripcion || "").includes(k));
      if (!okDesc || !(item.ultValorInformado >= min && item.ultValorInformado <= max) || !date || date > getArgentinaTodayDate() || date < v.lastUpdated) {
        if (!okDesc || !(item.ultValorInformado >= min && item.ultValorInformado <= max)) {
          console.warn(`[Sync BCRA] ${varId}: variable ${id} descartada (descripción o rango no coinciden)`);
        }
        return;
      }
      v.value = item.ultValorInformado;
      v.live = true;
      v.fetchedAt = new Date().toISOString();
      v.lastUpdated = date;
      v.sourceUrl = "https://www.bcra.gob.ar/apis-banco-central/";
    };
    applyMonthly("ipc_inflacion_mensual", 27, ["inflacion"], -5, 30);

    // REM (id 29): mediana de la inflación esperada para los próximos 12 meses, en % interanual
    try {
      const item = catalog.find(x => x.idVariable === 29);
      const v = variablesStore.find(x => x.id === "rem_inflacion_esperada");
      const desc = normText(item?.descripcion || "");
      if (item && v && desc.includes("rem") && desc.includes("esperada") && item.ultValorInformado > 0 && item.ultValorInformado < 400) {
        const pts = (await fetchBcraOfficialSeries(29, 800))
          .filter(p => Number.isFinite(p?.valor) && /^\d{4}-\d{2}-\d{2}/.test(String(p?.fecha)) && String(p.fecha).slice(0, 10) <= getArgentinaTodayDate())
          .sort((a, b) => a.fecha.localeCompare(b.fecha));
        const last = pts[pts.length - 1];
        const cur = last ? { value: last.valor, date: last.fecha.slice(0, 10) } : { value: item.ultValorInformado, date: String(item.ultFechaInformada).slice(0, 10) };
        // un punto por mes (el último de cada mes) para que la variación sea contra el relevamiento anterior
        const byMonth = new Map<string, { date: string; value: number }>();
        for (const p of pts) byMonth.set(p.fecha.slice(0, 7), { date: p.fecha.slice(0, 10), value: Number(p.valor.toFixed(2)) });
        const history = [...byMonth.values()].slice(-24);
        applyPeriodicUpdate("rem_inflacion_esperada", { value: Number(cur.value.toFixed(2)), date: cur.date, history: history.length ? history : [{ date: cur.date, value: cur.value }] }, {
          source: "BCRA (REM)", sourceUrl: "https://www.bcra.gob.ar/relevamiento-expectativas-de-mercado-rem/",
          description: vv => `Inflación esperada para los próximos 12 meses (mediana del Relevamiento de Expectativas de Mercado, REM, del BCRA): ${fmtNum(vv.value)}% interanual.` });
      } else {
        console.warn("[Sync BCRA] REM: variable 29 no coincide con la descripción/rango esperados");
      }
    } catch (err) { console.warn("[Sync BCRA] REM:", (err as Error).message); }

    // Crédito al sector privado (stock, en millones de pesos): se identifica por descripción y se valida contra el valor previo
    const applyStock = (varId: string, must: string[], none: string[]) => {
      const v = variablesStore.find(x => x.id === varId);
      if (!v) return;
      const item = catalog.find(it => {
        const d = normText(it.descripcion || "");
        return must.every(k => d.includes(k)) && !none.some(k => d.includes(k));
      });
      if (!item) { console.warn(`[Sync BCRA] ${varId}: no hay variable de catálogo que coincida (${must.join("+")})`); return; }
      const val = item.ultValorInformado, date = String(item.ultFechaInformada || "").slice(0, 10);
      if (!(val > v.value * 0.3 && val < v.value * 3) || !date || date > getArgentinaTodayDate() || date < v.lastUpdated) return;
      v.value = Number(val.toFixed(2)); v.live = true; v.fetchedAt = new Date().toISOString(); v.lastUpdated = date;
      v.source = "BCRA"; v.sourceUrl = "https://www.bcra.gob.ar/apis-banco-central/";
      v.description = `${item.descripcion} (millones de pesos, BCRA).`;
      officialFreshAt[varId] = Date.now();
    };
    applyStock("stock_credito_privado", ["prestamos", "sector privado", "pesos"], ["dolares", "tasa", "var"]);
    applyStock("creditos_hipotecarios_uva", ["hipotecario", "uva"], ["tasa", "dolares"]);

    console.log("[Auto-Sync BCRA] Sincronización oficial exitosa con API v4.0 de bcra.gob.ar (Reservas, Dólar Divisa, UVA, CER, ICL, BADLAR, IPC, REM)");
  } catch (err) {
    console.warn("[Auto-Sync BCRA] No se pudo consultar la API oficial del BCRA, manteniendo valores calibrados de contingencia:", err);
  }
}

function runDailyAutoSync(): { updatedCount: number; syncDate: string } {
  const result = syncVariablesToCurrentDate(variablesStore);
  variablesStore = result.updatedVariables;
  lastSyncTimestamp = new Date().toISOString();
  // Sincronizar cotizaciones, API BCRA, Riesgo País, inflación y tasas online en segundo plano
  void runAllSyncs();
  if (result.updatedCount > 0) {
    console.log(`[Auto-Sync] ${result.updatedCount} variables actualizadas automáticamente al día ${result.syncDate}`);
  }
  return { updatedCount: result.updatedCount, syncDate: result.syncDate };
}

// Initial sync at module load
runDailyAutoSync();

// Revisión automática periódica cada 5 minutos (300.000 ms) en segundo plano
const FIVE_MINUTES_MS = 5 * 60 * 1000;
setInterval(() => {
  try {
    const res = runDailyAutoSync();
    console.log(`[Auto-Sync 5min] Revisión periódica en segundo plano (${new Date().toLocaleTimeString()}): ${res.updatedCount} actualizadas al día ${res.syncDate}.`);
  } catch (err) {
    console.error("[Auto-Sync 5min] Error en revisión periódica:", err);
  }
}, FIVE_MINUTES_MS);

/**
 * Calcula la próxima fecha exacta de las 05:00 AM en hora oficial de Argentina (UTC-3)
 */
function getNext0500AMArgentinaDate(): Date {
  const now = new Date();
  // Hora UTC actual en milisegundos
  const nowUtc = now.getTime() + (now.getTimezoneOffset() * 60000);
  // Hora de Argentina (UTC-3)
  const argentinaTime = new Date(nowUtc - (3 * 3600000));
  
  const target = new Date(argentinaTime);
  target.setHours(5, 0, 0, 0);

  if (argentinaTime.getTime() >= target.getTime()) {
    target.setDate(target.getDate() + 1);
  }

  const diffMs = target.getTime() - argentinaTime.getTime();
  return new Date(now.getTime() + diffMs);
}

// Almacenamiento en memoria de la edición del día validada a las 05:00 AM
let currentValidatedNewsAR: { briefing: DailyBriefing; report: TripleCheckReport } | null = null;
let currentValidatedNewsBR: { briefing: DailyBriefing; report: TripleCheckReport } | null = null;
let last0500AMExecutionTime = new Date().toISOString();

/**
 * Ejecuta el ciclo diario de las 05:00 AM con Triple Chequeo de Validez
 */
async function execute0500AMDailyNewsCycle() {
  console.log(`[Scheduler 05:00 AM] 🔔 Iniciando proceso de actualización automática de noticias y variables...`);
  await runAllSyncs(true);
  runDailyAutoSync();

  // Generar y calibrar noticias con datos vigentes
  const briefingAR = getDailyNewsBriefing('AR', variablesStore.map(v => ({ id: v.id, value: v.value, change: v.change, changePercent: v.changePercent, history: v.history })));
  const reportAR = runTripleCheckValidation(briefingAR);

  const briefingBR = getDailyNewsBriefing('BR');
  const reportBR = runTripleCheckValidation(briefingBR);

  currentValidatedNewsAR = { briefing: briefingAR, report: reportAR };
  currentValidatedNewsBR = { briefing: briefingBR, report: reportBR };
  last0500AMExecutionTime = new Date().toISOString();

  console.log(`[Scheduler 05:00 AM] ✅ Proceso completado. Triple chequeo de validez AR: ${reportAR.isCertified ? 'CERTIFICADO' : 'OBSERVADO'}. Triple chequeo BR: ${reportBR.isCertified ? 'CERTIFICADO' : 'OBSERVADO'}.`);
}

/**
 * Programa la ejecución automática del proceso todos los días a las 05:00 AM
 */
function schedule0500AMDailyJob() {
  const nextRun = getNext0500AMArgentinaDate();
  const msUntilRun = Math.max(1000, nextRun.getTime() - Date.now());
  const hoursUntil = (msUntilRun / 3600000).toFixed(2);
  console.log(`[Scheduler 05:00 AM] Próxima actualización automática diaria programada para: ${nextRun.toISOString()} (en ${hoursUntil} horas).`);

  setTimeout(async () => {
    try {
      await execute0500AMDailyNewsCycle();
    } catch (err) {
      console.error("[Scheduler 05:00 AM] Error durante la ejecución del proceso diario:", err);
    }
    // Programar automáticamente para el día siguiente
    schedule0500AMDailyJob();
  }, msUntilRun);
}

// Inicializar la edición validada de noticias al arrancar
execute0500AMDailyNewsCycle().catch(() => {});
schedule0500AMDailyJob();

// --- Seguridad: endpoints de escritura/costosos ---
const rateBuckets = new Map<string, number[]>();
function rateLimited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter(t => now - t < windowMs);
  if (hits.length >= max) { rateBuckets.set(key, hits); return true; }
  hits.push(now);
  rateBuckets.set(key, hits);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, hits] of rateBuckets) if (!hits.some(t => now - t < 10 * 60 * 1000)) rateBuckets.delete(k);
}, 10 * 60 * 1000).unref();

/** Los endpoints que modifican datos exigen ADMIN_TOKEN (header x-admin-token). Sin token configurado quedan deshabilitados. */
function requireAdmin(req: express.Request, res: express.Response): boolean {
  const token = process.env.ADMIN_TOKEN;
  if (!token) {
    res.status(403).json({ error: "Endpoint deshabilitado (ADMIN_TOKEN no configurado)." });
    return false;
  }
  if (req.get("x-admin-token") !== token) {
    res.status(401).json({ error: "No autorizado." });
    return false;
  }
  return true;
}

async function startServer() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "100kb" }));

  // CORS para la app móvil (Capacitor): solo lectura (GET) desde los orígenes del WebView
  const NATIVE_ORIGINS = new Set(["https://localhost", "http://localhost", "capacitor://localhost", "ionic://localhost"]);
  app.use("/api", (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && NATIVE_ORIGINS.has(origin) && (req.method === "GET" || req.method === "OPTIONS")) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      if (req.method === "OPTIONS") return res.sendStatus(204);
    }
    next();
  });

  // API 1: Health check
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", time: new Date().toISOString() });
  });

  // API 1b: Sync Status & Configuration
  app.get("/api/sync/status", (req, res) => {
    const WINDOW_MS = 30 * 60 * 1000;
    const stamps = variablesStore.map(v => (v.fetchedAt ? Date.parse(v.fetchedAt) : 0));
    const lastFetch = Math.max(0, ...stamps);
    const liveCount = stamps.filter(t => Date.now() - t < WINDOW_MS).length;
    res.json({
      autoUpdate: true,
      intervalMinutes: 5,
      intervalMs: FIVE_MINUTES_MS,
      lastSyncDate: lastFetch ? new Date(lastFetch).toISOString().split("T")[0] : null,
      lastSyncTime: lastFetch ? new Date(lastFetch).toISOString() : null,
      // "up_to_date" solo si alguna fuente respondió en los últimos 30 minutos
      status: liveCount > 0 ? "up_to_date" : "degraded",
      totalVariables: variablesStore.length,
      liveVariables: liveCount,
      referenceVariables: variablesStore.length - liveCount,
      frequency: "cada 5 minutos",
      sources: ["BNA", "BCRA (API v4.0 y Transparencia)", "INDEC (datos.gob.ar)", "MECON", "ARCA", "BCB"]
    });
  });

  // API 1c: Trigger manual/forced auto-sync
  app.post("/api/sync/trigger", async (req, res) => {
    if (rateLimited(`trigger:${req.ip}`, 6, 60 * 1000)) {
      return res.status(429).json({ error: "Demasiadas solicitudes. Probá de nuevo en un minuto." });
    }
    await runAllSyncs(true);
    const result = runDailyAutoSync();
    res.json({
      success: true,
      message: "Revisión de datos ejecutada con fuentes oficiales del BCRA (API v4.0) y mercados en tiempo real",
      syncDate: result.syncDate,
      lastSyncTime: lastSyncTimestamp,
      updatedCount: result.updatedCount,
      intervalMinutes: 5,
      variables: variablesStore
    });
  });

  // API 1d: Proxy oficial para el catálogo de variables del BCRA v4.0
  app.get("/api/bcra/monetarias", async (req, res) => {
    try {
      const catalog = await fetchBcraOfficialCatalog();
      res.json({
        status: 200,
        source: "https://www.bcra.gob.ar/apis-banco-central/",
        count: catalog.length,
        results: catalog
      });
    } catch (err: any) {
      res.status(502).json({ error: "No se pudo conectar con la API oficial del BCRA", details: err?.message });
    }
  });

  // API 1e: Proxy oficial para la serie histórica de una variable del BCRA v4.0
  app.get("/api/bcra/monetarias/:id", async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      return res.status(400).json({ error: "idVariable debe ser un número entero válido" });
    }
    try {
      const detalle = await fetchBcraOfficialSeries(id);
      res.json({
        status: 200,
        source: "https://www.bcra.gob.ar/apis-banco-central/",
        idVariable: id,
        count: detalle.length,
        results: [{ idVariable: id, detalle }]
      });
    } catch (err: any) {
      res.status(502).json({ error: `No se pudo obtener la serie para la variable ${id} del BCRA`, details: err?.message });
    }
  });

  // API 1d: List comparative electronic personal fixed-term deposit rates of main banks
  app.get("/api/plazos-fijos", (req, res) => {
    const today = getArgentinaTodayDate();
    const country = (req.query.country as string)?.toUpperCase();
    if (country === 'BR') {
      return res.json({
        lastUpdated: today,
        country: 'BR',
        source: "Banco Central do Brasil e B3 (Renda Fixa & CDBs Bancários)",
        rates: computeBrazilBankRates(today)
      });
    }
    res.json({
      lastUpdated: today,
      country: 'AR',
      source: "BCRA (Tabla Comparativa de Tasas de Plazo Fijo en Pesos para Personas Humanas)",
      rates: computeBankRates(today)
    });
  });

  // API 1e: Edición Diaria de Noticias de las 05:00 AM con Triple Chequeo de Validez
  app.get("/api/news/daily", (req, res) => {
    const country = (req.query.country as string)?.toUpperCase() === 'BR' ? 'BR' : 'AR';
    const nextRun = getNext0500AMArgentinaDate();
    
    // Si no ha ejecutado aún el cache, o se requiere calibración
    if (country === 'BR') {
      if (!currentValidatedNewsBR) {
        const briefing = getDailyNewsBriefing('BR');
        const report = runTripleCheckValidation(briefing);
        currentValidatedNewsBR = { briefing, report };
      }
      return res.json({
        success: true,
        country: 'BR',
        editionTime: '05:00 AM (BRT)',
        lastPublishedAt: last0500AMExecutionTime,
        nextScheduledAt: nextRun.toISOString(),
        scheduleDescription: 'Actualización automática diaria programada todos los días a las 05:00 AM',
        tripleCheckReport: currentValidatedNewsBR.report,
        briefing: currentValidatedNewsBR.briefing
      });
    }

    if (!currentValidatedNewsAR) {
      const briefing = getDailyNewsBriefing('AR', variablesStore.map(v => ({ id: v.id, value: v.value, change: v.change, changePercent: v.changePercent, history: v.history })));
      const report = runTripleCheckValidation(briefing);
      currentValidatedNewsAR = { briefing, report };
    }

    res.json({
      success: true,
      country: 'AR',
      editionTime: '05:00 AM (ART)',
      lastPublishedAt: last0500AMExecutionTime,
      nextScheduledAt: nextRun.toISOString(),
      scheduleDescription: 'Actualización automática diaria programada todos los días a las 05:00 AM',
      tripleCheckReport: currentValidatedNewsAR.report,
      briefing: currentValidatedNewsAR.briefing
    });
  });

  // API 1f: Forzar ejecución del ciclo de las 05:00 AM con Triple Chequeo
  app.post("/api/news/daily/refresh-05am", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      await execute0500AMDailyNewsCycle();
      const country = (req.query.country as string)?.toUpperCase() === 'BR' ? 'BR' : 'AR';
      const data = country === 'BR' ? currentValidatedNewsBR : currentValidatedNewsAR;
      res.json({
        success: true,
        message: 'Ciclo de las 05:00 AM ejecutado con triple validación de datos oficiales',
        country,
        lastPublishedAt: last0500AMExecutionTime,
        data
      });
    } catch (err) {
      res.status(500).json({ error: 'Fallo al ejecutar el ciclo diario de noticias' });
    }
  });

  // API 2: List all economic variables (always ensures daily sync is up-to-date)
  app.get("/api/variables", (req, res) => {
    const country = (req.query.country as string)?.toUpperCase();
    if (country === 'BR') {
      return res.json(BRAZIL_ECONOMIC_VARIABLES);
    }
    runDailyAutoSync();
    res.json(variablesStore);
  });

  // API 2b: List curated economic topics with key public & chamber sources
  app.get("/api/topics", (req, res) => {
    const country = (req.query.country as string)?.toUpperCase();
    if (country === 'BR') {
      return res.json(BRAZIL_ECONOMIC_TOPICS);
    }
    res.json(ECONOMIC_TOPICS);
  });

  // API 3: Update a variable (simulating automated/manual fetch)
  app.post("/api/variables/:id", (req, res) => {
    if (!requireAdmin(req, res)) return;
    const { id } = req.params;
    const { value, lastUpdated } = req.body || {};
    const varIdx = variablesStore.findIndex(v => v.id === id);

    if (varIdx === -1) {
      return res.status(404).json({ error: "Variable no encontrada" });
    }

    if (typeof value !== "number" || isNaN(value)) {
      return res.status(400).json({ error: "El valor debe ser un número válido." });
    }

    const updatedVar = variablesStore[varIdx];
    const oldVal = updatedVar.value;
    updatedVar.value = value;
    updatedVar.lastUpdated = lastUpdated || getArgentinaTodayDate();
    
    // Add to history
    updatedVar.history = [
      ...updatedVar.history,
      { date: updatedVar.lastUpdated, value }
    ].slice(-15); // limit history count

    console.log(`Variable ${id} updated: ${oldVal} -> ${value}`);
    res.json(updatedVar);
  });

  // Serve static files / Vite asset builder pipeline
  // Digital Asset Links: vincula la app de Android (TWA) con este sitio. Se configura por variables de entorno.
  //   ANDROID_PACKAGE_NAME=ar.econoapp.app   ANDROID_SHA256_FINGERPRINTS=AA:BB:...,CC:DD:... (huellas de la firma de Play)
  app.get("/.well-known/assetlinks.json", (_req, res) => {
    const pkg = process.env.ANDROID_PACKAGE_NAME;
    const prints = (process.env.ANDROID_SHA256_FINGERPRINTS || "").split(",").map(x => x.trim()).filter(Boolean);
    if (!pkg || prints.length === 0) return res.status(404).json({ error: "assetlinks no configurado" });
    res.json([{ relation: ["delegate_permission/common.handle_all_urls"], target: { namespace: "android_app", package_name: pkg, sha256_cert_fingerprints: prints } }]);
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 El Servidor del Monitor Económico corre en http://0.0.0.0:${PORT}`);
  });
}

startServer().catch(err => {
  console.error("Falla crítica en el arranque del servidor:", err);
});
