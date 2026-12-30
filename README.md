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
| `COOKIE_SAME_SITE` | Development only | Defaults to `Lax`; production always uses `None` for cross-origin web/API sessions. |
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

## HTTP and WebSocket protections

HTTP responses include a restrictive JSON/API CSP, `nosniff`, frame denial,
`no-referrer`, and a restrictive Permissions Policy. Production responses also
set HSTS. CORS allows only the configured `WEB_ORIGIN`; credentialed API
requests must send that exact `Origin`.

Browser WebSocket connections must send the configured origin. Clients without
an `Origin` header remain accepted for non-browser IRC clients; any supplied
origin must match `WEB_ORIGIN`. WebSocket payloads are limited to 16 KiB, and
each connection is limited to 30 inbound events per five seconds. Room names,
chat/DM text, and match-pool size are bounded. A guest cannot claim a registered
account username; if an account is created while a guest holds that nick, the
guest is reassigned a guest nick. Match ownership for account-created lobbies
uses the authenticated account ID rather than the display nick.

The same auth rate limit is applied to login, registration, Steam starts,
profile rank/rep writes, and FACEIT sync. Set `TRUST_PROXY=true` only when the
service is actually behind Render's trusted proxy so client-IP throttling uses
the forwarded address.

## Optional CS2 profile ranks

Authenticated profiles can save `faceitLevel` (integer 1–10), `faceitElo`
(integer 100–5000), and `premierRating` (integer 0–45000). Send a same-origin
`PATCH /api/auth/profile/ranks` with the session cookie and a JSON object
containing one or more of those fields. A field may be `null` to clear it;
omitted fields are unchanged. `GET /api/auth/me` returns the saved values and
`rankUpdatedAt` (Unix time in milliseconds), or `null` before the first update.

## FACEIT Data API sync

Set `FACEIT_API_KEY` as a server-only Render secret to enable verified CS2
rank sync. `FACEIT_API_BASE_URL` is optional and defaults to
`https://open.faceit.com/data/v4`; production URLs must use HTTPS. The
authenticated, same-origin `POST /api/profile/faceit-sync` accepts an optional
`nickname`. With no nickname it looks up the account's linked SteamID64.
Requests are rate-limited per IP and account using `AUTH_RATE_LIMIT` and
`AUTH_RATE_WINDOW_MS`. Without the API key, manual rank editing remains
available and the sync endpoint returns 503.

## +rep and leaderboard

`GET /api/leaderboard?limit=25` is public and returns up to 100 players, ranked
by received rep count, with their saved CS2/FACEIT rank fields. Authenticated
users can give one `+rep` to another account with
`POST /api/users/:id/rep`; an optional `comment` is trimmed and limited to 120
characters. Giving rep to yourself returns 400 and repeating a rep returns
409. `DELETE /api/users/:id/rep` removes the viewer's rep. Both write routes
require the configured web origin and the HTTP-only account session.

Rep rows are stored in `user_reps`, with a unique giver/recipient pair and
cascading account deletion. `/api/auth/me` includes the current account's
`rep_count` and `viewer_has_repped` fields.

## Optional Steam linking

Steam OpenID login/linking is enabled only when `STEAM_ENABLED=true` and both
the Steam realm and callback URL are available. If either URL is missing, the
API reports `steamEnabled: false` and the web UI hides Steam actions. An
unauthenticated Steam visit signs in an already-linked account or creates a
new Steam-backed account; an authenticated visit links Steam to that existing
account without replacing its identity or permissions. New Steam accounts
receive a generated `steam_<SteamID64 suffix>` username and can continue to
sign in with Steam.

| Variable | Required | Description |
| --- | --- | --- |
| `STEAM_ENABLED` | Yes | Set to `true` to enable Steam login and linking. |
| `STEAM_REALM` | Yes* | Public HTTPS server origin with trailing slash, e.g. `https://matsikannu-server.onrender.com/`. |
| `STEAM_RETURN_URL` | Yes* | Exact callback URL, e.g. `https://matsikannu-server.onrender.com/api/auth/steam/callback`. It must share the realm origin. |
| `PUBLIC_BASE_URL` | No | Legacy fallback for both realm and callback when explicit URLs are omitted. |
| `STEAM_API_KEY` | No | Steam Web API key used only to fetch a persona name; OpenID login itself does not need it. |
| `STEAM_API_BASE_URL` | No | HTTPS Steam API origin; defaults to `https://api.steampowered.com`. |

Steam login state is one-use, expires after ten minutes, and is bound to a
short-lived HttpOnly, SameSite=Lax cookie. Production session cookies are
host-only (`Domain` is omitted) and use `Path=/; HttpOnly; SameSite=None;
Secure` so credentialed requests from the separate web origin can authenticate.
The callback validates the OpenID
provider, signed identity fields, nonce freshness, configured return URL, and
then verifies the assertion with Steam before creating a session or changing
an account link. `STEAM_API_KEY` may be omitted; in that case login/linking
still works and the persona name may be unavailable.

* Set both `STEAM_REALM` and `STEAM_RETURN_URL` on Render. `PUBLIC_BASE_URL`
  remains a supported fallback for existing deployments.

The registration email is optional and is not verified; it must not be treated
as proof of identity or used for password recovery. A password reset/email
verification flow is not included.
