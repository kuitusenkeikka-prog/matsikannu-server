# Matsikannu server

The server runs the existing IRC-style WebSocket service and the account API in
one process:

```sh
npm install
npm start
npm run dev
npm test
```

Guest WebSocket connections remain enabled. Authenticated connections send the
same WebSocket protocol as guests; the HTTP-only session cookie associates the
connection with an account and uses the account username as its initial nick.

## Account and session configuration

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | Render supplies it | Shared HTTP and WebSocket listener. |
| `NODE_ENV` | Production | Set to `production` on Render. |
| `SESSION_SECRET` | Production | At least 32 random bytes; keep stable between deploys. |
| `AUTH_STORE_PATH` | Persistent deploys | Preferred SQLite path; default is `./data/auth.sqlite`. `AUTH_DB_PATH` remains a supported alias. |
| `WEB_ORIGIN` | Recommended | Exact frontend origin allowed by CORS and WebSocket origin checks. |
| `COOKIE_SECURE` | Production | Must be `true` over HTTPS. |
| `COOKIE_SAME_SITE` | Optional | `Lax` by default; `None` requires secure cookies. |
| `COOKIE_DOMAIN` | Optional | Set only when a shared cookie domain is intentionally required. |
| `TRUST_PROXY` | Render | Set to `true` behind Render so auth throttling uses its forwarded client IP. |
| `AUTH_RATE_LIMIT` | Optional | Per-IP, per-endpoint attempts per 15-minute window; defaults to `8`. |

Use Render's persistent disk for the SQLite file, for example mount a disk at
`/var/data` and set `AUTH_STORE_PATH=/var/data/auth.sqlite`. The session secret
must survive deploys too; changing it invalidates existing sessions.

Generate a secret locally with `node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"`
and add it as a secret environment variable in Render. Do not commit the value.

The web build uses `VITE_API_URL` to select the server origin. It defaults to
`http://localhost:8080` in Vite development and
`https://matsikannu-server.onrender.com` in production. Set it before building
if the API uses a different origin.

## Optional Steam linking

Steam linking is disabled unless `STEAM_ENABLED=true`. It links Steam OpenID
identity to an already authenticated Matsikannu account; it does not create or
replace account permissions.

| Variable | Required when enabling Steam | Description |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | Yes | Public HTTPS origin of this server, e.g. `https://matsikannu-server.onrender.com`. |
| `STEAM_API_KEY` | No | Steam Web API key used only to look up the linked persona name. |
| `STEAM_API_BASE_URL` | No | HTTPS Steam API origin; defaults to `https://api.steampowered.com`. |

The registration email is optional and is not verified; it must not be treated
as proof of identity or used for password recovery. A password reset/email
verification flow is not included.
