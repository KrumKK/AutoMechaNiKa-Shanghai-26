# Conexión con el servidor de Lizarte (SharePoint)

## Cómo funciona

La app usa la misma vía que Misión China 2026:

1. Pide un token de Microsoft Graph a la Azure Function `lizarte-pwa-token…/api/getToken`.
2. Lee y escribe archivos en el sitio `lizarte.sharepoint.com/sites/MisionesComercialesICEX`, biblioteca por defecto.
3. Todo va dentro de la carpeta `Automechanika-Shanghai-2026` (Graph la crea sola al guardar el primer archivo).

```
Automechanika-Shanghai-2026/
├── viaje.json                 vuelos, hoteles y notas generales de cada usuario
├── empresas/<id>.json         una ficha por empresa (feria o visita)
└── fotos/<id>/<usuario>-….jpg fotos de cada ficha (JPEG reducido a 1600 px)
```

Cada JSON tiene campos compartidos y un bloque por usuario:

```json
{
  "id": "…", "tipo": "feria", "nombre": "…", "pabellon": "5.1", "stand": "A23",
  "categoria": "importante", "visitado": false,
  "usuarios": {
    "Krum":  { "texto": "…", "fotos": [{ "ruta": "fotos/…/Krum-….jpg", "fecha": "…" }] },
    "Óscar": { "texto": "…", "fotos": [] }
  }
}
```

Al guardar, la app envía un **parche** con solo los campos que el usuario ha cambiado en el formulario (no la ficha entera). El parche se aplica sobre la última versión del servidor y se escribe con `If-Match` (eTag): si el archivo ha cambiado entretanto, Graph responde 412, la app relee y vuelve a aplicar el parche. Las fichas nuevas se crean con `conflictBehavior=fail` (409 si ya existe). Vuelos, hoteles y fotos se modifican elemento a elemento, no como lista completa. Si el resultado es igual a lo que ya hay en el servidor, no se escribe nada. Sin cobertura, los cambios quedan en el móvil y se envían al volver la conexión.

Al abrir la app, si el móvil ya tiene copia de los datos se muestra al momento y la sincronización con SharePoint se hace en segundo plano (solo descarga las fichas cuyo eTag ha cambiado, hasta 6 a la vez). Los documentos con cambios pendientes de enviar no se sobrescriben durante la sincronización.

Si un envío falla por un problema pasajero (sin red, token, permisos 401/403, 429 o errores 5xx), el cambio sigue en la cola y se reintenta. Si falla de forma permanente (otro 4xx, la ficha ya no existe porque la eliminó el otro usuario, o un conflicto de versión que se repite), ese cambio se aparta para no bloquear los demás y la app muestra un aviso con «Reintentar» y «Descartar». Un cambio sobre una ficha eliminada no la vuelve a crear.

**Escrituras fuera de la app:** cualquier script que escriba directamente en esta carpeta debe seguir la misma regla (leer, cambiar solo sus campos y escribir con `If-Match`). Si reescribe archivos completos, deshará cambios hechos desde la app.

## Para activarlo

En `config.js`, poner `SHAREPOINT.activo: true`. La Azure Function debe aceptar peticiones (CORS) desde `https://krumkk.github.io`, igual que ya hace con Misión China 2026.

## Puntos a revisar con sistemas

* El endpoint del token responde a cualquiera que lo llame, y su dirección está en el código público de GitHub. Quien lo conozca obtiene un token con los permisos que tenga la aplicación en Azure. Conviene limitarlo: permisos solo sobre el sitio `MisionesComercialesICEX` (Sites.Selected), CORS restringido y, idealmente, una clave o inicio de sesión de Microsoft.
* La app no tiene contraseña: solo pide elegir usuario. La protección real de los datos es la del punto anterior.
