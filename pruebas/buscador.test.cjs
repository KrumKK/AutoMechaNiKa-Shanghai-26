// Buscador de empresas: es solo de lectura, abre la ficha correcta y no afecta a cómo se guardan los datos.
// Uso: node buscador.test.cjs <carpeta proyecto> <carpeta datos>
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');

const [PROY, DATOS] = process.argv.slice(2);
const leer = f => fs.readFileSync(path.join(PROY, f), 'utf8');

async function arrancar() {
  const dom = new JSDOM('<!DOCTYPE html><body><div id="app"></div></body>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://localhost/' });
  const w = dom.window;
  w.scrollTo = () => {}; w.confirm = () => true; w.console.error = () => {};
  w.eval(leer('config.js'));
  w.APP_CONFIG.SHAREPOINT.activo = false;
  w.eval(leer('presentations-slides-manifest.js'));
  w.eval(leer('store.js'));
  const st = w.crearStore(w.APP_CONFIG);
  await st.parchear('viaje.json', { set: JSON.parse(fs.readFileSync(path.join(DATOS, 'viaje.json'), 'utf8')) });
  for (const f of fs.readdirSync(path.join(DATOS, 'empresas'))) {
    await st.parchear('empresas/' + f, { set: JSON.parse(fs.readFileSync(path.join(DATOS, 'empresas', f), 'utf8')) });
  }
  const escrituras = [];
  const orig = st.parchear.bind(st);
  st.parchear = async (ruta, p) => { escrituras.push({ ruta, p: JSON.parse(JSON.stringify(p)) }); return orig(ruta, p); };
  const borrados = [];
  const origBorrar = st.borrar.bind(st);
  st.borrar = async r => { borrados.push(r); return origBorrar(r); };
  w.crearStore = () => st;
  w.eval(leer('app.js'));
  const $ = s => w.document.querySelector(s);
  const $$ = s => [...w.document.querySelectorAll(s)];
  const tick = () => new Promise(r => setTimeout(r, 30));
  $('[data-login="Krum"]').click();
  await tick(); await tick();
  return { w, $, $$, tick, escrituras, borrados, st };
}

const escribir = (c, texto) => {
  const inp = c.$('#busca-q');
  inp.value = texto;
  inp.dispatchEvent(new c.w.Event('input', { bubbles: true }));
};
const ids = c => c.$$('#busca-res [data-res]').map(b => b.dataset.res);
const enviar = async (c, form) => { form.dispatchEvent(new c.w.Event('submit', { bubbles: true, cancelable: true })); await c.tick(); await c.tick(); };
const abrir = async c => { c.$('.buscador-barra').click(); await c.tick(); };

const pruebas = [];
const prueba = (n, fn) => pruebas.push([n, fn]);

prueba('la lupa está en todas las pestañas', async () => {
  const c = await arrancar();
  const tabs = c.$$('[data-tab]').map(b => b.dataset.tab);
  assert.ok(tabs.length >= 8, 'pestañas: ' + tabs.join(', '));
  for (const t of tabs) {
    c.$(`.tiles [data-tab="${t}"]`).click(); await c.tick();
    assert.ok(c.$('header [data-accion="buscar"]'), 'falta la lupa de la cabecera en ' + t);
    assert.ok(c.$('.buscador-barra'), 'falta la barra de búsqueda en ' + t);
  }
});

prueba('buscar, escribir y borrar no escribe nada ni repinta la pantalla', async () => {
  const c = await arrancar();
  c.escrituras.length = 0;
  const main = c.$('main');
  await abrir(c);
  const inp = c.$('#busca-q');
  for (const t of ['e', 'ej', 'ejemplo', 'ejemplo fo', '', 'zzz']) escribir(c, t);
  c.$('[data-borrar-busqueda]').click();
  await c.tick();
  assert.equal(c.$('#busca-q'), inp, 'el campo se ha vuelto a crear (se cerraría el teclado)');
  assert.equal(c.$('main'), main, 'la pantalla de fondo se ha repintado');
  assert.equal(c.escrituras.length, 0, 'escrituras: ' + JSON.stringify(c.escrituras));
  assert.equal(c.borrados.length, 0);
  c.$('[data-cerrar]').click(); await c.tick();
  assert.equal(c.escrituras.length, 0);
});

prueba('ficha de feria unida a Seleccionadas: un solo resultado con sus tres pestañas', async () => {
  const c = await arrancar();
  await abrir(c);
  escribir(c, 'ejemplo');
  const r = ids(c);
  assert.ok(r.includes('s-01-ejemplo'), r.join(', '));
  assert.ok(!r.includes('f-01-ejemplo'), 'la ficha de feria unida sale duplicada: ' + r.join(', '));
  const txt = c.$('[data-res="s-01-ejemplo"]').textContent;
  assert.match(txt, /Ruta · Pab\. 1\.1 · Stand A01/);
  assert.match(txt, /Seleccionadas/);
  assert.match(txt, /Planning/);
  // El stand de la ficha de feria lleva a la ficha única
  for (const q of ['A01', '1.1 a01', '1.1A01', 'EJEMPLO FERIA']) { escribir(c, q); assert.deepEqual(ids(c), ['s-01-ejemplo'], q); }
});

prueba('sin tildes ni mayúsculas, por ciudad y por contacto', async () => {
  const c = await arrancar();
  await abrir(c);
  escribir(c, 'canton'); assert.ok(ids(c).includes('v-01-ejemplo'), 'Cantón: ' + ids(c));
  escribir(c, 'SHENZHEN'); assert.deepEqual(ids(c), ['d-01-ejemplo']);
  escribir(c, 'contacto ejemplo'); assert.deepEqual(ids(c), ['s-01-ejemplo']);
  escribir(c, 'b02'); assert.deepEqual(ids(c), ['f-02-ejemplo']);
  escribir(c, 'nada que coincida'); assert.equal(ids(c).length, 0); assert.match(c.$('#busca-res').textContent, /Ninguna empresa/);
});

prueba('el texto buscado no se interpreta como HTML', async () => {
  const c = await arrancar();
  await abrir(c);
  escribir(c, '<img src=x onerror=alert(1)>');
  assert.equal(c.$('#busca-res img'), null);
  assert.match(c.$('#busca-res').textContent, /<img src=x/);
});

prueba('abrir desde el buscador y guardar sin tocar nada: no escribe', async () => {
  const c = await arrancar();
  await abrir(c);
  escribir(c, 'A01');
  c.$('[data-res="s-01-ejemplo"]').click(); await c.tick();
  const form = c.$('#form-ficha');
  assert.ok(form, 'no se abre la ficha');
  assert.equal(c.$('#busca-q'), null, 'la hoja del buscador sigue abierta');
  assert.equal(form.querySelector('[name=nombre]').value, 'Ejemplo Seleccionada');
  assert.equal(form.querySelector('[name=f_stand]').value, 'A01', 'datos de feria de la ficha unida');
  c.escrituras.length = 0;
  await enviar(c, form);
  assert.equal(c.escrituras.length, 0, JSON.stringify(c.escrituras));
});

prueba('cambiar un dato desde el buscador: se guarda solo ese campo en su ficha', async () => {
  const c = await arrancar();
  await abrir(c);
  escribir(c, 'b02');
  c.$('[data-res="f-02-ejemplo"]').click(); await c.tick();
  const form = c.$('#form-ficha');
  c.escrituras.length = 0;
  const campo = form.querySelector('[name=f_stand]');
  campo.value = 'B03'; campo.dispatchEvent(new c.w.Event('change', { bubbles: true }));
  await enviar(c, form);
  assert.deepEqual(c.escrituras.map(e => [e.ruta, e.p.set]), [['empresas/f-02-ejemplo.json', { stand: 'B03' }]]);
  // Y queda igual que si se hubiera abierto desde la Ruta
  const doc = await c.st.leer('empresas/f-02-ejemplo.json');
  assert.equal(doc.stand, 'B03'); assert.equal(doc.pabellon, '2.1'); assert.equal(doc.nombre, 'OTRA FERIA LTD');
});

prueba('stand de la ficha unida cambiado desde el buscador: va a la ficha de feria, no a la Seleccionada', async () => {
  const c = await arrancar();
  await abrir(c);
  escribir(c, 'ejemplo seleccionada');
  c.$('[data-res="s-01-ejemplo"]').click(); await c.tick();
  const form = c.$('#form-ficha');
  c.escrituras.length = 0;
  const campo = form.querySelector('[name=f_stand]');
  campo.value = 'A09'; campo.dispatchEvent(new c.w.Event('change', { bubbles: true }));
  await enviar(c, form);
  assert.deepEqual(c.escrituras.map(e => [e.ruta, e.p.set]), [['empresas/f-01-ejemplo.json', { stand: 'A09' }]]);
});

prueba('la búsqueda se recuerda al volver a abrir la lupa', async () => {
  const c = await arrancar();
  await abrir(c);
  escribir(c, 'shenzhen');
  c.$('[data-cerrar]').click(); await c.tick();
  c.$('header [data-accion="buscar"]').click(); await c.tick();
  assert.equal(c.$('#busca-q').value, 'shenzhen');
  assert.deepEqual(ids(c), ['d-01-ejemplo']);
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
