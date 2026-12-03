// Simula las APIs externas para probar el servidor sin red:
//   node --import ./scripts/mock-fetch.mjs dist/server.cjs
// Cada consulta se registra en stderr como "FETCH <host><path>" para poder contar llamadas.
const real = globalThis.fetch;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const html = (t) => new Response(t, { status: 200, headers: { 'content-type': 'text/html' } });
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

const CATALOG = [
  { idVariable: 1, descripcion: 'Reservas Internacionales del BCRA (en millones de dólares)', ultValorInformado: 46000, ultFechaInformada: day(-1) },
  { idVariable: 5, descripcion: 'Tipo de Cambio Mayorista ($ por US$) Comunicación A 3500', ultValorInformado: 1480, ultFechaInformada: day(-1) },
  { idVariable: 7, descripcion: 'BADLAR en pesos de bancos privados (en % n.a.)', ultValorInformado: 24.5, ultFechaInformada: day(-1) },
  { idVariable: 27, descripcion: 'Inflación mensual (variación en % mensual)', ultValorInformado: 2.4, ultFechaInformada: '2026-10-31' },
  { idVariable: 29, descripcion: 'Inflación esperada - REM - Próximos 12 meses - MEDIANA (variación en % i.a.)', ultValorInformado: 21.0, ultFechaInformada: '2026-10-31' },
  { idVariable: 137, descripcion: 'Préstamos de las entidades financieras al sector privado - en pesos (en millones de pesos)', ultValorInformado: 40000000, ultFechaInformada: day(-2) },
  { idVariable: 30, descripcion: 'CER - Coeficiente de Estabilización de Referencia', ultValorInformado: 520.1, ultFechaInformada: day(0) },
  { idVariable: 31, descripcion: 'Unidad de Valor Adquisitivo (UVA)', ultValorInformado: 2300, ultFechaInformada: day(20) }, // fecha futura en el catálogo
  { idVariable: 40, descripcion: 'Variable que no es el ICL', ultValorInformado: 99, ultFechaInformada: day(-1) }, // descripción que no coincide
];
const series = (id, base, step, order) => {
  const pts = Array.from({ length: 40 }, (_, i) => ({ fecha: day(-(39 - i) + (id === 31 ? 20 : 0)), valor: Number((base + i * step).toFixed(4)) }));
  return order === 'asc' ? pts : pts.reverse();
};

globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  const u = new URL(url, 'http://local');
  console.error(`FETCH ${u.host}${u.pathname}`);
  const failDirect = process.env.MOCK_DIRECT_FAIL === '1';
  if (u.host === 'apis.datos.gob.ar') {
    if (failDirect) return json({}, 503);
    const now = new Date();
    const monthly = (n, f, step = 1) => { const rows = []; for (let i = n; i >= 1; i -= step) { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)); rows.push([d.toISOString().slice(0, 10), Number(f(n - i).toFixed(2))]); } return rows; };
    if (u.pathname.includes('/search')) {
      const q = u.searchParams.get('q') || '';
      const F = (id, title, frequency = 'R/P1M') => ({ field: { id, title, description: title, frequency } });
      const all = [
        F('SRC.RIPTE', 'RIPTE remuneracion imponible promedio de los trabajadores estables'),
        F('SRC.DESOC', 'Tasa de desocupacion total aglomerados EPH', 'R/P3M'),
        F('SRC.POBR', 'Incidencia de la pobreza en personas', 'R/P6M'),
        F('SRC.REC', 'Recursos tributarios totales', 'R/P1M'),
        F('SRC.CBT', 'Canasta basica total adulto equivalente GBA', 'R/P1M'),
        F('SRC.CBA', 'Canasta basica alimentaria adulto equivalente GBA', 'R/P1M'),
      ];
      return json({ data: all.filter(x => q.split(' ').some(w => w.length > 3 && x.field.title.toLowerCase().includes(w.toLowerCase()))) });
    }
    const id = u.searchParams.get('ids') || '';
    if (id.startsWith('148.3')) return json({ data: monthly(40, i => 5000 * Math.pow(1.02, i)) });
    if (id.startsWith('143.3')) return json({ data: monthly(37, i => 150 * Math.pow(1.003, i)) });
    if (id.startsWith('448.1')) return json({ data: monthly(40, i => 4000 * Math.pow(1.015, i)) });
    if (id === 'SRC.RIPTE') return json({ data: monthly(25, i => 1900000 * Math.pow(1.02, i)) });
    if (id === 'SRC.DESOC') return json({ data: monthly(20, i => 7 + (i % 3) * 0.1, 3) });
    if (id === 'SRC.POBR') return json({ data: monthly(12, i => 0.3 + (i % 2) * 0.01, 6) });
    if (id === 'SRC.REC') return json({ data: monthly(25, i => 12000000 * Math.pow(1.02, i)) });
    if (id === 'SRC.CBT') return json({ data: monthly(25, i => 600000 * Math.pow(1.02, i)) });
    if (id === 'SRC.CBA') return json({ data: monthly(25, i => 270000 * Math.pow(1.02, i)) });
    return json({ data: [] });
  }
  if (u.host === 'api.bcra.gob.ar' && u.pathname.includes('/transparencia/')) {
    if (failDirect) return json({}, 503);
    const mk = (n, c, tea, dias = 30, den = 'Plazo fijo tradicional') => ({ codigoEntidad: c, descripcionEntidad: n, fechaInformacion: day(0), denominacion: den, plazoMinimoInvertirDias: dias, tasaEfectivaAnualMinima: tea });
    return json({ status: 200, results: [mk('BANCO DE LA NACION ARGENTINA', 11, 27.0), mk('BANCO DE LA NACION ARGENTINA', 11, 60, 30, 'Plazo fijo UVA'), mk('BANCO MACRO S.A.', 285, 28.5), mk('BANCO BBVA ARGENTINA S.A.', 17, 26.0), mk('BANCO DE GALICIA Y BUENOS AIRES S.A.', 7, 25.5)] });
  }
  if (u.host === 'api.bcb.gov.br') {
    if (failDirect) return json({}, 503);
    const code = Number(u.pathname.match(/sgs\.(\d+)/)[1]);
    const base = { 1: 5.4, 10813: 5.39, 432: 14.75, 433: 0.4 }[code];
    const f = (d) => { const [y, m, dd] = d.split('-'); return `${dd}/${m}/${y}`; };
    return json(Array.from({ length: 5 }, (_, i) => ({ data: f(day(-(4 - i))), valor: String((base + i * 0.01).toFixed(4)) })));
  }
  if (/api\.bcra\.gob\.ar/.test(u.host)) {
    const m = u.pathname.match(/monetarias\/(\d+)$/i);
    if (m) {
      const id = Number(m[1]);
      const base = { 1: 45000, 5: 1470, 7: 24, 29: 20, 30: 500, 31: 2200, 40: 36 }[id] ?? 1;
      const step = { 1: 25, 5: 0.25, 7: 0.01, 30: 0.5, 31: 2.5, 40: 0.05 }[id] ?? 0.01;
      // BADLAR en orden ascendente (el resto descendente): el servidor no debe asumir el orden
      return json({ results: [{ idVariable: id, detalle: series(id, base, step, id === 7 ? 'asc' : 'desc') }] });
    }
    return json({ results: CATALOG });
  }
  if (u.host === 'dolarapi.com') {
    const f = new Date().toISOString();
    return json([
      { casa: 'oficial', compra: 1500, venta: 1550, fechaActualizacion: f }, { casa: 'blue', compra: 1530, venta: 1565, fechaActualizacion: f },
      { casa: 'bolsa', compra: 1535, venta: 1545, fechaActualizacion: f }, { casa: 'contadoconliqui', compra: 1600, venta: 1620, fechaActualizacion: f },
      { casa: 'tarjeta', compra: 1900, venta: 2015, fechaActualizacion: f }, { casa: 'cripto', compra: 1600, venta: 1630, fechaActualizacion: f },
      { casa: 'mayorista', compra: 1480, venta: 1490, fechaActualizacion: f }]);
  }
  if (u.host === 'www.bna.com.ar' && u.pathname.includes('Monedasv2')) return html('<table><tr><td>Dolar U.S.A</td><td>1.520,00</td><td>1.570,00</td></tr></table>');
  if (u.host === 'www.bna.com.ar' && u.pathname.includes('Divisasv2')) return html('<table><tr><td>Dolar U.S.A</td><td>1500,50</td><td>1520,50</td></tr></table>');
  if (u.host === 'api.argentinadatos.com') {
    if (u.pathname.endsWith('/inflacion')) return json([{ fecha: '2026-08-31', valor: 1.7 }, { fecha: '2026-09-30', valor: 1.9 }, { fecha: '2026-10-31', valor: 2.4 }]);
    if (u.pathname.endsWith('/inflacionInteranual')) return json([{ fecha: '2026-10-31', valor: 28.1 }]);
    if (u.pathname.endsWith('/plazoFijo')) return json([{ entidad: 'BANCO DE LA NACION ARGENTINA', tnaClientes: 0.215, tnaNoClientes: 0.2 }, { entidad: 'BANCO MACRO S.A.', tnaClientes: 24, tnaNoClientes: 0 }]);
    if (u.pathname.includes('riesgo-pais')) return json(Array.from({ length: 30 }, (_, i) => ({ fecha: day(-(29 - i)), valor: 600 + i })));
  }
  if (u.host.includes('bloomberglinea')) return json({}, 404);
  return real(input, init);
};
