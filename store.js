/* Capa de guardado · Automechanika Shanghai 26
 *
 * La app trabaja con "documentos" JSON (viaje.json, empresas/<id>.json) y fotos.
 * Cada documento tiene campos compartidos y un bloque por usuario:
 *   { ...compartidos, usuarios: { Krum: {...}, Óscar: {...} } }
 * Cada usuario solo escribe en su bloque; el del otro se lee.
 *
 * Dos modos con las mismas funciones:
 *   · Móvil: todo en IndexedDB del propio dispositivo.
 *   · SharePoint: archivos en la carpeta configurada del sitio de Lizarte (Microsoft Graph).
 *     Se guarda copia en el móvil para funcionar sin conexión y los cambios
 *     pendientes se envían en cuanto vuelve la cobertura.
 */
(function () {
  'use strict';

  // ---------- IndexedDB (con respaldo en memoria si el navegador no lo permite) ----------
  const memoria = { docs: new Map(), fotos: new Map(), cola: new Map(), meta: new Map() };
  let dbPromise = null;

  function abrirDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(resolve => {
      try {
        const req = indexedDB.open('ams26', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          ['docs', 'fotos', 'cola', 'meta'].forEach(n => { if (!db.objectStoreNames.contains(n)) db.createObjectStore(n); });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (e) { resolve(null); }
    });
    return dbPromise;
  }

  async function op(almacen, modo, fn) {
    const db = await abrirDB();
    if (!db) return fn(null, memoria[almacen]);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(almacen, modo);
      const req = fn(tx.objectStore(almacen), null);
      let resultado;
      if (req) req.onsuccess = () => { resultado = req.result; };
      tx.oncomplete = () => resolve(resultado);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  const idb = {
    get: (a, k) => op(a, 'readonly', (s, m) => m ? m.get(k) : s.get(k)),
    put: (a, k, v) => op(a, 'readwrite', (s, m) => m ? void m.set(k, v) : s.put(v, k)),
    del: (a, k) => op(a, 'readwrite', (s, m) => m ? void m.delete(k) : s.delete(k)),
    keys: a => op(a, 'readonly', (s, m) => m ? Array.from(m.keys()) : s.getAllKeys())
  };

  // Lectura en bloque de todas las entradas cuya clave empieza por un prefijo (una sola transacción).
  // Devuelve un Map clave → valor.
  async function leerPrefijo(almacen, prefijo) {
    const db = await abrirDB();
    if (!db) {
      return new Map(Array.from(memoria[almacen].entries()).filter(([k]) => String(k).startsWith(prefijo)));
    }
    return new Promise((resolve, reject) => {
      const tx = db.transaction(almacen, 'readonly');
      const s = tx.objectStore(almacen);
      const rango = IDBKeyRange.bound(prefijo, prefijo + '￿');
      let claves = [], valores = [];
      s.getAllKeys(rango).onsuccess = ev => { claves = ev.target.result; };
      s.getAll(rango).onsuccess = ev => { valores = ev.target.result; };
      // getAllKeys y getAll recorren el mismo rango en el mismo orden
      tx.oncomplete = () => resolve(new Map(claves.map((k, i) => [k, valores[i]])));
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  const listarDocs = async prefijo => Array.from((await leerPrefijo('docs', prefijo)).values()).filter(Boolean);

  // Ejecuta tareas asíncronas con un máximo de 'limite' a la vez
  async function enParalelo(items, limite, fn) {
    let i = 0;
    const trabajador = async () => { while (i < items.length) { const n = i++; await fn(items[n], n); } };
    await Promise.all(Array.from({ length: Math.min(limite, items.length) }, trabajador));
  }

  // ---------- Parches: la única forma de modificar un documento ----------
  // Un parche describe SOLO lo que el usuario ha cambiado; se aplica sobre la última versión
  // del servidor, así que los demás campos (y lo que haya cambiado el otro usuario) se respetan.
  //   set:     { campo: valor }                      campos compartidos que cambian
  //   usuario: 'Krum'
  //   bloque:  { campo: valor }                      campos del bloque del usuario
  //   fotos:   { add: [{ruta, fecha}], quitar: [ruta] }   fotos del bloque del usuario
  //   listas:  [{ lista, id, item }] | [{ lista, quitar: id }]   elementos de listas (vuelos, hoteles)
  function aplicarParche(doc, p) {
    const d = (doc && typeof doc === 'object') ? JSON.parse(JSON.stringify(doc)) : {};
    if (p.set) Object.assign(d, JSON.parse(JSON.stringify(p.set)));
    if (p.usuario && (p.bloque || p.fotos)) {
      d.usuarios = d.usuarios || {};
      const b = Object.assign({}, d.usuarios[p.usuario] || {}, p.bloque || {});
      if (p.fotos) {
        const quitar = new Set(p.fotos.quitar || []);
        const fotos = (b.fotos || []).filter(f => !quitar.has(f.ruta));
        (p.fotos.add || []).forEach(f => { if (!fotos.some(x => x.ruta === f.ruta)) fotos.push(f); });
        b.fotos = fotos;
      }
      d.usuarios[p.usuario] = b;
    }
    (p.listas || []).forEach(op => {
      const lista = Array.isArray(d[op.lista]) ? d[op.lista] : [];
      if (op.quitar) { d[op.lista] = lista.filter(x => x.id !== op.quitar); return; }
      const i = lista.findIndex(x => x.id === op.id);
      if (i >= 0) lista[i] = Object.assign({}, lista[i], op.item);
      else lista.push(Object.assign({ id: op.id }, op.item));
      d[op.lista] = lista;
    });
    d.actualizado = new Date().toISOString();
    return d;
  }

  // Un parche sin contenido no debe generar escritura
  function parcheVacio(p) {
    if (!p) return true;
    const vacio = o => !o || !Object.keys(o).length;
    return vacio(p.set) && (!p.usuario || (vacio(p.bloque) && (!p.fotos || (!(p.fotos.add || []).length && !(p.fotos.quitar || []).length))))
      && !(p.listas || []).length;
  }

  // Comparación de contenido ignorando la marca de tiempo (y el orden de las claves)
  function estable(v) {
    if (Array.isArray(v)) return '[' + v.map(estable).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).filter(k => k !== 'actualizado' && v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + estable(v[k])).join(',') + '}';
    return JSON.stringify(v);
  }
  const mismoContenido = (a, b) => estable(a) === estable(b);

  let contador = 0;
  const claveCola = () => String(Date.now()).padStart(15, '0') + '-' + String(contador++).padStart(4, '0');

  // ---------- Clasificación de errores de envío ----------
  // Pasajeros (se reintentan sin fin): sin red, tiempo agotado, token, 401/403 (permisos o token:
  // afectan a todo, no a un cambio concreto), 408, 429 (exceso de peticiones) y 5xx.
  // Permanentes (el cambio se aparta para no bloquear la cola): el resto de 4xx, la ficha borrada
  // por el otro usuario y el conflicto que se repite.
  const errorHttp = (accion, status) => Object.assign(new Error(accion + ' HTTP ' + status), { status });
  const errorPermanente = mensaje => Object.assign(new Error(mensaje), { permanente: true });
  const esPermanente = e => !!(e && (e.permanente ||
    (e.status >= 400 && e.status < 500 && ![401, 403, 408, 429].includes(e.status))));
  // Un parche crea el documento si es viaje.json o si trae el id (fichas nuevas e importación)
  const esCreacion = (ruta, p) => ruta === 'viaje.json' || !!(p && p.set && p.set.id);

  // ---------- Modo móvil ----------
  function StoreMovil() {
    let estado = () => {};
    const aviso = () => estado({ tipo: 'local', texto: 'Guardado en este móvil' });
    return {
      modo: 'movil',
      onEstado(fn) { estado = fn; },
      async iniciar() { aviso(); },
      async leer(ruta) { return (await idb.get('docs', ruta)) || null; },
      listar: listarDocs,
      async parchear(ruta, p) {
        const actual = await idb.get('docs', ruta);
        if (parcheVacio(p) && actual) return actual;
        const d = aplicarParche(actual, p);
        if (actual && mismoContenido(actual, d)) return actual;
        await idb.put('docs', ruta, d); aviso(); return d;
      },
      async borrar(ruta) { await idb.del('docs', ruta); aviso(); },
      async subirFoto(ruta, blob) { await idb.put('fotos', ruta, blob); aviso(); },
      async leerFoto(ruta) { return (await idb.get('fotos', ruta)) || null; },
      async borrarFoto(ruta) { await idb.del('fotos', ruta); },
      async sincronizar() { return false; },
      async guardarArchivo() { return null; },
      hayPendientes: async () => false,
      estadoCola: async () => ({ pendientes: 0, desde: null, error: null, apartados: [] }),
      async reintentarApartado() {},
      async descartarApartado() {}
    };
  }

  // ---------- Modo SharePoint (Microsoft Graph) ----------
  function StoreSharePoint(sp) {
    const GRAPH = 'https://graph.microsoft.com/v1.0';
    let estado = () => {};
    let token = null, caduca = 0, driveId = null;
    let enviando = false;

    // Token con límite de tiempo (la Azure Function puede tardar en arrancar) y una sola petición
    // aunque lo pidan varias descargas a la vez
    let pidiendoToken = null;
    async function obtenerToken() {
      if (token && caduca - Date.now() > 5 * 60 * 1000) return token;
      if (pidiendoToken) return pidiendoToken;
      pidiendoToken = (async () => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 15000);
        try {
          const r = await fetch(sp.tokenEndpoint, { signal: ctrl.signal });
          if (!r.ok) throw new Error('Token HTTP ' + r.status);
          const j = await r.json();
          if (!j.access_token) throw new Error('Respuesta de token sin access_token');
          token = j.access_token;
          caduca = Date.now() + (Number(j.expires_in) || 3600) * 1000;
          return token;
        } catch (e) {
          if (e.name === 'AbortError') throw new Error('el servidor del token no responde');
          throw e;
        } finally { clearTimeout(t); pidiendoToken = null; }
      })();
      return pidiendoToken;
    }

    async function graph(ruta, opciones) {
      const tk = await obtenerToken();
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), (opciones && opciones.espera) || 20000);
      try {
        const o = Object.assign({}, opciones || {}, { signal: ctrl.signal });
        o.headers = Object.assign({ Authorization: 'Bearer ' + tk }, (opciones && opciones.headers) || {});
        return await fetch(GRAPH + ruta, o);
      } finally { clearTimeout(t); }
    }

    async function prepararDrive() {
      if (driveId) return driveId;
      if (sp.driveId) { driveId = sp.driveId; return driveId; }
      const guardado = await idb.get('meta', 'driveId');
      try {
        const site = await (await graph('/sites/' + sp.siteHost + ':' + sp.sitePath)).json();
        const drives = await (await graph('/sites/' + site.id + '/drives')).json();
        driveId = drives.value && drives.value[0] && drives.value[0].id;
        if (!driveId) throw new Error('Sin biblioteca de documentos');
        await idb.put('meta', 'driveId', driveId);
      } catch (e) {
        if (guardado) driveId = guardado; else throw e;
      }
      return driveId;
    }

    const cod = r => r.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    // La carpeta se puede indicar por su id (más robusto) o por su ruta dentro de la biblioteca
    const rutaArchivo = ruta => sp.carpetaId
      ? '/drives/' + driveId + '/items/' + sp.carpetaId + ':/' + cod(ruta)
      : '/drives/' + driveId + '/root:/' + cod(sp.carpeta + '/' + ruta);
    const rutaHijos = prefijo => {
      const sub = (prefijo || '').replace(/\/$/, '');
      if (sp.carpetaId) return '/drives/' + driveId + '/items/' + sp.carpetaId + (sub ? ':/' + cod(sub) + ':' : '') + '/children';
      return '/drives/' + driveId + '/root:/' + cod(sp.carpeta + (sub ? '/' + sub : '')) + ':/children';
    };

    async function leerRemoto(ruta) {
      const r = await graph(rutaArchivo(ruta) + ':/content');
      if (r.status === 404) return null;
      if (!r.ok) throw errorHttp('Lectura', r.status);
      return r.json();
    }

    // Lectura con su eTag (metadatos + contenido). null si el archivo no existe.
    async function leerRemotoConEtag(ruta) {
      const m = await graph(rutaArchivo(ruta) + '?$select=eTag');
      if (m.status === 404) return { doc: null, eTag: null };
      if (!m.ok) throw errorHttp('Lectura', m.status);
      const { eTag } = await m.json();
      const doc = await leerRemoto(ruta);
      return { doc, eTag: doc ? eTag : null };
    }

    // Escritura. Con condicion:
    //   { eTag: '…' } → solo si el archivo sigue en esa versión (si no, 412)
    //   { nuevo: true } → solo si el archivo todavía no existe (si no, 409)
    let ifMatchAdmitido = true;
    async function escribirRemoto(ruta, cuerpo, tipo, condicion) {
      const headers = { 'Content-Type': tipo || 'application/json' };
      let url = rutaArchivo(ruta) + ':/content';
      if (condicion && condicion.eTag && ifMatchAdmitido) headers['If-Match'] = condicion.eTag;
      if (condicion && condicion.nuevo) url += '?@microsoft.graph.conflictBehavior=fail';
      const enviar = () => graph(url, {
        method: 'PUT', headers,
        body: tipo ? cuerpo : JSON.stringify(cuerpo),
        espera: tipo ? 120000 : 20000 // fotos y documentos: más margen con mala conexión
      });
      let r = await enviar();
      if (r.status === 400 && headers['If-Match']) {
        // Salvaguarda: si el servidor no acepta el eTag como condición, se sigue sin ella (comportamiento anterior)
        delete headers['If-Match'];
        r = await enviar();
        // Solo se desactiva si sin la condición funciona: si vuelve a fallar, el 400 era por otra causa
        if (r.ok) {
          console.warn('If-Match rechazado (400); se continúa sin escritura condicional');
          ifMatchAdmitido = false;
        }
      }
      if (!r.ok) throw errorHttp('Escritura', r.status);
      return r.json().catch(() => null);
    }

    // Envía un parche: lo aplica sobre la última versión conocida del servidor y escribe
    // solo si esa versión no ha cambiado entretanto (eTag). Si cambió, relee y repite.
    async function enviarParche(ruta, parche) {
      let eTag = await idb.get('meta', 'etag:' + ruta);
      let base = await idb.get('meta', 'base:' + ruta);
      let releer = !eTag || base === undefined;
      for (let intento = 0; intento < 5; intento++) {
        if (releer) ({ doc: base, eTag } = await leerRemotoConEtag(ruta));
        // Si el archivo ya no existe, solo se crea cuando el cambio es una creación; si no, se
        // recrearía una ficha "fantasma" con solo el campo editado (p. ej. la borró el otro usuario)
        if (!base && !esCreacion(ruta, parche)) {
          throw errorPermanente('la ficha ya no existe en SharePoint (la ha eliminado otro usuario o no llegó a crearse)');
        }
        const nuevo = aplicarParche(base, parche);
        if (base && mismoContenido(base, nuevo)) {
          // El servidor ya tiene ese contenido: no se escribe
          await idb.put('docs', ruta, base);
          await guardarBase(ruta, base, eTag);
          return;
        }
        try {
          const info = await escribirRemoto(ruta, nuevo, null, base ? { eTag } : { nuevo: true });
          await idb.put('docs', ruta, nuevo);
          await guardarBase(ruta, nuevo, info && info.eTag);
          return;
        } catch (e) {
          if (e.status === 412 || e.status === 409) { releer = true; continue; }
          throw e;
        }
      }
      throw errorPermanente('conflicto de versiones repetido (el archivo cambia continuamente)');
    }

    async function guardarBase(ruta, doc, eTag) {
      if (eTag) {
        await idb.put('meta', 'etag:' + ruta, eTag);
        await idb.put('meta', 'base:' + ruta, doc);
      } else {
        await idb.del('meta', 'etag:' + ruta);
        await idb.del('meta', 'base:' + ruta);
      }
    }

    async function borrarRemoto(ruta) {
      const r = await graph(rutaArchivo(ruta), { method: 'DELETE' });
      if (!r.ok && r.status !== 404) throw errorHttp('Borrado', r.status);
    }

    // Cola de cambios pendientes, en orden
    const rutasEnCola = async () => new Set(Array.from((await leerPrefijo('cola', '')).values()).map(c => c && c.ruta));
    async function encolar(cambio) { await idb.put('cola', claveCola(), cambio); enviarCola(); }

    async function enviarCola() {
      if (enviando) return;
      enviando = true;
      try {
        // Se repite mientras entren cambios nuevos durante el envío (si no, esperarían al siguiente ciclo)
        for (let claves = (await idb.keys('cola')).sort(), vuelta = 0; claves.length; claves = (await idb.keys('cola')).sort(), vuelta++) {
          if (vuelta === 0) { estado({ tipo: 'info', texto: 'Guardando en SharePoint…' }); await prepararDrive(); }
          for (const k of claves) {
            const c = await idb.get('cola', k);
            try {
              if (c) await enviarCambio(c);
            } catch (e) {
              // Un fallo pasajero detiene la cola (se reintenta entera, en orden). Uno permanente
              // aparta solo ese cambio y la cola sigue: no deja atascados los demás.
              if (!esPermanente(e)) throw e;
              await apartar(k, c, e);
              continue;
            }
            await idb.del('cola', k);
          }
        }
        ultimoError = null;
        estado({ tipo: 'ok', texto: 'SharePoint: sincronizado' });
      } catch (e) {
        ultimoError = { mensaje: e.message, fecha: Date.now() };
        estado(navigator.onLine ? { tipo: 'aviso', texto: 'SharePoint: ' + e.message + ' · reintentando' } : { tipo: 'aviso', texto: 'Sin conexión · se enviará al volver la cobertura' });
      } finally { enviando = false; }
    }

    async function enviarCambio(c) {
      if (c.tipo === 'parche') {
        // Solo nuestro cambio, sobre la última versión del servidor: no pisamos lo del otro usuario
        await enviarParche(c.ruta, c.parche);
      } else if (c.tipo === 'borrar') {
        await borrarRemoto(c.ruta);
        await guardarBase(c.ruta, null, null);
      } else if (c.tipo === 'foto') {
        const blob = await idb.get('fotos', c.ruta);
        if (blob) await escribirRemoto(c.ruta, blob, blob.type || 'image/jpeg');
      }
    }

    // Cambios apartados: se guardan en 'meta' (no requiere cambiar la versión de la base de datos)
    // hasta que el usuario decida reintentarlos o descartarlos. Nunca se borran solos.
    let ultimoError = null;
    async function apartar(clave, cambio, e) {
      console.warn('Cambio apartado:', cambio && cambio.ruta, e.message);
      await idb.put('meta', 'apartado:' + clave, { clave, ruta: cambio && cambio.ruta, cambio, motivo: e.message, fecha: new Date().toISOString() });
      await idb.del('cola', clave);
    }

    window.addEventListener('online', enviarCola);
    setInterval(enviarCola, 30000);

    // Descarga solo los documentos que han cambiado (por eTag), varios a la vez.
    // Devuelve las rutas presentes en el servidor y cuántos documentos se han actualizado.
    const DESCARGAS_SIMULTANEAS = 6;
    let sincronizando = null;
    async function sincronizarCarpeta(prefijo) {
      let url = rutaHijos(prefijo) + '?$select=name,eTag,file&$top=999';
      const items = [];
      while (url) {
        const r = await graph(url);
        if (r.status === 404) return { presentes: new Set(), cambios: 0 };
        if (!r.ok) throw new Error('Listado HTTP ' + r.status);
        const j = await r.json();
        items.push(...(j.value || []).filter(i => i.file && /\.json$/i.test(i.name)));
        // Paginación de Graph (por si algún día hay más archivos de los que caben en una página)
        url = j['@odata.nextLink'] ? j['@odata.nextLink'].replace(GRAPH, '') : null;
      }
      const etags = await leerPrefijo('meta', 'etag:' + (prefijo || ''));
      const presentes = new Set();
      const pendientes = [];
      for (const it of items) {
        const ruta = (prefijo || '') + it.name;
        presentes.add(ruta);
        if (etags.get('etag:' + ruta) !== it.eTag) pendientes.push({ ruta, eTag: it.eTag });
      }
      let cambios = 0;
      await enParalelo(pendientes, DESCARGAS_SIMULTANEAS, async ({ ruta, eTag }) => {
        const doc = await leerRemoto(ruta);
        if (!doc) return;
        // Si el contenido cambió entre el listado y la lectura, el eTag no le corresponde:
        // la siguiente escritura condicional fallará (412), releerá y se corregirá sola.
        await guardarBase(ruta, doc, eTag);
        // Si el usuario ha cambiado este documento mientras se descargaba, se mantiene su copia local;
        // al enviarse el cambio se guarda la versión combinada
        if ((await rutasEnCola()).has(ruta)) return;
        await idb.put('docs', ruta, doc);
        cambios++;
      });
      return { presentes, cambios };
    }

    return {
      modo: 'sharepoint',
      onEstado(fn) { estado = fn; },
      async iniciar() {
        estado({ tipo: 'info', texto: 'Conectando con SharePoint…' });
        try { await prepararDrive(); return await this.sincronizar(); }
        catch (e) { estado({ tipo: 'aviso', texto: 'Sin conexión · mostrando la última copia' }); return false; }
      },
      // Devuelve false si no se pudo sincronizar, o { cambios: n } con los documentos actualizados.
      // Si ya hay una sincronización en marcha, se espera a esa en lugar de lanzar otra.
      sincronizar() {
        if (!sincronizando) sincronizando = this.sincronizarAhora().finally(() => { sincronizando = null; });
        return sincronizando;
      },
      async sincronizarAhora() {
        // Primero se intenta enviar lo pendiente; aunque quede algo sin enviar se descarga lo del
        // otro usuario (sincronizarCarpeta no sobrescribe los documentos con cambios en cola)
        if (await this.hayPendientes()) await enviarCola();
        try {
          await prepararDrive();
          const [raiz, emp] = await Promise.all([sincronizarCarpeta(''), sincronizarCarpeta('empresas/')]);
          let cambios = raiz.cambios + emp.cambios;
          // Quitar del móvil las empresas que el otro usuario eliminó (salvo las creadas aquí y aún sin enviar)
          const enCola = await rutasEnCola();
          for (const k of await idb.keys('docs')) {
            if (String(k).startsWith('empresas/') && !emp.presentes.has(k) && !enCola.has(k)) { await idb.del('docs', k); await guardarBase(k, null, null); cambios++; }
          }
          estado({ tipo: 'ok', texto: 'SharePoint: sincronizado' });
          return { cambios };
        } catch (e) {
          estado({ tipo: 'aviso', texto: navigator.onLine ? 'SharePoint: ' + e.message : 'Sin conexión · mostrando la última copia' });
          return false;
        }
      },
      async leer(ruta) { return (await idb.get('docs', ruta)) || null; },
      listar: listarDocs,
      async parchear(ruta, p) {
        const actual = await idb.get('docs', ruta);
        if (parcheVacio(p) && actual) return actual;
        const d = aplicarParche(actual, p);
        if (actual && mismoContenido(actual, d)) return actual;   // nada que guardar
        await idb.put('docs', ruta, d);
        await encolar({ tipo: 'parche', ruta, parche: p });
        return d;
      },
      async borrar(ruta) { await idb.del('docs', ruta); await encolar({ tipo: 'borrar', ruta }); },
      async subirFoto(ruta, blob) { await idb.put('fotos', ruta, blob); await encolar({ tipo: 'foto', ruta }); },
      async leerFoto(ruta) {
        const local = await idb.get('fotos', ruta);
        if (local) return local;
        try {
          await prepararDrive();
          const r = await graph(rutaArchivo(ruta) + ':/content');
          if (!r.ok) return null;
          const blob = await r.blob();
          await idb.put('fotos', ruta, blob);
          return blob;
        } catch (e) { return null; }
      },
      async borrarFoto(ruta) { await idb.del('fotos', ruta); await encolar({ tipo: 'borrar', ruta }); },
      // Guarda directamente un archivo (p. ej. el informe Word) y devuelve su enlace
      async guardarArchivo(ruta, blob) {
        await prepararDrive();
        const info = await escribirRemoto(ruta, blob, blob.type || 'application/octet-stream');
        return info && info.webUrl;
      },
      hayPendientes: async () => (await idb.keys('cola')).length > 0,

      // Estado de la cola para avisar al usuario: pendientes, desde cuándo, último error y apartados
      async estadoCola() {
        const claves = (await idb.keys('cola')).map(String).sort();
        const apartados = Array.from((await leerPrefijo('meta', 'apartado:')).values()).filter(Boolean)
          .sort((a, b) => String(a.clave).localeCompare(String(b.clave)));
        return { pendientes: claves.length, desde: claves.length ? Number(claves[0].split('-')[0]) : null, error: ultimoError, apartados };
      },
      // Vuelve a poner un cambio apartado al final de la cola
      async reintentarApartado(clave) {
        const a = await idb.get('meta', 'apartado:' + clave);
        if (!a) return;
        await idb.put('cola', claveCola(), a.cambio);
        await idb.del('meta', 'apartado:' + clave);
        await enviarCola();
      },
      // Descarta un cambio apartado y vuelve a la versión del servidor
      async descartarApartado(clave) {
        const a = await idb.get('meta', 'apartado:' + clave);
        if (!a) return;
        await idb.del('meta', 'apartado:' + clave);
        if (a.cambio && a.cambio.tipo === 'parche' && !(await rutasEnCola()).has(a.ruta)) {
          const base = await idb.get('meta', 'base:' + a.ruta);
          if (base) await idb.put('docs', a.ruta, base);
          else await idb.del('meta', 'etag:' + a.ruta); // sin copia del servidor: se descargará de nuevo
        }
        await this.sincronizar();
      }
    };
  }

  window.crearStore = function (cfg) {
    return (cfg.SHAREPOINT && cfg.SHAREPOINT.activo) ? StoreSharePoint(cfg.SHAREPOINT) : StoreMovil();
  };
  window.aplicarParche = aplicarParche;
  window.mismoContenido = mismoContenido;
})();
