/**
 * Política "solo fuentes oficiales" (Argentina).
 * Una variable es oficial si la publica un organismo público (BNA, BCRA, INDEC, MECON, ARCA, Sec. de Trabajo).
 * Quedan fuera las cotizaciones paralelas/informales, los datos de mercado que solo llegan por terceros
 * (agregadores o portales) y los relevamientos de cámaras privadas.
 * Para reincorporar una variable, quitar su id de esta lista (debe tener un conector oficial verificable).
 */
export const NON_OFFICIAL_VARIABLE_IDS: ReadonlySet<string> = new Set([
  'dolar_blue',                  // mercado informal
  'dolar_cripto',                // plataformas P2P
  'dolar_mep_byma',              // implícito en bonos (BYMA): sin API oficial; solo por agregadores
  'dolar_ccl_byma',              // ídem
  'riesgo_pais_embi',            // JP Morgan (privado), vía terceros
  'caucion_bursatil_byma',       // BYMA, sin API pública oficial
  'rendimiento_fci_money_market',// CAFCI (cámara privada)
  'liquidacion_ciara_cec',       // CIARA-CEC (cámaras privadas)
  'icc_cac_construccion',        // Cámara Argentina de la Construcción
  'ventas_minoristas_came',      // CAME (entidad gremial)
  'produccion_automotriz_adefa', // ADEFA (cámara)
  'demanda_electrica_cammesa',   // CAMMESA: sin conector oficial verificado
  'escrituras_caba',             // Colegio de Escribanos (entidad profesional)
]);

export const isOfficialVariableId = (id: string): boolean => !NON_OFFICIAL_VARIABLE_IDS.has(id);

export function onlyOfficial<T extends { id: string }>(items: T[]): T[] {
  return items.filter(v => isOfficialVariableId(v.id));
}
