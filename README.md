# Casino online de "Solo un juego de gatos"

Servidor mínimo (sin dependencias) para las salas online del casino: ruleta
compartida, blackjack de 4 asientos, maquinita con ranking diario y póker
Texas Hold'em de 4 asientos (ciegas 10/20, buy-in de 1.000 peces, all-in y
botes secundarios). El póker admite varias mesas a la vez: públicas (salen en
la lista) y privadas (solo se abren con un código de 4 letras).

## Arrancarlo en tu ordenador

Requiere Node 18 o superior.

```bash
cd casino-server
node server.js
```

Escucha en `http://localhost:8787`. Abre el juego con:

```text
http://localhost:8000/index.html?server=http://localhost:8787
```

(`http://localhost:8000` es el servidor estático del juego; puedes usar
`python -m http.server 8000`.)

Variables de entorno:

- `PORT`: puerto (por defecto 8787).
- `HOST`: interfaz de escucha (por defecto `0.0.0.0`; la app de escritorio
  lo arranca en `127.0.0.1`).
- `CASINO_FAST=1`: rondas rápidas para probar (ruleta 10 s de apuestas,
  blackjack 12 s, turnos de póker de 8 s).

## Desplegarlo gratis

Sirve cualquier hosting que ejecute Node y permita respuestas largas (SSE):

- **Render**: nuevo "Web Service" desde el repo, build `npm install`
  (no hay dependencias), start `node server.js`. Usa la URL `https://...`
  que te da Render como `?server=`.
- **Railway**: "Deploy from repo", start `node server.js`.
- **Fly.io**: `fly launch` con `internal_port = 8787`.
- **Railpack / Docker**: expón el puerto 8787 y arranca `node server.js`.

El servidor no guarda partidas ni peces: solo mantiene las salas en memoria
(los récords de la maquinita son del día y se reinician al reiniciar).

## Cómo se conecta el juego

El cliente está en `js/online.js`. La dirección se resuelve en este orden:

1. Parámetro `?server=https://tu-servidor` en la URL del juego.
2. Lo guardado en `localStorage` (clave `_gatos_online_server`).
3. La constante `ONLINE_DEFAULT_SERVER` de `js/online.js`.
4. Si la web se sirve por https y no es localhost, el mismo origen.
5. En la app de escritorio (file://), `http://127.0.0.1:8788`: la propia app
   arranca este servidor al abrirse y lo apaga al cerrarse.

El servidor responde a:

- `GET /events?cid=...&name=...` — eventos SSE (estado de salas, presencia).
- `POST /act` con JSON `{ cid, type, ... }` — acciones (apuestas, turnos...).
- `GET /` — salud del servidor y número de jugadores.

Acciones de póker (`POST /act`): `pokerSit` con `seat` (0-3) y `buyin`
(1.000), `pokerLeave`, `pokerRebuy`, `pokerAct` con `action` (`fold`,
`check`, `call`, `raise` + `to`, `allin`), `pokerAway` y `pokerBack`.
El servidor decide ciegas, turnos, botes secundarios y retira las manos de
quien se queda sin fichas; al levantarse envía `pokerCashout` con el stack
para devolverlo a los peces del cliente.

## Mesas de póker (públicas y privadas)

Cada mesa tiene su propio estado y sus 4 asientos; solo reciben eventos
`poker` los clientes que están dentro de esa mesa. Aparte, todos reciben
`pokerRooms` con la lista de mesas públicas:

```text
{ t: "pokerRooms", rooms: [{ id, name, players, phase }, ...] }
```

- `main` es la "Mesa principal" (pública, siempre existe).
- Las privadas no aparecen en la lista y usan un código único de 4 letras.
- Las mesas vacías no principales se borran tras 5 minutos sin nadie.
- Hay un máximo de 12 mesas además de la principal.

Acciones de mesas: `pokerCreate` con `name` (opcional) y `private` (bool)
—responde `{ ok, room: { id, name, isPrivate, code } }` y entra en ella—,
`pokerJoin` con `room` (id, solo públicas) o `code` (4 letras),
`pokerExit` (sale de la mesa; si estaba sentado, su stack se cobra) y
`pokerList` (pide la lista de mesas públicas). El campo `room` de cada
evento `poker` indica la mesa en la que estás.

`GET /` y `/health` incluyen `pokerRooms` (número de mesas) y
`poker`/`pokerSeats` de la mesa principal.

CORS está abierto (`*`), así que el juego puede estar en otro dominio.

## Aviso

Las apuestas usan los peces del juego. No hay dinero real, cuentas ni pagos.
