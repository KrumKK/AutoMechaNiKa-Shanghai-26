// Pruebas de store.js (modo SharePoint) contra un Graph simulado con eTags.
// Uso: node store.test.mjs <ruta a store.js>
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const SRC = readFileSync(process.argv[2], 'utf8');
const F = 'FOLDER';

// ---------- Servidor Graph simulado ----------
function crearServidor({ rechazaIfMatch = false, latencia = 0, pagina = 0 } = {}) {
  const files = new Map();   // ruta -> { body, etag }
  let n = 0;
  const log = [];
  const stats = { tokens: 0, enCurso: 0, maxEnCurso: 0 };
  const nuevoEtag = () => `"{ETAG},${++n}"`;
  const json = (status, obj) => ({ ok: status < 300, status, json: async () => obj, blob: async () => obj });
  async function fetch(url, o = {}) {
    if (url.includes('getToken')) { stats.tokens++; await new Promise(r => setTimeout(r, 20)); return json(200, { access_token: 't', expires_in: 3600 }); }
    stats.enCurso++; stats.maxEnCurso = Math.max(stats.maxEnCurso, stats.enCurso);
    try { if (latencia) await new Promise(r => setTimeout(r, latencia)); return await atender(url, o); }
    finally { stats.enCurso--; }
  }
  async function atender(url, o) {
    const metodo = o.method || 'GET';
    const u = new URL(url);
    const p = decodeURIComponent(u.pathname);
    log.push(metodo + ' ' + p + u.search);
    const m = p.match(new RegExp(`/items/${F}(?::/(.*?))?(:/content|:?/children|:)?$`));
    if (!m) return json(400, { error: 'ruta ' + p });
    const ruta = m[1] || '';
    const sufijo = m[2] || '';
    const forzado = api.falla && api.falla(metodo, ruta);
    if (forzado) return json(forzado, { error: 'forzado' });
    if (sufijo.endsWith('children')) {
      const pre = ruta ? ruta + '/' : '';
      const value = [...files.entries()].filter(([k]) => k.startsWith(pre) && !k.slice(pre.length).includes('/'))
        .map(([k, f]) => ({ name: k.slice(pre.length), eTag: f.etag, file: {} }));
      if (pagina) {
        const desde = Number(u.searchParams.get('$skiptoken') || 0);
        const sig = desde + pagina < value.length ? new URL(url) : null;
        if (sig) sig.searchParams.set('$skiptoken', desde + pagina);
        return json(200, { value: value.slice(desde, desde + pagina), ...(sig ? { '@odata.nextLink': sig.toString() } : {}) });
      }
      return json(200, { value });
    }
    if (sufijo === ':/content' && metodo === 'GET') {
      const f = files.get(ruta);
      return f ? json(200, JSON.parse(f.body)) : json(404, {});
    }
    if (sufijo === ':/content' && metodo === 'PUT') {
      const f = files.get(ruta);
      const im = o.headers && o.headers['If-Match'];
      if (im && rechazaIfMatch) return json(400, { error: 'bad if-match' });
      if (im && (!f || f.etag !== im)) return json(412, {});
      if (u.search.includes('conflictBehavior=fail') && f) return json(409, {});
      const etag = nuevoEtag();
      files.set(ruta, { body: o.body, etag });
      return json(200, { eTag: etag, webUrl: 'x' });
    }
    if (metodo === 'GET') { // metadatos
      const f = files.get(ruta);
      return f ? json(200, { eTag: f.etag }) : json(404, {});
    }
    if (metodo === 'DELETE') { files.delete(ruta); return json(204, {}); }
    return json(400, {});
  }
  const api = {
    falla: null, // (metodo, ruta) => status HTTP a devolver, o null
    fetch, files, log, stats,
    put(ruta, doc) { files.set(ruta, { body: JSON.stringify(doc), etag: nuevoEtag() }); },
    get(ruta) { const f = files.get(ruta); return f && JSON.parse(f.body); }
  };
  return api;
}

// Un "dispositivo": una carga independiente de store.js (memoria propia)
function dispositivo(srv) {
  const listeners = {};
  const ctx = {
    window: { addEventListener: (ev, fn) => { listeners[ev] = fn; } },
    navigator: { onLine: true },
    fetch: (...a) => srv.fetch(...a),
    AbortController, setTimeout, clearTimeout, URL, console,
    setInterval: () => 0,
    indexedDB: undefined // fuerza el respaldo en memoria
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const st = ctx.window.crearStore({ SHAREPOINT: { activo: true, tokenEndpoint: 'https://x/api/getToken', driveId: 'D', carpetaId: F } });
  st.onEstado(() => {});
  return st;
}
const esperarCola = async st => { for (let i = 0; i < 200 && await st.hayPendientes(); i++) await new Promise(r => setTimeout(r, 5)); assert.equal(await st.hayPendientes(), false, 'la cola debe vaciarse'); };
const puts = srv => srv.log.filter(l => l.startsWith('PUT')).length;

const pruebas = [];
const prueba = (nombre, fn) => pruebas.push([nombre, fn]);

prueba('dos usuarios cambian campos distintos de la misma ficha: se conservan ambos (412 + relectura)', async () => {
  const srv = crearServidor();
  srv.put('empresas/a.json', { id: 'a', nombre: 'A', fecha: '2026-12-10', quien: 'Juntos' });
  const krum = dispositivo(srv), oscar = dispositivo(srv);
  await krum.iniciar(); await oscar.iniciar();
  await krum.parchear('empresas/a.json', { set: { fecha: '2026-12-12' } });
  await esperarCola(krum);
  // Óscar tiene en caché la versión anterior (eTag viejo): su escritura debe fallar con 412, releer y combinar
  await oscar.parchear('empresas/a.json', { set: { quien: 'Óscar' } });
  await esperarCola(oscar);
  const d = srv.get('empresas/a.json');
  assert.equal(d.fecha, '2026-12-12', 'no se pierde el cambio de Krum');
  assert.equal(d.quien, 'Óscar');
  assert.ok(srv.log.some(l => l.includes('?$select=eTag')), 'debe haber relectura tras 412');
});

prueba('notas de cada usuario: no se pisan entre sí', async () => {
  const srv = crearServidor();
  srv.put('empresas/a.json', { id: 'a', usuarios: {} });
  const krum = dispositivo(srv), oscar = dispositivo(srv);
  await krum.iniciar(); await oscar.iniciar();
  await krum.parchear('empresas/a.json', { usuario: 'Krum', bloque: { texto: 'K' } });
  await oscar.parchear('empresas/a.json', { usuario: 'Óscar', bloque: { texto: 'O' } });
  await esperarCola(krum); await esperarCola(oscar);
  const d = srv.get('empresas/a.json');
  assert.equal(d.usuarios.Krum.texto, 'K'); assert.equal(d.usuarios['Óscar'].texto, 'O');
});

prueba('parche sin cambios reales: no se escribe nada', async () => {
  const srv = crearServidor();
  srv.put('empresas/a.json', { id: 'a', quien: 'Juntos' });
  const k = dispositivo(srv); await k.iniciar();
  const antes = puts(srv);
  await k.parchear('empresas/a.json', { set: { quien: 'Juntos' } });
  await k.parchear('empresas/a.json', { set: {} });
  await esperarCola(k);
  assert.equal(puts(srv), antes, 'sin PUT');
});

prueba('fotos desde dos dispositivos del mismo usuario: se suman', async () => {
  const srv = crearServidor();
  srv.put('empresas/a.json', { id: 'a', usuarios: { Krum: { fotos: [{ ruta: 'f0' }] } } });
  const movil = dispositivo(srv), pc = dispositivo(srv);
  await movil.iniciar(); await pc.iniciar();
  await movil.parchear('empresas/a.json', { usuario: 'Krum', fotos: { add: [{ ruta: 'f1' }] } });
  await esperarCola(movil);
  await pc.parchear('empresas/a.json', { usuario: 'Krum', fotos: { add: [{ ruta: 'f2' }], quitar: ['f0'] } });
  await esperarCola(pc);
  assert.deepEqual(srv.get('empresas/a.json').usuarios.Krum.fotos.map(f => f.ruta), ['f1', 'f2']);
});

prueba('vuelos: alta y edición simultáneas de usuarios distintos no se pisan', async () => {
  const srv = crearServidor();
  srv.put('viaje.json', { vuelos: [{ id: 'v1', numero: 'MU710', hora: '10:00' }], hoteles: [] });
  const krum = dispositivo(srv), oscar = dispositivo(srv);
  await krum.iniciar(); await oscar.iniciar();
  await krum.parchear('viaje.json', { listas: [{ lista: 'vuelos', id: 'v2', item: { numero: 'CA907' } }] });
  await esperarCola(krum);
  await oscar.parchear('viaje.json', { listas: [{ lista: 'vuelos', id: 'v1', item: { hora: '11:30' } }] });
  await esperarCola(oscar);
  const v = srv.get('viaje.json').vuelos;
  assert.deepEqual(v.map(x => x.id), ['v1', 'v2']);
  assert.equal(v[0].hora, '11:30'); assert.equal(v[0].numero, 'MU710');
  await oscar.parchear('viaje.json', { listas: [{ lista: 'vuelos', quitar: 'v2' }] });
  await esperarCola(oscar);
  assert.deepEqual(srv.get('viaje.json').vuelos.map(x => x.id), ['v1']);
});

prueba('ficha nueva creada a la vez en dos dispositivos: la segunda combina (409) en vez de pisar', async () => {
  const srv = crearServidor();
  const a = dispositivo(srv), b = dispositivo(srv);
  await a.iniciar(); await b.iniciar();
  await a.parchear('empresas/n.json', { set: { id: 'n', nombre: 'N', ciudad: 'X' } });
  await esperarCola(a);
  await b.parchear('empresas/n.json', { usuario: 'Óscar', bloque: { texto: 'hola' } });
  await esperarCola(b);
  const d = srv.get('empresas/n.json');
  assert.equal(d.ciudad, 'X'); assert.equal(d.usuarios['Óscar'].texto, 'hola');
});

prueba('si Graph rechaza If-Match (400), se sigue guardando sin condición', async () => {
  const srv = crearServidor({ rechazaIfMatch: true });
  srv.put('empresas/a.json', { id: 'a' });
  const k = dispositivo(srv); await k.iniciar();
  await k.parchear('empresas/a.json', { set: { quien: 'Krum' } });
  await esperarCola(k);
  assert.equal(srv.get('empresas/a.json').quien, 'Krum');
});

prueba('cola sin conexión: el cambio diferido no deshace lo que cambió el otro mientras tanto', async () => {
  const srv = crearServidor();
  srv.put('empresas/a.json', { id: 'a', confirmacion: 'pendiente', fecha: '2026-12-10' });
  const krum = dispositivo(srv); await krum.iniciar();
  const fetchReal = srv.fetch;
  let offline = true;
  srv.fetch = async (...x) => { if (offline) throw new Error('sin red'); return fetchReal(...x); };
  await krum.parchear('empresas/a.json', { set: { fecha: '2026-12-11' } });   // Krum sin cobertura
  // Óscar confirma la visita entretanto (escritura directa en el servidor)
  srv.files.set('empresas/a.json', { body: JSON.stringify({ id: 'a', confirmacion: 'confirmada', fecha: '2026-12-10' }), etag: '"{ETAG},999"' });
  offline = false;
  await krum.sincronizar();
  await esperarCola(krum);
  const d = srv.get('empresas/a.json');
  assert.equal(d.confirmacion, 'confirmada', 'se conserva la confirmación de Óscar');
  assert.equal(d.fecha, '2026-12-11');
});

// ---------- Fase 2: rendimiento ----------
const sembrar = (srv, n) => { for (let i = 0; i < n; i++) srv.put(`empresas/e${i}.json`, { id: 'e' + i, nombre: 'E' + i }); srv.put('viaje.json', { vuelos: [] }); };

prueba('sincronización inicial: descargas en paralelo (máx. 6), un solo token y todas las fichas', async () => {
  const srv = crearServidor({ latencia: 15 });
  sembrar(srv, 40);
  const k = dispositivo(srv);
  const t0 = Date.now();
  const r = await k.iniciar();
  const ms = Date.now() - t0;
  assert.equal(r.cambios, 41);
  assert.equal((await k.listar('empresas/')).length, 40);
  assert.ok(srv.stats.maxEnCurso > 1 && srv.stats.maxEnCurso <= 8, 'simultáneas: ' + srv.stats.maxEnCurso);
  assert.equal(srv.stats.tokens, 1, 'un solo token');
  assert.ok(ms < 41 * 15, `más rápido que en serie (${ms} ms)`);
});

prueba('segunda sincronización sin cambios en el servidor: no descarga nada y devuelve cambios = 0', async () => {
  const srv = crearServidor();
  sembrar(srv, 10);
  const k = dispositivo(srv); await k.iniciar();
  const antes = srv.log.filter(l => l.includes(':/content')).length;
  const r = await k.sincronizar();
  assert.equal(r.cambios, 0);
  assert.equal(srv.log.filter(l => l.includes(':/content')).length, antes);
  srv.put('empresas/e3.json', { id: 'e3', nombre: 'Cambiada' });
  assert.equal((await k.sincronizar()).cambios, 1);
  assert.equal((await k.leer('empresas/e3.json')).nombre, 'Cambiada');
});

prueba('listado paginado de Graph: se recorren todas las páginas', async () => {
  const srv = crearServidor({ pagina: 7 });
  sembrar(srv, 20);
  const k = dispositivo(srv); await k.iniciar();
  assert.equal((await k.listar('empresas/')).length, 20);
});

prueba('sincronizaciones simultáneas se agrupan en una sola', async () => {
  const srv = crearServidor({ latencia: 5 });
  sembrar(srv, 5);
  const k = dispositivo(srv);
  await Promise.all([k.sincronizar(), k.sincronizar(), k.sincronizar()]);
  assert.equal(srv.log.filter(l => l.includes('/children')).length, 2, 'un listado por carpeta');
});

prueba('cambio local durante la sincronización: no se pierde ni se borra la ficha nueva', async () => {
  const srv = crearServidor({ latencia: 10 });
  sembrar(srv, 12);
  const k = dispositivo(srv);
  await k.iniciar();
  srv.put('empresas/e1.json', { id: 'e1', nombre: 'E1', ciudad: 'Servidor' });
  // Sin red para la cola mientras corre la sincronización: el cambio queda pendiente
  const fetchReal = srv.fetch;
  let bloquearPut = true;
  srv.fetch = async (url, o = {}) => { if (bloquearPut && o.method === 'PUT') throw new Error('sin red'); return fetchReal(url, o); };
  const sinc = k.sincronizarAhora();
  await k.parchear('empresas/e1.json', { set: { quien: 'Krum' } });
  await k.parchear('empresas/nueva.json', { set: { id: 'nueva', nombre: 'Nueva' } });
  await sinc;
  assert.equal((await k.leer('empresas/e1.json')).quien, 'Krum', 'el cambio local sigue visible');
  assert.ok(await k.leer('empresas/nueva.json'), 'la ficha nueva no se borra');
  bloquearPut = false;
  await k.sincronizar(); await esperarCola(k);
  const d = srv.get('empresas/e1.json');
  assert.equal(d.quien, 'Krum'); assert.equal(d.ciudad, 'Servidor', 'combina con lo del servidor');
  assert.ok(srv.get('empresas/nueva.json'));
});

// ---------- Cola: fallos permanentes y pasajeros ----------
const intentarCola = async st => { await st.sincronizar(); await new Promise(r => setTimeout(r, 20)); };

prueba('fallo permanente (400) en un cambio: se aparta y los siguientes se envían', async () => {
  const srv = crearServidor();
  srv.put('empresas/a.json', { id: 'a' }); srv.put('empresas/b.json', { id: 'b' });
  const k = dispositivo(srv); await k.iniciar();
  srv.falla = (m, r) => m === 'PUT' && r === 'empresas/a.json' ? 400 : null;
  await k.parchear('empresas/a.json', { set: { quien: 'Krum' } });
  await k.parchear('empresas/b.json', { set: { quien: 'Krum' } });
  await esperarCola(k);
  assert.equal(srv.get('empresas/b.json').quien, 'Krum', 'el cambio posterior no queda atascado');
  const ec = await k.estadoCola();
  assert.equal(ec.apartados.length, 1); assert.equal(ec.apartados[0].ruta, 'empresas/a.json');
  assert.match(ec.apartados[0].motivo, /400/);
  // Reintentar cuando el problema se ha resuelto
  srv.falla = null;
  await k.reintentarApartado(ec.apartados[0].clave);
  await esperarCola(k);
  assert.equal(srv.get('empresas/a.json').quien, 'Krum');
  assert.equal((await k.estadoCola()).apartados.length, 0);
});

for (const status of [503, 403, 429]) {
  prueba(`fallo pasajero (${status}): el cambio sigue en la cola, no se aparta, y sale al recuperarse`, async () => {
    const srv = crearServidor();
    srv.put('empresas/a.json', { id: 'a' });
    const k = dispositivo(srv); await k.iniciar();
    srv.falla = (m) => m === 'PUT' ? status : null;
    await k.parchear('empresas/a.json', { set: { quien: 'Krum' } });
    await intentarCola(k);
    const ec = await k.estadoCola();
    assert.equal(ec.pendientes, 1); assert.equal(ec.apartados.length, 0); assert.match(ec.error.mensaje, new RegExp(String(status)));
    srv.falla = null;
    await k.sincronizar(); await esperarCola(k);
    assert.equal(srv.get('empresas/a.json').quien, 'Krum');
    assert.equal((await k.estadoCola()).error, null);
  });
}

prueba('ficha borrada por el otro usuario: el cambio no la recrea, se aparta con el motivo', async () => {
  const srv = crearServidor();
  srv.put('empresas/a.json', { id: 'a', nombre: 'A' });
  const k = dispositivo(srv); await k.iniciar();
  srv.files.delete('empresas/a.json');   // Óscar la elimina
  await k.parchear('empresas/a.json', { set: { quien: 'Krum' } });
  await esperarCola(k);
  assert.equal(srv.get('empresas/a.json'), undefined, 'no se crea una ficha fantasma');
  const ec = await k.estadoCola();
  assert.equal(ec.apartados.length, 1); assert.match(ec.apartados[0].motivo, /ya no existe/);
  // La siguiente sincronización la quita también del móvil
  await k.sincronizar();
  assert.equal(await k.leer('empresas/a.json'), null);
});

prueba('ficha nueva sin conexión y editada después: se crea con todo (la creación va primero)', async () => {
  const srv = crearServidor();
  const k = dispositivo(srv); await k.iniciar();
  srv.falla = () => 503;
  await k.parchear('empresas/n.json', { set: { id: 'n', nombre: 'Nueva' } });
  await k.parchear('empresas/n.json', { set: { ciudad: 'Foshan' } });
  await intentarCola(k);
  srv.falla = null;
  await k.sincronizar(); await esperarCola(k);
  assert.deepEqual([srv.get('empresas/n.json').nombre, srv.get('empresas/n.json').ciudad], ['Nueva', 'Foshan']);
  assert.equal((await k.estadoCola()).apartados.length, 0);
});

prueba('descartar un cambio apartado: el móvil vuelve a la versión del servidor', async () => {
  const srv = crearServidor();
  srv.put('empresas/a.json', { id: 'a', quien: 'Juntos' });
  const k = dispositivo(srv); await k.iniciar();
  srv.falla = (m) => m === 'PUT' ? 422 : null;
  await k.parchear('empresas/a.json', { set: { quien: 'Krum' } });
  await esperarCola(k);
  assert.equal((await k.leer('empresas/a.json')).quien, 'Krum');
  const [a] = (await k.estadoCola()).apartados;
  await k.descartarApartado(a.clave);
  assert.equal((await k.leer('empresas/a.json')).quien, 'Juntos');
  assert.equal((await k.estadoCola()).apartados.length, 0);
});

prueba('con cambios propios atascados (pasajero), se siguen recibiendo los del otro usuario', async () => {
  const srv = crearServidor();
  srv.put('empresas/a.json', { id: 'a' }); srv.put('empresas/b.json', { id: 'b', quien: 'Juntos' });
  const k = dispositivo(srv); await k.iniciar();
  srv.falla = (m) => m === 'PUT' ? 503 : null;
  await k.parchear('empresas/a.json', { set: { quien: 'Krum' } });
  srv.put('empresas/b.json', { id: 'b', quien: 'Óscar' });   // cambio de Óscar
  const r = await k.sincronizar();
  assert.ok(r && r.cambios >= 1, 'la sincronización descarga aunque haya pendientes');
  assert.equal((await k.leer('empresas/b.json')).quien, 'Óscar');
  assert.equal((await k.leer('empresas/a.json')).quien, 'Krum', 'el cambio propio sigue visible');
  assert.equal(await k.hayPendientes(), true);
});

let fallos = 0;
for (const [nombre, fn] of pruebas) {
  try { await fn(); console.log('OK   ', nombre); }
  catch (e) { fallos++; console.log('FALLO', nombre, '\n      ', e.message); }
}
console.log(`\n${pruebas.length - fallos}/${pruebas.length} pruebas correctas`);
process.exit(fallos ? 1 : 0);
