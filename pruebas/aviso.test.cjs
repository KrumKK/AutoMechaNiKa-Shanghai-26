// Aviso de cambios no guardados: se muestra con el nombre de la ficha y los botones funcionan.
const { JSDOM } = require('jsdom');
const fs = require('fs'), path = require('path');
const assert = require('assert/strict');
const [PROY, DATOS] = process.argv.slice(2);
const leer = f => fs.readFileSync(path.join(PROY, f), 'utf8');
const espera = ms => new Promise(r => setTimeout(r, ms));

async function arrancar(cola) {
  const dom = new JSDOM('<!DOCTYPE html><body><div id="app"></div></body>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://localhost/' });
  const w = dom.window; w.scrollTo = () => {}; w.console.error = () => {}; w.console.warn = () => {}; w.confirm = () => true;
  w.eval(leer('config.js')); w.eval(leer('presentations-slides-manifest.js'));
  const docs = new Map([['viaje.json', JSON.parse(fs.readFileSync(path.join(DATOS, 'viaje.json'), 'utf8'))]]);
  for (const f of fs.readdirSync(path.join(DATOS, 'empresas'))) docs.set('empresas/' + f, JSON.parse(fs.readFileSync(path.join(DATOS, 'empresas', f), 'utf8')));
  const llamadas = [];
  const st = {
    modo: 'sharepoint', onEstado() {},
    async iniciar() { return { cambios: 0 }; }, async sincronizar() { return { cambios: 0 }; },
    async leer(r) { return docs.get(r) || null; },
    async listar(p) { return [...docs].filter(([k]) => k.startsWith(p)).map(([, v]) => v); },
    async parchear() {}, hayPendientes: async () => cola.pendientes > 0,
    async estadoCola() { return cola; },
    async reintentarApartado(c) { llamadas.push(['reintentar', c]); cola.apartados = cola.apartados.filter(a => a.clave !== c); },
    async descartarApartado(c) { llamadas.push(['descartar', c]); cola.apartados = cola.apartados.filter(a => a.clave !== c); }
  };
  w.crearStore = () => st;
  w.eval(leer('app.js'));
  w.document.querySelector('[data-login="Krum"]').click();
  await espera(60);
  return { w, llamadas, $: s => w.document.querySelector(s) };
}

const pruebas = [];
const prueba = (n, fn) => pruebas.push([n, fn]);

prueba('cambio apartado: aviso con nombre de la ficha, campos y motivo; reintentar y descartar', async () => {
  const cola = { pendientes: 0, desde: null, error: null, apartados: [
    { clave: 'k1', ruta: 'empresas/f-01-ejemplo.json', motivo: 'Escritura HTTP 400', cambio: { tipo: 'parche', ruta: 'empresas/f-01-ejemplo.json', parche: { set: { stand: 'Z9' } } } },
    { clave: 'k2', ruta: 'empresas/borrada.json', motivo: 'la ficha ya no existe en SharePoint', cambio: { tipo: 'parche', ruta: 'empresas/borrada.json', parche: { usuario: 'Krum', bloque: { texto: 'x' } } } }
  ] };
  const c = await arrancar(cola);
  const aviso = c.$('#aviso-cola').textContent;
  assert.match(aviso, /2 cambios que no se han podido guardar/);
  const nombre = JSON.parse(fs.readFileSync(path.join(DATOS, 'empresas', 'f-01-ejemplo.json'), 'utf8')).nombre;
  assert.ok(aviso.includes(nombre + ' (stand)'), aviso);
  assert.ok(aviso.includes('Ficha borrada (notas)'), aviso);
  assert.match(aviso, /HTTP 400/);
  c.$('[data-apartado-reintentar="k1"]').click(); await espera(30);
  c.$('[data-apartado-descartar="k2"]').click(); await espera(30);
  assert.deepEqual(c.llamadas, [['reintentar', 'k1'], ['descartar', 'k2']]);
  assert.equal(c.$('#aviso-cola').textContent.trim(), '', 'el aviso desaparece');
});

prueba('pendientes que fallan hace más de 10 min con conexión: aviso; si hace poco, nada', async () => {
  const cola = { pendientes: 3, desde: Date.now() - 25 * 60000, error: { mensaje: 'Escritura HTTP 503' }, apartados: [] };
  const c = await arrancar(cola);
  assert.match(c.$('#aviso-cola').textContent, /3 cambios sin enviar a SharePoint desde hace 25 min/);
  cola.desde = Date.now() - 60000;
  c.$('[data-tab="general"]').click(); await espera(20);
  assert.equal(c.$('#aviso-cola').textContent.trim(), '');
});

(async () => {
  let fallos = 0;
  for (const [n, fn] of pruebas) {
    try { await fn(); console.log('OK   ', n); }
    catch (e) { fallos++; console.log('FALLO', n, '\n      ', e.message); }
  }
  console.log(`\n${pruebas.length - fallos}/${pruebas.length} pruebas correctas`);
  process.exit(fallos ? 1 : 0);
})();
