// Arranque en modo SharePoint con copia local: pinta al momento y repinta al llegar cambios.
// Usa un store simulado con la misma interfaz (lo que se prueba aquí es app.js).
const { JSDOM } = require('jsdom');
const fs = require('fs'), path = require('path');
const assert = require('assert/strict');
const [PROY, DATOS] = process.argv.slice(2);
const leer = f => fs.readFileSync(path.join(PROY, f), 'utf8');
const espera = ms => new Promise(r => setTimeout(r, ms));

function arrancar({ conCopia, retardo = 300, modal = false }) {
  const dom = new JSDOM('<!DOCTYPE html><body><div id="app"></div></body>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://localhost/' });
  const w = dom.window; w.scrollTo = () => {}; w.console.error = () => {}; w.console.warn = () => {};
  w.eval(leer('config.js')); w.eval(leer('presentations-slides-manifest.js'));
  const docs = new Map();
  if (conCopia) {
    docs.set('viaje.json', JSON.parse(fs.readFileSync(path.join(DATOS, 'viaje.json'), 'utf8')));
    for (const f of fs.readdirSync(path.join(DATOS, 'empresas'))) docs.set('empresas/' + f, JSON.parse(fs.readFileSync(path.join(DATOS, 'empresas', f), 'utf8')));
  }
  const ctl = { iniciado: false, sincronizaciones: 0 };
  const st = {
    modo: 'sharepoint', onEstado() {},
    async iniciar() {
      await espera(retardo);
      // El servidor trae una ficha nueva
      docs.set('empresas/zz-servidor.json', { id: 'zz-servidor', tipo: 'seleccionada', nombre: 'Llegada del servidor' });
      if (!conCopia) docs.set('viaje.json', { vuelos: [], hoteles: [] });
      ctl.iniciado = true;
      return { cambios: 1 };
    },
    async sincronizar() { ctl.sincronizaciones++; return { cambios: 0 }; },
    async leer(r) { return docs.get(r) || null; },
    async listar(p) { return [...docs].filter(([k]) => k.startsWith(p)).map(([, v]) => JSON.parse(JSON.stringify(v))); },
    async parchear() {}, hayPendientes: async () => false
  };
  w.crearStore = () => st;
  w.eval(leer('app.js'));
  return { w, ctl, $: s => w.document.querySelector(s) };
}

const pruebas = [];
const prueba = (n, fn) => pruebas.push([n, fn]);

prueba('con copia local: pinta antes de que termine la sincronización y repinta al llegar cambios', async () => {
  const c = arrancar({ conCopia: true });
  c.$('[data-login="Krum"]').click();
  await espera(40);
  assert.ok(c.$('[data-tab]'), 'la app ya está pintada');
  assert.equal(c.ctl.iniciado, false, 'la sincronización sigue en curso');
  c.$('[data-tab="seleccionadas"]').click();
  assert.ok(!c.w.document.body.textContent.includes('Llegada del servidor'));
  await espera(400);
  assert.ok(c.w.document.body.textContent.includes('Llegada del servidor'), 'repintado con lo nuevo');
});

prueba('con una ficha abierta: no repinta hasta cerrarla', async () => {
  const c = arrancar({ conCopia: true });
  c.$('[data-login="Krum"]').click();
  await espera(40);
  c.$('[data-tab="seleccionadas"]').click();
  c.$('[data-ficha]').click();
  await espera(20);
  assert.ok(c.$('#modal'), 'ficha abierta');
  await espera(400);
  assert.ok(c.$('#modal'), 'la ficha sigue abierta, sin repintar debajo');
  assert.ok(!c.w.document.querySelector('main').textContent.includes('Llegada del servidor'));
  c.$('#modal [data-cerrar]').click();
  await espera(50);
  if (c.$('#modal')) throw new Error('no se pudo cerrar la ficha en la prueba');
  assert.ok(c.w.document.body.textContent.includes('Llegada del servidor'), 'repinta al cerrar');
});

prueba('con el buscador abierto: no repinta mientras se escribe y lo nuevo aparece al cerrarlo', async () => {
  const c = arrancar({ conCopia: true });
  c.$('[data-login="Krum"]').click();
  await espera(40);
  c.$('[data-tab="seleccionadas"]').click();
  c.$('.buscador-barra').click();
  const inp = c.$('#busca-q');
  inp.value = 'ejemplo'; inp.dispatchEvent(new c.w.Event('input', { bubbles: true }));
  await espera(400);
  assert.equal(c.$('#busca-q'), inp, 'el buscador sigue abierto con el mismo campo');
  assert.equal(inp.value, 'ejemplo');
  assert.ok(!c.w.document.querySelector('main').textContent.includes('Llegada del servidor'));
  c.$('#modal [data-cerrar]').click();
  await espera(50);
  assert.ok(c.w.document.body.textContent.includes('Llegada del servidor'), 'repinta al cerrar');
  // Y al volver a abrir la lupa ya se encuentra lo que llegó del servidor
  c.$('.buscador-barra').click();
  const inp2 = c.$('#busca-q');
  inp2.value = 'llegada'; inp2.dispatchEvent(new c.w.Event('input', { bubbles: true }));
  assert.ok(c.$('[data-res="zz-servidor"]'), 'la ficha nueva aparece en el buscador');
});

prueba('primera vez (sin copia): espera a la sincronización antes de pintar', async () => {
  const c = arrancar({ conCopia: false });
  c.$('[data-login="Krum"]').click();
  await espera(40);
  assert.ok(!c.$('[data-tab]'), 'muestra "Cargando…"');
  await espera(400);
  assert.ok(c.$('[data-tab]'));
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
