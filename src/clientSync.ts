import { EconomicVariable } from './types';
import { ARGENTINA_ECONOMIC_VARIABLES } from './data';
import { BRAZIL_ECONOMIC_VARIABLES } from './brazilData';
import { computeBankRates, computeBrazilBankRates } from './fixedTermData';
import { syncVariablesToCurrentDate, getArgentinaTodayDate } from './dailySync';


/**
 * Universal Data Fetcher:
 * Works seamlessly in both full-stack Node environments and static Vercel deployments.
 * If backend /api/ endpoints fail (e.g. static Vercel hosting), seamlessly falls back
 * to direct client-side fetching from public official APIs + live date synchronization.
 */
export async function fetchUniversalVariables(country: 'AR' | 'BR'): Promise<EconomicVariable[]> {
  const baseVars = country === 'BR' ? BRAZIL_ECONOMIC_VARIABLES : ARGENTINA_ECONOMIC_VARIABLES;

  // 1. Try local Express backend API
  try {
    const res = await fetch(`/api/variables?country=${country}`, { signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        try { localStorage.setItem(`econo_cache_${country}`, JSON.stringify({ at: Date.now(), data })); } catch { /* sin espacio */ }
        return syncVariablesToCurrentDate(data).updatedVariables;
      }
    }
  } catch {
    // Backend API unavailable (e.g. running on Vercel static build)
  }

  // 1b. Sin conexión: se muestra el último dato oficial descargado (con su fecha real), no valores de ejemplo
  try {
    const cached = JSON.parse(localStorage.getItem(`econo_cache_${country}`) || 'null');
    if (cached && Array.isArray(cached.data) && cached.data.length > 0 && Date.now() - cached.at < 7 * 86400000) {
      return syncVariablesToCurrentDate(cached.data.map((v: EconomicVariable) => ({ ...v, live: false }))).updatedVariables;
    }
  } catch { /* caché inválida */ }

  // 2. Contingencia en el cliente: solo API oficial del BCRA (sin intermediarios)
  if (country === 'AR') {
    try {
      const cloned = JSON.parse(JSON.stringify(baseVars)) as EconomicVariable[];
      const todayStr = getArgentinaTodayDate();

      // Sincronización cliente con APIs oficiales del BCRA (vía proxy o directo)
      try {
        let bcraData: any = null;
        try {
          const bRes = await fetch('/api/bcra/monetarias', { signal: AbortSignal.timeout(3500) });
          if (bRes.ok) {
            bcraData = await bRes.json();
          }
        } catch {
          try {
            const bDirect = await fetch('https://api.bcra.gob.ar/estadisticas/v4.0/monetarias', { signal: AbortSignal.timeout(3500) });
            if (bDirect.ok) {
              bcraData = await bDirect.json();
            }
          } catch {}
        }

        const results: Array<{ idVariable: number; ultFechaInformada: string; ultValorInformado: number }> =
          Array.isArray(bcraData?.results) ? bcraData.results : [];

        if (results.length > 0) {
          const applyBcraItem = (idVar: number, variableId: string) => {
            const hit = results.find(r => r.idVariable === idVar);
            if (hit && typeof hit.ultValorInformado === 'number' && hit.ultValorInformado > 0) {
              const v = cloned.find(x => x.id === variableId);
              if (v) {
                const prev = v.prevPublishedValue || v.value;
                v.value = hit.ultValorInformado;
                v.lastUpdated = hit.ultFechaInformada || todayStr;
                v.change = Number((v.value - prev).toFixed(2));
                const isRate = (v.unit && (v.unit.includes('%') || v.unit.includes('tasa'))) || v.changeUnit === 'p.p.';
                if (isRate) {
                  v.changePercent = v.change;
                  v.changeUnit = 'p.p.';
                } else {
                  v.changePercent = prev > 0 ? Number(((v.change / prev) * 100).toFixed(2)) : 0;
                }
                v.source = 'BCRA';
                v.sourceUrl = 'https://www.bcra.gob.ar/apis-banco-central/';
                v.comparisonLabel = 'vs. rueda anterior BCRA';
              }
            }
          };

          applyBcraItem(1, 'reservas_brutas');
          applyBcraItem(5, 'bna_dolar_divisa');
          applyBcraItem(31, 'valor_uva');
          applyBcraItem(30, 'coeficiente_cer');
          applyBcraItem(40, 'indice_icl');
          applyBcraItem(7, 'tasa_badlar');
          applyBcraItem(27, 'ipc_inflacion_mensual');
          applyBcraItem(29, 'rem_inflacion_esperada');
        }
      } catch {
        // Contingencia silenciosa: conserva valores calibrados
      }

      return syncVariablesToCurrentDate(cloned).updatedVariables;
    } catch {
      // Fallback to locally synced variables
      return syncVariablesToCurrentDate(baseVars).updatedVariables;
    }
  }

  // Brazil fallback
  return syncVariablesToCurrentDate(baseVars).updatedVariables;
}

export async function fetchUniversalBankRates(country: 'AR' | 'BR') {
  try {
    const res = await fetch(`/api/plazos-fijos?country=${country}`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const data = await res.json();
      if (data.rates) return data.rates;
    }
  } catch {
    // ignore
  }

  return country === 'BR' ? computeBrazilBankRates() : computeBankRates();
}
