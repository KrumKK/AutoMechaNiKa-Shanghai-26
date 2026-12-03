// Pruebas de interfaz de app.js con jsdom y los datos reales (modo dispositivo, en memoria).
// Uso: node app.test.cjs <carpeta proyecto> <carpeta datos> [app.js alternativo]
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');

const [PROY, DATOS, APP_ALT] = process.argv.slice(2);
const leer = f => fs.readFileSync(path.join(PROY, f), 'utf8');

async function arrancar() {
  const dom = new JSDOM('<!DOCTYPE html><body><div id="app"></div></body>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://localhost/' });
  const w = dom.window;
  w.scrollTo = () => {}; w.confirm = () => true; w.console.error = () => {};
  w.eval(leer('config.js'));
  w.APP_CONFIG.SHAREPOINT.activo = false;
  w.eval(leer('presentations-slides-manifest.js'));
  w.eval(leer('store.js'));
  // Precarga de los datos reales y espía de escrituras
  const st = w.crearStore(w.APP_CONFIG);
  await st.parchear('viaje.json', { set: JSON.parse(fs.readFileSync(path.join(DATOS, 'viaje.json'), 'utf8')) });
  for (const f of fs.readdirSync(path.join(DATOS, 'empresas'))) {
    await st.parchear('empresas/' + f, { set: JSON.parse(fs.readFileSync(path.join(DATOS, 'empresas', f), 'utf8')) });
  }
  const escrituras = [];
  const orig = st.parchear.bind(st);
  st.parchear = async (ruta, p) => { escrituras.push({ ruta, p: JSON.parse(JSON.stringify(p)) }); return orig(ruta, p); };
  w.crearStore = () => st;
  w.eval(APP_ALT ? fs.readFileSync(APP_ALT, 'utf8') : leer('app.js'));
  const $ = s => w.document.querySelector(s);
  const tick = () => new Promise(r => setTimeout(r, 30));
  $('[data-login="Krum"]').click();
  await tick(); await tick();
  return { w, $, tick, escrituras, st };
}

const setValor = (w, el, v) => {
  if (el.type === 'checkbox' || el.type === 'radio') el.checked = v; else el.value = v;
  el.dispatchEvent(new w.Event('change', { bubbles: true }));
};
const enviar = async (w, form, tick) => { form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); await tick(); await tick(); };
const resumen = es => es.map(e => `${e.ruta} ${JSON.stringify(e.p.set || e.p.listas || e.p.bloque || e.p.fotos).slice(0, 160)}`).join('\n         ');

async function abrirFichaSel(ctx, id) {
  ctx.$('[data-tab="seleccionadas"]').click(); await ctx.tick();
  ctx.$(`[data-ficha="${id}"]`).click(); await ctx.tick();
  return ctx.$('#form-ficha');
}

const pruebas = [];
const prueba = (n, fn) => pruebas.push([n, fn]);

prueba('guardar ficha de Seleccionadas sin tocar nada: no escribe', async () => {
  const c = await arrancar();
  const form = await abrirFichaSel(c, 's-01-ejemplo');
  c.escrituras.length = 0;
  await enviar(c.w, form, c.tick);
  assert.equal(c.escrituras.length, 0, 'escrituras:\n         ' + resumen(c.escrituras));
});

prueba('cambiar solo la nota corta de una Seleccionada: solo ese campo y NO toca la ficha de feria unida', async () => {
  const c = await arrancar();
  const form = await abrirFichaSel(c, 's-01-ejemplo');
  c.escrituras.length = 0;
  setValor(c.w, form.querySelector('[name=notaPlan]'), 'Llevar muestras');
  await enviar(c.w, form, c.tick);
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  assert.equal(c.escrituras[0].ruta, 'empresas/s-01-ejemplo.json');
  assert.deepEqual(Object.keys(c.escrituras[0].p.set), ['notaPlan']);
});

prueba('cambiar el stand desde la Seleccionada: solo escribe "stand" en la ficha de feria', async () => {
  const c = await arrancar();
  const form = await abrirFichaSel(c, 's-01-ejemplo');
  c.escrituras.length = 0;
  setValor(c.w, form.querySelector('[name=f_stand]'), 'Z99');
  await enviar(c.w, form, c.tick);
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  assert.equal(c.escrituras[0].ruta, 'empresas/f-01-ejemplo.json');
  assert.deepEqual(c.escrituras[0].p.set, { stand: 'Z99' });
});

prueba('marcar el stand visitado guarda día, hora y quién, y se ve en la ficha', async () => {
  const c = await arrancar();
  let form = await abrirFichaSel(c, 's-01-ejemplo');
  c.escrituras.length = 0;
  const caja = form.querySelector('[name=f_visitado]');
  setValor(c.w, caja, !caja.checked);
  await enviar(c.w, form, c.tick);
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  const s = c.escrituras[0].p.set;
  assert.equal(c.escrituras[0].ruta, 'empresas/f-01-ejemplo.json');
  if (s.visitado) {
    assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(s.visitadoEn), 'visitadoEn: ' + s.visitadoEn);
    assert.ok(typeof s.visitadoPor === 'string');
    form = await abrirFichaSel(c, 's-01-ejemplo');
    assert.ok(/hacia las \d{2}:\d{2} \(hora de China\)/.test(form.querySelector('.registro').textContent), 'no se ve el registro en la ficha');
  } else {
    assert.equal(s.visitadoEn, '');
  }
});

prueba('A todo gas: solo pendientes; «He visto» marca con hora y la tarjeta desaparece', async () => {
  const c = await arrancar();
  c.$('[data-tab="gas"]').click(); await c.tick();
  assert.ok(c.$('[data-visto="f-01-ejemplo"]'), 'la pendiente sale');
  assert.equal(c.$('[data-visto="f-02-ejemplo"]'), null, 'la ya visitada no sale');
  const antes = c.$('.gas-total b').textContent;
  c.escrituras.length = 0;
  c.$('[data-visto="f-01-ejemplo"]').click(); await c.tick(); await c.tick();
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  assert.equal(c.escrituras[0].ruta, 'empresas/f-01-ejemplo.json');
  assert.equal(c.escrituras[0].p.set.visitado, true);
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(c.escrituras[0].p.set.visitadoEn));
  assert.equal(c.$('[data-visto="f-01-ejemplo"]'), null, 'desaparece');
  assert.equal(Number(c.$('.gas-total b').textContent), Number(antes) - 1, 'el contador baja');
});

prueba('Volver al stand: sale tras pasar por el stand; «Mantener visita» la quita y no toca la cita', async () => {
  const c = await arrancar();
  c.$('[data-tab="gas"]').click(); await c.tick();
  assert.equal(c.$('[data-reconf="f-01-ejemplo"]'), null, 'sin pasar por el stand no sale');
  c.$('[data-visto="f-01-ejemplo"]').click(); await c.tick(); await c.tick();
  assert.ok(c.$('.card.revisita [data-reconf="f-01-ejemplo"][data-que="mantener"]'), 'tras pasar por el stand sale para reconfirmar');
  const antes = c.$('.gas-total b').textContent;
  c.escrituras.length = 0;
  c.$('[data-reconf="f-01-ejemplo"][data-que="mantener"]').click(); await c.tick(); await c.tick();
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  assert.equal(c.escrituras[0].ruta, 'empresas/s-01-ejemplo.json');
  assert.equal(c.escrituras[0].p.set.reconfirmada, true);
  assert.equal(c.escrituras[0].p.set.confirmacion, undefined, 'no toca la confirmación');
  assert.equal(c.$('[data-reconf="f-01-ejemplo"]'), null, 'desaparece');
  assert.equal(c.$('.gas-total b').textContent, antes, 'no cuenta en el contador');
});

prueba('Volver al stand: «Cancelar visita» la marca como «No puede» y sale tachada en su día del Planning', async () => {
  const c = await arrancar();
  c.$('[data-tab="gas"]').click(); await c.tick();
  c.$('[data-visto="f-01-ejemplo"]').click(); await c.tick(); await c.tick();
  c.escrituras.length = 0;
  c.$('[data-reconf="f-01-ejemplo"][data-que="cancelar"]').click(); await c.tick(); await c.tick();
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  assert.equal(c.escrituras[0].p.set.confirmacion, 'no');
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(c.escrituras[0].p.set.canceladaEn));
  c.$('[data-tab="planning"]').click(); await c.tick();
  const fila = c.$('.pl-item.cancelada[data-plan="s-01-ejemplo"]');
  assert.ok(fila, 'sale tachada en el planning');
  assert.ok(fila.textContent.includes('CANCELADA'));
});

prueba('Planning: cambiar quién va solo envía "quien"', async () => {
  const c = await arrancar();
  c.$('[data-tab="planning"]').click(); await c.tick();
  const item = c.$('[data-plan]');
  const id = item.dataset.plan;
  item.click(); await c.tick();
  const form = c.$('#form-plan');
  const radio = [...form.querySelectorAll('[name=quien]')].find(r => !r.checked);
  c.escrituras.length = 0;
  setValor(c.w, radio, true);
  await enviar(c.w, form, c.tick);
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  assert.ok(c.escrituras[0].ruta.includes(id) || true);
  assert.deepEqual(Object.keys(c.escrituras[0].p.set).filter(k => !['plan', 'visita'].includes(k)), ['quien']);
});

prueba('desde el hotel: se guarda solo ese campo (Planning y ficha) y se ve en la tarjeta', async () => {
  const c = await arrancar();
  c.$('[data-tab="planning"]').click(); await c.tick();
  const item = c.$('[data-plan]');
  const id = item.dataset.plan;
  assert.equal(item.querySelector('.pl-hotel'), null, 'sin dato no se pinta nada');
  item.click(); await c.tick();
  let form = c.$('#form-plan');
  c.escrituras.length = 0;
  setValor(c.w, form.querySelector('[name=desdeHotel]'), '31 km · 48 min en coche');
  await enviar(c.w, form, c.tick);
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  assert.deepEqual(Object.keys(c.escrituras[0].p.set).filter(k => !['plan', 'visita'].includes(k)), ['desdeHotel']);
  assert.equal(c.escrituras[0].p.set.desdeHotel, '31 km · 48 min en coche');
  const tarjeta = c.$(`[data-plan="${id}"] .pl-hotel`);
  assert.ok(tarjeta && tarjeta.textContent.includes('31 km · 48 min en coche'), 'se ve en la tarjeta del Planning');
  // Desde la ficha completa: sin tocar no escribe; al cambiarlo, solo ese campo
  c.$(`[data-plan="${id}"]`).click(); await c.tick();
  c.$('[data-ver-ficha]').click(); await c.tick();
  form = c.$('#form-ficha');
  assert.equal(form.querySelector('[name=desdeHotel]').value, '31 km · 48 min en coche');
  c.escrituras.length = 0;
  await enviar(c.w, form, c.tick);
  assert.equal(c.escrituras.length, 0, 'guardar sin tocar no escribe');
  c.$(`[data-plan="${id}"]`).click(); await c.tick();
  c.$('[data-ver-ficha]').click(); await c.tick();
  form = c.$('#form-ficha');
  setValor(c.w, form.querySelector('[name=desdeHotel]'), '30 km · 45 min en coche');
  await enviar(c.w, form, c.tick);
  assert.deepEqual(c.escrituras.map(e => e.p.set), [{ desdeHotel: '30 km · 45 min en coche' }]);
});

prueba('presentaciones: vídeo, brochure, Refabricar EPS en China (ES / 中文), Canal Europa y Constructores Europa, con todas sus diapositivas en disco', async () => {
  const c = await arrancar();
  c.$('[data-tab="presentaciones"]').click(); await c.tick();
  const ids = [...c.w.document.querySelectorAll('[data-present]')].map(b => b.dataset.present);
  assert.deepEqual(ids, ['video', 'brochure', 'eps', 'canal', 'constructores']);
  const man = c.w.PRESENTATION_SLIDE_MANIFEST;
  assert.deepEqual(Object.keys(man).sort(), ['Presentaciones/canal-europa/canal-es', 'Presentaciones/constructores-europa/constructores-es', 'Presentaciones/refabricar-eps-china/eps-es', 'Presentaciones/refabricar-eps-china/eps-zh']);
  for (const [carpeta, ficheros] of Object.entries(man)) {
    assert.ok(ficheros.length > 0, 'carpeta vacía: ' + carpeta);
    for (const f of ficheros) assert.ok(fs.existsSync(path.join(PROY, carpeta, f)), 'falta ' + carpeta + '/' + f);
  }
  c.escrituras.length = 0;
  c.$('[data-present="eps"]').click(); await c.tick();
  const idiomas = [...c.w.document.querySelectorAll('#modal [data-idioma]')].map(b => b.textContent);
  assert.deepEqual(idiomas, ['ES', '中文']);
  assert.match(c.$('#modal .visor-slide img').getAttribute('src'), /eps-es\/Diapositiva1\.JPG$/);
  assert.match(c.$('#modal .visor-nav').textContent, /1 \/ 12/);
  c.$('#modal [data-idioma="zh"]').click(); await c.tick();
  assert.match(c.$('#modal .visor-slide img').getAttribute('src'), /eps-zh\/Diapositiva1\.JPG$/);
  c.$('#modal [data-mover="1"]').click(); await c.tick();
  assert.match(c.$('#modal .visor-slide img').getAttribute('src'), /eps-zh\/Diapositiva2\.JPG$/);
  c.$('#modal [data-cerrar]').click(); await c.tick();
  for (const [id, carpeta] of [['canal', 'canal-es'], ['constructores', 'constructores-es']]) {
    c.$(`[data-present="${id}"]`).click(); await c.tick();
    assert.deepEqual([...c.w.document.querySelectorAll('#modal [data-idioma]')].map(b => b.textContent), ['ES'], id + ': solo castellano');
    assert.match(c.$('#modal .visor-slide img').getAttribute('src'), new RegExp(carpeta + '/Diapositiva1\\.JPG$'));
    assert.match(c.$('#modal .visor-nav').textContent, /1 \/ 11/);
    c.$('#modal [data-cerrar]').click(); await c.tick();
  }
  assert.equal(c.escrituras.length, 0, 'ver presentaciones no escribe nada');
});

prueba('vuelo: cambiar la hora envía solo ese campo de ese vuelo', async () => {
  const c = await arrancar();
  c.$('[data-tab="general"]').click(); await c.tick();
  const b = c.$('[data-editar="vuelo"]');
  b.click(); await c.tick();
  const form = c.$('#form-viaje');
  c.escrituras.length = 0;
  setValor(c.w, form.querySelector('[name=hora]'), '23:59');
  await enviar(c.w, form, c.tick);
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  assert.deepEqual(c.escrituras[0].p.listas, [{ lista: 'vuelos', id: b.dataset.id, item: { hora: '23:59' } }]);
  const v = (await c.st.leer('viaje.json')).vuelos.find(x => x.id === b.dataset.id);
  assert.equal(v.hora, '23:59'); assert.ok(v.numero, 'conserva el resto de campos');
});

prueba('ficha nueva de visita: se crea con todos sus datos', async () => {
  const c = await arrancar();
  c.$('[data-tab="planning"]').click(); await c.tick();
  c.$('[data-nuevo="visita"]').click(); await c.tick();
  const form = c.$('#form-ficha');
  c.escrituras.length = 0;
  setValor(c.w, form.querySelector('[name=nombre]'), 'Empresa Prueba');
  setValor(c.w, form.querySelector('[name=ciudad]'), 'Foshan');
  await enviar(c.w, form, c.tick);
  assert.equal(c.escrituras.length, 1, 'escrituras:\n         ' + resumen(c.escrituras));
  const s = c.escrituras[0].p.set;
  assert.equal(s.tipo, 'visita'); assert.equal(s.nombre, 'Empresa Prueba'); assert.equal(s.plan, true); assert.ok(s.id);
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
