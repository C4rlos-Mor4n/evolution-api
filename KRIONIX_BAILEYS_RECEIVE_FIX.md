# Krionix: instancias Baileys `open` que dejan de recibir mensajes

Base: `krionix/calling-2.3.7` (imagen `2.3.7-meta.5-rc1`, que usaba Baileys `7.0.0-rc.9`).

Imagen (Docker Hub, linux/amd64), tag git `2.3.7-meta.6-rc1` → `7bf0e711`:

```
docker.io/c4rlosmor4n/evolution-api:2.3.7-meta.6-rc1@sha256:fac000c25de9bcda2bbfe0b99f2a42e8a4b8614114c28d73191bed1deb9fbf78
```

Incluye todo lo de `2.3.7-meta.5-rc1` (Meta, llamadas, rotación de token) más estas correcciones.

## Síntoma

La instancia aparece `open` y envía sin problema, pero no emite `messages.upsert`, o lo hace con horas de
retraso y en ráfagas después de reconectar. El log no muestra errores.

## Causas y cambios

| # | Causa | Cambio |
|---|---|---|
| 1 | Baileys rc.9: el procesamiento de mensajes entrantes puede quedar en deadlock | `baileys` → `7.0.0-rc13` (+ `overrides.whatsapp-rust-bridge = 0.5.5`, requerido para el build CommonJS) |
| 2 | Desde rc10 Baileys manda `<tctoken>` en `w:profile:picture`; para algunos contactos el servidor nunca responde y la consulta espera 60 s. Evolution hace `await` de esa consulta por cada mensaje dentro de la cola serial de eventos, así que la instancia queda en ~1 msg/min | Parche Baileys: `<tctoken>` desactivado salvo `BAILEYS_PROFILE_PIC_TCTOKEN=true`. Evolution: `profilePicture()` con timeout de 5 s y caché por JID de 10 min (también cachea los fallos) |
| 3 | Baileys pide un solo `offline_batch` (100 items). Con más de 100 pendientes el sync offline no termina y lo nuevo queda detrás del backlog ([Baileys #2810](https://github.com/WhiskeySockets/Baileys/issues/2810)) | Parche Baileys: pide el siguiente lote tras 3 s sin items offline, hasta recibir `<ib><offline>` |

El parche está en `patches/baileys+7.0.0-rc13.patch`. `patch-package` lo aplica en `postinstall`, y el
Dockerfile copia `patches/` antes de `npm ci`.

## Variables opcionales (no hace falta definirlas)

| Variable | Default | Uso |
|---|---|---|
| `BAILEYS_PROFILE_PIC_TCTOKEN` | sin definir (off) | `true` vuelve al comportamiento upstream |
| `BAILEYS_OFFLINE_BATCH_IDLE_MS` | `3000` | ms sin items offline antes de pedir otro lote |
| `BAILEYS_OFFLINE_BATCH_MAX_REQUESTS` | `200` | tope de pedidos de lote por conexión |

## Cómo verificar en producción

- Con `LOG_BAILEYS=info`, después de `offline preview received` deben aparecer
  `requesting next offline batch` (si hay backlog) y al final `handled N offline messages/notifications`.
- `POST /chat/fetchProfilePictureUrl/{instance}` debe responder en menos de 5 s.

## Precauciones

- Si una instancia lleva horas trabada, al desplegar va a recibir todo el backlog de golpe. Si tienes bots o
  IA respondiendo solos, desactívalos mientras se vacía la cola para no contestar mensajes viejos.
- No reinicies el contenedor mientras se vacía el backlog: los mensajes que Baileys ya confirmó pero que
  Evolution todavía no procesó se pierden, y WhatsApp no los vuelve a entregar.
- Las sesiones de rc.9 abren en rc13 sin escanear un QR nuevo.
