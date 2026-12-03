import { EconomicVariable, HistoricalDataPoint } from './types';

/**
 * Gets the current date string (YYYY-MM-DD) in Argentina time (America/Argentina/Buenos_Aires)
 */
export function getArgentinaTodayDate(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
  } catch {
    return new Date().toISOString().split('T')[0];
  }
}

/**
 * Formats YYYY-MM-DD into DD-MM-YYYY
 */
export function formatToDayMonthYear(dateStr: string): string {
  if (!dateStr || !dateStr.includes('-')) return dateStr;
  const parts = dateStr.split('-');
  if (parts.length === 3) {
    return `${parts[2]}-${parts[1]}-${parts[0]}`;
  }
  return dateStr;
}

/**
 * Calculates days between two YYYY-MM-DD date strings
 */
function daysBetween(date1: string, date2: string): number {
  const d1 = new Date(date1);
  const d2 = new Date(date2);
  const diffTime = d2.getTime() - d1.getTime();
  return Math.floor(diffTime / (1000 * 60 * 60 * 24));
}

/**
 * Adds N days to a date string YYYY-MM-DD
 */
function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + days);
  return d.toISOString().split('T')[0];
}

/**
 * Determina si la unidad corresponde a una tasa o porcentaje
 */
export function isRateOrPercentageUnit(unit?: string): boolean {
  if (!unit) return false;
  const u = unit.toLowerCase();
  return u.includes('%') || u.includes('porcentual') || u.includes('tasa');
}

/**
 * Determina si la unidad corresponde a puntos básicos (pb)
 */
export function isBasisPointsUnit(unit?: string): boolean {
  if (!unit) return false;
  const u = unit.toLowerCase();
  return u.includes('pb') || u.includes('puntos básicos') || u.includes('puntos basicos');
}

const day10 = (d?: string) => String(d ?? '').slice(0, 10);

/**
 * Valor contra el cual se compara el valor actual. Si el último punto del historial es el valor actual
 * (misma fecha o mismo valor) se usa el punto anterior; si el historial está atrasado, se usa su último punto.
 */
export function getPrevPoint(v: Pick<EconomicVariable, 'history' | 'value' | 'lastUpdated'>): HistoricalDataPoint | null {
  const h = Array.isArray(v.history) ? v.history : [];
  if (h.length === 0) return null;
  const last = h[h.length - 1];
  const isCurrent = day10(last.date) === day10(v.lastUpdated) || last.value === v.value;
  if (isCurrent) return h.length >= 2 ? h[h.length - 2] : null;
  return day10(last.date) < day10(v.lastUpdated) ? last : (h.length >= 2 ? h[h.length - 2] : null);
}

/** Variación absoluta y porcentual del valor actual contra el período anterior (sin dividir por cero). */
export function getVariation(v: EconomicVariable): { delta: number; deltaPct: number; prev: number | null } {
  const pp = getPrevPoint(v);
  const prev = pp ? pp.value : (typeof v.prevPublishedValue === 'number' ? v.prevPublishedValue : null);
  if (prev === null) return { delta: v.change ?? 0, deltaPct: v.changePercent ?? 0, prev: null };
  const delta = v.value - prev;
  return { delta, deltaPct: prev !== 0 ? (delta / Math.abs(prev)) * 100 : 0, prev };
}

/**
 * Ensures variables stay referenced to the official current date and maintain up-to-date timelines.
 */
export function syncVariablesToCurrentDate(variables: EconomicVariable[], targetDate?: string): {
  updatedVariables: EconomicVariable[];
  updatedCount: number;
  syncDate: string;
} {
  const todayStr = targetDate || getArgentinaTodayDate();
  let updatedCount = 0;

  const updatedVariables = variables.map((variable) => {
    const lastUpdated = variable.lastUpdated || todayStr;
    const missingDays = daysBetween(lastUpdated, todayStr);
    const currentValue = variable.value;

    if (variable.frequency === 'Diaria') {
      const historyCopy: HistoricalDataPoint[] = Array.isArray(variable.history)
        ? [...variable.history]
        : [];

      // El Riesgo País (EMBI+ J.P. Morgan) actualiza una sola vez al día con el cierre consolidado de la jornada:
      // nunca interpolar días faltantes ni sobreescribir su fecha real de cierre, para conservar la variación exacta vs. cierre previo.
      const isConsolidatedDailyClose = variable.id === 'riesgo_pais_embi';

      if (isConsolidatedDailyClose) {
        if (historyCopy.length === 0) {
          historyCopy.push({ date: lastUpdated, value: currentValue });
        }
        const trimmedHistory = historyCopy.slice(-1200);
        const prevValue = trimmedHistory.length >= 2
          ? trimmedHistory[trimmedHistory.length - 2].value
          : (variable.prevPublishedValue ?? currentValue);
        const change = Number((currentValue - prevValue).toFixed(2));
        return {
          ...variable,
          value: currentValue,
          change,
          changePercent: change,
          changeUnit: 'pb' as const,
          comparisonLabel: 'vs. cierre anterior JP Morgan',
          prevPublishedValue: prevValue,
          lastUpdated,
          history: trimmedHistory
        };
      }

      // La historia refleja únicamente lo que las fuentes publicaron: no se inventan días intermedios.
      // Si el valor tiene una fecha más nueva que el último punto, se agrega ese punto real.
      if (historyCopy.length === 0) {
        historyCopy.push({ date: lastUpdated, value: currentValue });
      } else {
        const lastIdx = historyCopy.length - 1;
        const lastDate = day10(historyCopy[lastIdx].date);
        if (lastDate === day10(lastUpdated)) {
          historyCopy[lastIdx] = { ...historyCopy[lastIdx], value: currentValue };
        } else if (lastDate < day10(lastUpdated)) {
          historyCopy.push({ date: day10(lastUpdated), value: currentValue });
        }
      }

      const trimmedHistory = historyCopy.slice(-1200);

      // Calcular cambio diario estrictamente contra la rueda / publicación anterior
      let change = variable.change;
      let changePercent = variable.changePercent;
      let prevValue: number | undefined = variable.prevPublishedValue;

      const isRate = isRateOrPercentageUnit(variable.unit);
      const isPb = isBasisPointsUnit(variable.unit);
      const changeUnit: 'p.p.' | 'pb' | '%' = isRate ? 'p.p.' : isPb ? 'pb' : '%';

      if (trimmedHistory.length >= 2) {
        prevValue = trimmedHistory[trimmedHistory.length - 2].value;
        change = Number((currentValue - prevValue).toFixed(2));

        if (isRate) {
          // Para tasas o inflación, el cambio se expresa en puntos porcentuales (p.p.)
          changePercent = change;
        } else if (isPb) {
          // Para riesgo país, el cambio se expresa en puntos básicos (pb)
          changePercent = change;
        } else {
          changePercent = prevValue !== 0 ? Number(((change / Math.abs(prevValue)) * 100).toFixed(2)) : 0;
        }
      }

      const compLabel = variable.source.toUpperCase().includes('BCRA')
        ? 'vs. rueda anterior BCRA'
        : 'vs. rueda anterior (24h)';

      return {
        ...variable,
        value: currentValue,
        change: change !== undefined ? change : 0,
        changePercent: changePercent !== undefined ? changePercent : 0,
        changeUnit,
        comparisonLabel: compLabel,
        prevPublishedValue: prevValue,
        lastUpdated,
        history: trimmedHistory
      };
    } else {
      // Periodic variables (Mensual / Trimestral)
      const historyCopy = Array.isArray(variable.history) ? [...variable.history] : [];
      if (historyCopy.length === 0) {
        historyCopy.push({ date: day10(lastUpdated), value: currentValue });
      } else {
        const lastIdx = historyCopy.length - 1;
        const lastDate = day10(historyCopy[lastIdx].date);
        // Mismo período (mes, o <45 días para trimestrales/semestrales): se corrige el último punto.
        // Período nuevo: se agrega, sin pisar el dato del período anterior.
        const sameMonth = lastDate.slice(0, 7) === day10(lastUpdated).slice(0, 7);
        const gap = daysBetween(lastDate, day10(lastUpdated));
        const samePeriod = variable.frequency === 'Mensual' ? sameMonth : gap < 45;
        if (samePeriod || gap <= 0) {
          historyCopy[lastIdx] = { ...historyCopy[lastIdx], value: currentValue };
        } else {
          historyCopy.push({ date: day10(lastUpdated), value: currentValue });
        }
      }

      // Calcular variación mensual mes a mes (t vs t-1) o trimestral
      let change = variable.change;
      let changePercent = variable.changePercent;
      let prevValue: number | undefined = variable.prevPublishedValue;

      const isRate = isRateOrPercentageUnit(variable.unit);
      const isPb = isBasisPointsUnit(variable.unit);
      const changeUnit: 'p.p.' | 'pb' | '%' = isRate ? 'p.p.' : isPb ? 'pb' : '%';

      if (historyCopy.length >= 2) {
        prevValue = historyCopy[historyCopy.length - 2].value;
        change = Number((currentValue - prevValue).toFixed(2));
        if (isRate) {
          // Para inflación (IPC/IPIM/Construcción) y tasas, la variación m/m es la diferencia en p.p.
          changePercent = change;
        } else if (isPb) {
          changePercent = change;
        } else {
          changePercent = prevValue !== 0 ? Number(((change / Math.abs(prevValue)) * 100).toFixed(2)) : 0;
        }
      }

      const compLabel = variable.frequency === 'Mensual'
        ? 'vs. mes anterior (m/m)'
        : variable.frequency === 'Semestral'
        ? 'vs. semestre anterior (s/s)'
        : 'vs. trimestre anterior (t/t)';

      return {
        ...variable,
        value: currentValue,
        change: change !== undefined ? change : 0,
        changePercent: changePercent !== undefined ? changePercent : 0,
        changeUnit,
        comparisonLabel: compLabel,
        prevPublishedValue: prevValue,
        lastUpdated,
        history: historyCopy
      };
    }
  });

  return {
    updatedVariables,
    updatedCount,
    syncDate: todayStr
  };
}
