import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = "matsi_session";
const STEAM_LOGIN_COOKIE = "matsi_steam_login";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
const PASSWORD_COST = 32768;
const PASSWORD_BLOCK_SIZE = 8;
const PASSWORD_PARALLELIZATION = 1;
const PASSWORD_KEY_LENGTH = 64;
const MAX_BODY_BYTES = 16 * 1024;
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_AUTH_RATE_LIMIT = 8;
const DEFAULT_FACEIT_API_BASE_URL = "https://open.faceit.com/data/v4";
const PROFILE_RANK_FIELDS = {
  faceitLevel: {
    column: "faceit_level",
    min: 1,
    max: 10,
    label: "FACEIT-tason",
  },
  faceitElo: {
    column: "faceit_elo",
    min: 100,
    max: 5000,
    label: "FACEIT Elo",
  },
  premierRating: {
    column: "premier_rating",
    min: 0,
    max: 45000,
    label: "Premier-rating",
  },
};

function isEnabled(value, fallback = false) {
  if (value === undefined) return fallback;
  return value === "true" || value === "1";
}

function parseCookies(header = "") {
  return Object.fromEntries(
    header
      .split(";")
      .map((cookie) => cookie.trim().split(/=(.*)/s, 2))
      .filter(([name, value]) => name && value !== undefined)
      .map(([name, value]) => {
        try {
          return [name, decodeURIComponent(value)];
        } catch {
          return [name, ""];
        }
      }),
  );
}

function safeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    steamId: row.steam_id || null,
    steamPersona: row.steam_persona || null,
    faceitLevel: row.faceit_level ?? null,
    faceitElo: row.faceit_elo ?? null,
    premierRating: row.premier_rating ?? null,
    rankUpdatedAt: row.rank_updated_at ?? null,
    faceit_nickname: row.faceit_nickname ?? null,
    faceit_player_id: row.faceit_player_id ?? null,
    rank_source: row.rank_source ?? null,
    faceit_synced_at: row.faceit_synced_at ?? null,
  };
}

function makeError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function readJson(request) {
  let body = "";
  let byteLength = 0;
  for await (const chunk of request) {
    byteLength += chunk.length;
    if (byteLength > MAX_BODY_BYTES) {
      throw makeError(413, "Pyyntö on liian suuri.");
    }
    body += chunk.toString("utf8");
  }
  if (!body) return {};
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("JSON body must be an object");
    }
    return parsed;
  } catch {
    throw makeError(400, "Virheellinen JSON-pyyntö.");
  }
}

function sendJson(response, status, payload, headers = {}) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(payload));
}

function getClientAddress(request, trustProxy) {
  const forwarded = request.headers["x-forwarded-for"];
  if (trustProxy && typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim().slice(0, 100);
  }
  return request.socket.remoteAddress || "unknown";
}

function validatePassword(password) {
  if (typeof password !== "string") {
    throw makeError(400, "Salasana puuttuu.");
  }
  const length = Array.from(password).length;
  if (length < 12 || length > 128) {
    throw makeError(400, "Salasanan pituuden tulee olla 12–128 merkkiä.");
  }
}

function validateProfileRanks(input) {
  const entries = Object.entries(input);
  if (entries.length === 0) {
    throw makeError(400, "Anna vähintään yksi CS2-taso.");
  }

  return entries.map(([field, value]) => {
    if (!Object.hasOwn(PROFILE_RANK_FIELDS, field)) {
      throw makeError(400, "Pyyntö sisältää tuntemattoman tasokentän.");
    }
    const definition = PROFILE_RANK_FIELDS[field];
    if (
      value !== null &&
      (!Number.isInteger(value) || value < definition.min || value > definition.max)
    ) {
      throw makeError(
        400,
        `${definition.label} pitää olla kokonaisluku väliltä ${definition.min}–${definition.max} tai null.`,
      );
    }
    return { column: definition.column, value };
  });
}

function validateFaceitPlayer(player) {
  const game = player?.games?.cs2;
  if (!game) {
    throw makeError(404, "FACEIT-CS2-profiilia ei löytynyt.");
  }
  if (
    typeof player.player_id !== "string" ||
    !player.player_id.trim() ||
    typeof player.nickname !== "string" ||
    !player.nickname.trim() ||
    !Number.isInteger(game.skill_level) ||
    game.skill_level < 1 ||
    game.skill_level > 10 ||
    !Number.isInteger(game.faceit_elo) ||
    game.faceit_elo < 100 ||
    game.faceit_elo > 5000
  ) {
    throw makeError(502, "FACEIT API palautti virheelliset CS2-tiedot.");
  }
  return {
    playerId: player.player_id.trim(),
    nickname: player.nickname.trim(),
    level: game.skill_level,
    elo: game.faceit_elo,
  };
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, PASSWORD_KEY_LENGTH, {
    N: PASSWORD_COST,
    r: PASSWORD_BLOCK_SIZE,
    p: PASSWORD_PARALLELIZATION,
    maxmem: 64 * 1024 * 1024,
  });
  return [
    "scrypt",
    PASSWORD_COST,
    PASSWORD_BLOCK_SIZE,
    PASSWORD_PARALLELIZATION,
    salt.toString("base64url"),
    Buffer.from(derived).toString("base64url"),
  ].join("$");
}

async function verifyPassword(password, storedHash) {
  const [algorithm, cost, blockSize, parallelization, saltText, keyText] =
    storedHash.split("$");
  if (
    algorithm !== "scrypt" ||
    Number(cost) !== PASSWORD_COST ||
    Number(blockSize) !== PASSWORD_BLOCK_SIZE ||
    Number(parallelization) !== PASSWORD_PARALLELIZATION
  ) {
    return false;
  }
  const expected = Buffer.from(keyText || "", "base64url");
  const derived = Buffer.from(
    await scrypt(
      password,
      Buffer.from(saltText || "", "base64url"),
      expected.length,
      {
        N: PASSWORD_COST,
        r: PASSWORD_BLOCK_SIZE,
        p: PASSWORD_PARALLELIZATION,
        maxmem: 64 * 1024 * 1024,
      },
    ),
  );
  return (
    expected.length === PASSWORD_KEY_LENGTH &&
    crypto.timingSafeEqual(expected, derived)
  );
}

export function createAuthService({
  env = process.env,
  fetchImpl = fetch,
  onSessionRevoked,
  onUserCreated,
} = {}) {
  const production = env.NODE_ENV === "production";
  const configuredSecret = env.SESSION_SECRET || "";
  if (production && Buffer.byteLength(configuredSecret) < 32) {
    throw new Error("SESSION_SECRET must contain at least 32 bytes in production.");
  }
  const sessionSecret =
    configuredSecret || crypto.randomBytes(32).toString("base64url");
  const cookieSecure = isEnabled(env.COOKIE_SECURE, production);
  if (production && !cookieSecure) {
    throw new Error("COOKIE_SECURE must be enabled in production.");
  }
  const sameSite = production
    ? "none"
    : (env.COOKIE_SAME_SITE || "Lax").toLowerCase();
  if (!["lax", "strict", "none"].includes(sameSite)) {
    throw new Error("COOKIE_SAME_SITE must be Lax, Strict, or None.");
  }
  if (sameSite === "none" && !cookieSecure) {
    throw new Error("COOKIE_SECURE must be enabled when COOKIE_SAME_SITE=None.");
  }

  const webOrigin =
    env.WEB_ORIGIN ||
    (production
      ? "https://matsikannu-web.onrender.com"
      : "http://localhost:5173");
  const webOriginUrl = new URL(webOrigin);
  if (
    webOriginUrl.origin !== webOrigin.replace(/\/$/, "") ||
    (production && webOriginUrl.protocol !== "https:")
  ) {
    throw new Error("WEB_ORIGIN must be an origin URL without a path.");
  }

  const publicBaseUrl = env.PUBLIC_BASE_URL || "";
  let publicOrigin = "";
  if (publicBaseUrl) {
    const publicUrl = new URL(publicBaseUrl);
    if (
      publicUrl.pathname !== "/" ||
      publicUrl.search ||
      publicUrl.hash ||
      (production && publicUrl.protocol !== "https:")
    ) {
      throw new Error("PUBLIC_BASE_URL must be an HTTPS origin without a path.");
    }
    publicOrigin = publicUrl.origin;
  }
  const steamRealm = (env.STEAM_REALM || (publicOrigin ? `${publicOrigin}/` : "")).trim();
  const steamReturnUrl = (
    env.STEAM_RETURN_URL ||
    (publicOrigin ? `${publicOrigin}/api/auth/steam/callback` : "")
  ).trim();
  const steamEnabled =
    isEnabled(env.STEAM_ENABLED) && Boolean(steamRealm && steamReturnUrl);
  if (steamEnabled) {
    const realmUrl = new URL(steamRealm);
    const returnUrl = new URL(steamReturnUrl);
    if (
      !["http:", "https:"].includes(realmUrl.protocol) ||
      !["http:", "https:"].includes(returnUrl.protocol) ||
      realmUrl.username ||
      realmUrl.password ||
      realmUrl.pathname !== "/" ||
      realmUrl.search ||
      realmUrl.hash ||
      returnUrl.username ||
      returnUrl.password ||
      returnUrl.origin !== realmUrl.origin ||
      returnUrl.pathname !== "/api/auth/steam/callback" ||
      returnUrl.search ||
      returnUrl.hash ||
      (production &&
        (realmUrl.protocol !== "https:" || returnUrl.protocol !== "https:"))
    ) {
      throw new Error(
        "STEAM_REALM and STEAM_RETURN_URL must be matching HTTPS server URLs in production.",
      );
    }
  }
  const steamApiKey = (env.STEAM_API_KEY || "").trim();
  const steamApiBaseUrl =
    env.STEAM_API_BASE_URL || "https://api.steampowered.com";
  const steamApiUrl = new URL(steamApiBaseUrl);
  if (
    steamApiUrl.protocol !== "https:" ||
    steamApiUrl.username ||
    steamApiUrl.password ||
    steamApiUrl.pathname !== "/" ||
    steamApiUrl.search ||
    steamApiUrl.hash
  ) {
    throw new Error("STEAM_API_BASE_URL must be an HTTPS origin without a path.");
  }
  const faceitApiKey = (env.FACEIT_API_KEY || "").trim();
  const faceitApiUrl = new URL(
    env.FACEIT_API_BASE_URL || DEFAULT_FACEIT_API_BASE_URL,
  );
  if (
    !["http:", "https:"].includes(faceitApiUrl.protocol) ||
    (production && faceitApiUrl.protocol !== "https:") ||
    faceitApiUrl.username ||
    faceitApiUrl.password ||
    faceitApiUrl.search ||
    faceitApiUrl.hash
  ) {
    throw new Error(
      "FACEIT_API_BASE_URL must use HTTPS in production and must not contain credentials, a query, or a fragment.",
    );
  }
  const faceitApiBaseUrl = faceitApiUrl.toString().replace(/\/+$/, "");
  const faceitSyncEnabled = Boolean(faceitApiKey);
  const trustProxy = isEnabled(env.TRUST_PROXY);
  const rateLimit = Math.max(
    1,
    Number.parseInt(env.AUTH_RATE_LIMIT || "", 10) || DEFAULT_AUTH_RATE_LIMIT,
  );
  const rateWindowMs =
    Math.max(1000, Number.parseInt(env.AUTH_RATE_WINDOW_MS || "", 10)) ||
    AUTH_RATE_WINDOW_MS;
  const rateLimits = new Map();
  const databasePath =
    env.AUTH_STORE_PATH || env.AUTH_DB_PATH || "./data/auth.sqlite";
  if (databasePath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }
  const db = new Database(databasePath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      email TEXT COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      steam_id TEXT UNIQUE,
      steam_persona TEXT,
      faceit_level INTEGER,
      faceit_elo INTEGER,
      premier_rating INTEGER,
      rank_updated_at INTEGER,
      faceit_nickname TEXT,
      faceit_player_id TEXT,
      rank_source TEXT CHECK (
        rank_source IS NULL OR rank_source IN ('manual', 'faceit_api')
      ),
      faceit_synced_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS steam_link_states (
      state_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS steam_login_states (
      state_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_reps (
      id TEXT PRIMARY KEY NOT NULL,
      from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      comment TEXT CHECK (comment IS NULL OR length(comment) <= 120),
      created_at INTEGER NOT NULL,
      UNIQUE (from_user_id, to_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_reps_to_user ON user_reps(to_user_id);
  `);
  const userColumns = new Set(
    db.pragma("table_info(users)").map((column) => column.name),
  );
  for (const column of [
    "faceit_level",
    "faceit_elo",
    "premier_rating",
    "rank_updated_at",
    "faceit_nickname",
    "faceit_player_id",
    "rank_source",
    "faceit_synced_at",
  ]) {
    if (!userColumns.has(column)) {
      const type =
        column === "faceit_nickname" || column === "faceit_player_id"
          ? "TEXT"
          : column === "rank_source"
            ? "TEXT CHECK (rank_source IS NULL OR rank_source IN ('manual', 'faceit_api'))"
            : "INTEGER";
      db.exec(`ALTER TABLE users ADD COLUMN ${column} ${type}`);
    }
  }
  db.pragma("foreign_keys = ON");

  const getRepStats = (userId, viewerId) => {
    const { rep_count } = db
      .prepare("SELECT COUNT(*) AS rep_count FROM user_reps WHERE to_user_id = ?")
      .get(userId);
    const viewerHasRepped = viewerId
      ? Boolean(
          db
            .prepare(
              "SELECT 1 FROM user_reps WHERE from_user_id = ? AND to_user_id = ?",
            )
            .get(viewerId, userId),
        )
      : false;
    return {
      rep_count,
      viewer_has_repped: viewerHasRepped,
    };
  };
  const profileUser = (row, viewerId) => ({
    ...safeUser(row),
    ...getRepStats(row.id, viewerId),
  });

  const tokenHash = (token) =>
    crypto.createHmac("sha256", sessionSecret).update(token).digest("hex");
  const getSession = (request) => {
    const token = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (!token || token.length > 200) return null;
    const hash = tokenHash(token);
    const row = db
      .prepare(
        `SELECT users.*, sessions.token_hash, sessions.expires_at
         FROM sessions JOIN users ON users.id = sessions.user_id
         WHERE sessions.token_hash = ?`,
      )
      .get(hash);
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hash);
      return null;
    }
    return { user: safeUser(row), tokenHash: hash };
  };

  const cookieAttributes = [
    "Path=/",
    "HttpOnly",
    `SameSite=${sameSite[0].toUpperCase()}${sameSite.slice(1)}`,
  ];
  if (cookieSecure) cookieAttributes.push("Secure");
  const appendSetCookie = (response, cookie) => {
    const existing = response.getHeader?.("Set-Cookie");
    response.setHeader(
      "Set-Cookie",
      existing
        ? [...(Array.isArray(existing) ? existing : [existing]), cookie]
        : cookie,
    );
  };
  const setSessionCookie = (response, token) => {
    appendSetCookie(
      response,
      `${SESSION_COOKIE}=${encodeURIComponent(token)}; Max-Age=${SESSION_TTL_SECONDS}; ${cookieAttributes.join("; ")}`,
    );
  };
  const clearSessionCookie = (response) => {
    response.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=; Max-Age=0; ${cookieAttributes.join("; ")}`,
    );
  };

  const createSession = (userId, response) => {
    const token = crypto.randomBytes(32).toString("base64url");
    const hash = tokenHash(token);
    const now = Date.now();
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    db.prepare(
      "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    ).run(hash, userId, now + SESSION_TTL_SECONDS * 1000, now);
    setSessionCookie(response, token);
  };

  const redirectToAuth = (response, key, value) => {
    const destination = new URL("/kirjaudu", webOrigin);
    destination.searchParams.set(key, value);
    response.writeHead(303, {
      "Cache-Control": "no-store",
      Location: destination.toString(),
    });
    response.end();
  };

  const consumeRateLimit = (request, response, userId) => {
    const address = getClientAddress(request, trustProxy);
    const pathname = new URL(request.url || "/", "http://localhost").pathname;
    const keys = [`${address}:${pathname}`];
    if (userId) keys.push(`user:${userId}:${pathname}`);
    const now = Date.now();
    const previousByKey = new Map(
      keys.map((key) => [
        key,
        (rateLimits.get(key) || []).filter(
          (timestamp) => now - timestamp < rateWindowMs,
        ),
      ]),
    );
    const limitedKey = keys.find(
      (key) => previousByKey.get(key).length >= rateLimit,
    );
    if (limitedKey) {
      const previous = previousByKey.get(limitedKey);
      const retryAfter = Math.max(
        1,
        Math.ceil((previous[0] + rateWindowMs - now) / 1000),
      );
      sendJson(
        response,
        429,
        { error: "Liian monta yritystä. Yritä myöhemmin uudelleen." },
        { "Retry-After": String(retryAfter) },
      );
      rateLimits.set(limitedKey, previous);
      return false;
    }
    if (rateLimits.size >= 10_000) {
      for (const [entryKey, timestamps] of rateLimits) {
        if (timestamps.every((timestamp) => now - timestamp >= rateWindowMs)) {
          rateLimits.delete(entryKey);
        }
      }
      while (rateLimits.size >= 10_000) {
        rateLimits.delete(rateLimits.keys().next().value);
      }
    }
    for (const key of keys) {
      const previous = previousByKey.get(key);
      previous.push(now);
      rateLimits.set(key, previous);
    }
    return true;
  };

  const login = async (input, response) => {
    const identifier =
      typeof input.identifier === "string" ? input.identifier.trim() : "";
    const password = input.password;
    if (!identifier || typeof password !== "string") {
      throw makeError(400, "Käyttäjätunnus/sähköposti ja salasana vaaditaan.");
    }
    if (Array.from(password).length > 128) {
      throw makeError(400, "Salasana on liian pitkä.");
    }

    const normalizedEmail = identifier.toLowerCase();
    const user = db
      .prepare(
        `SELECT * FROM users
         WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE`,
      )
      .get(identifier, normalizedEmail);
    const passwordMatches = user
      ? await verifyPassword(password, user.password_hash)
      : await hashPassword(password).then(() => false);
    if (!user || !passwordMatches) {
      throw makeError(401, "Virheellinen käyttäjätunnus/sähköposti tai salasana.");
    }

    createSession(user.id, response);
    return safeUser(user);
  };

  const register = async (input, response) => {
    const username =
      typeof input.username === "string" ? input.username.trim() : "";
    const email =
      typeof input.email === "string" && input.email.trim()
        ? input.email.trim().toLowerCase()
        : null;
    const password = input.password;
    if (
      !/^[A-Za-z0-9_]{3,20}$/.test(username) ||
      username.toLowerCase() === "matsibot"
    ) {
      throw makeError(
        400,
        "Käyttäjänimen tulee olla 3–20 kirjainta, numeroa tai alaviivaa, eikä se voi olla MatsiBot.",
      );
    }
    if (
      email &&
      (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    ) {
      throw makeError(400, "Tarkista sähköpostiosoitteen muoto.");
    }
    validatePassword(password);

    const passwordHash = await hashPassword(password);
    const user = {
      id: crypto.randomUUID(),
      username,
      email,
      passwordHash,
    };
    try {
      db.prepare(
        "INSERT INTO users (id, username, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(user.id, user.username, user.email, user.passwordHash, Date.now());
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
        throw makeError(
          409,
          "Rekisteröinti ei onnistunut annetuilla tiedoilla. Tarkista tiedot ja yritä uudelleen.",
        );
      }
      throw error;
    }
    const createdUser = safeUser({
      id: user.id,
      username: user.username,
      email: user.email,
    });
    onUserCreated?.(createdUser);
    createSession(user.id, response);
    return createdUser;
  };

  const createSteamDestination = (state) => {
    const callback = new URL(steamReturnUrl);
    callback.searchParams.set("state", state);
    const destination = new URL("https://steamcommunity.com/openid/login");
    const parameters = {
      "openid.ns": "http://specs.openid.net/auth/2.0",
      "openid.mode": "checkid_setup",
      "openid.return_to": callback.toString(),
      "openid.realm": `${new URL(steamRealm).origin}/`,
      "openid.identity": "http://specs.openid.net/auth/2.0/identifier_select",
      "openid.claimed_id": "http://specs.openid.net/auth/2.0/identifier_select",
    };
    for (const [key, value] of Object.entries(parameters)) {
      destination.searchParams.set(key, value);
    }
    return destination.toString();
  };

  const createSteamLink = (session) => {
    const state = crypto.randomBytes(32).toString("base64url");
    const stateHash = tokenHash(state);
    const now = Date.now();
    db.prepare("DELETE FROM steam_link_states WHERE expires_at <= ?").run(now);
    db.prepare(
      "INSERT INTO steam_link_states (state_hash, user_id, session_hash, expires_at) VALUES (?, ?, ?, ?)",
    ).run(stateHash, session.user.id, session.tokenHash, now + 10 * 60 * 1000);
    return createSteamDestination(state);
  };

  const createSteamLogin = (response) => {
    const state = crypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    db.prepare("DELETE FROM steam_login_states WHERE expires_at <= ?").run(now);
    db.prepare(
      "INSERT INTO steam_login_states (state_hash, expires_at) VALUES (?, ?)",
    ).run(tokenHash(state), now + 10 * 60 * 1000);
    const attributes = ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=600"];
    if (cookieSecure) attributes.push("Secure");
    appendSetCookie(
      response,
      `${STEAM_LOGIN_COOKIE}=${encodeURIComponent(state)}; ${attributes.join("; ")}`,
    );
    return createSteamDestination(state);
  };

  const clearSteamLoginCookie = (response) => {
    const attributes = ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
    if (cookieSecure) attributes.push("Secure");
    appendSetCookie(response, `${STEAM_LOGIN_COOKIE}=; ${attributes.join("; ")}`);
  };

  const verifySteamAssertion = async (params) => {
    if (
      params.get("openid.mode") !== "id_res" ||
      params.get("openid.ns") !== "http://specs.openid.net/auth/2.0" ||
      params.get("openid.op_endpoint") !==
        "https://steamcommunity.com/openid/login"
    ) {
      return null;
    }
    const signedFields = new Set(
      (params.get("openid.signed") || "").split(","),
    );
    if (
      !["op_endpoint", "claimed_id", "identity", "return_to", "response_nonce"].every(
        (field) => signedFields.has(field),
      )
    ) {
      return null;
    }
    const nonce = params.get("openid.response_nonce") || "";
    const nonceTimestamp = Date.parse(
      /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)/.exec(nonce)?.[1] || "",
    );
    if (
      !Number.isFinite(nonceTimestamp) ||
      Date.now() - nonceTimestamp > 10 * 60 * 1000 ||
      nonceTimestamp - Date.now() > 60 * 1000
    ) {
      return null;
    }
    const claimedId = params.get("openid.claimed_id") || "";
    const identity = params.get("openid.identity") || "";
    const steamMatch = /^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/.exec(
      claimedId,
    );
    if (!steamMatch || identity !== claimedId) return null;

    const verification = new URLSearchParams(params);
    verification.set("openid.mode", "check_authentication");
    const result = await fetchImpl("https://steamcommunity.com/openid/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: verification,
      signal: AbortSignal.timeout(10_000),
    });
    if (!result.ok) return null;
    const body = await result.text();
    return /^is_valid:true\s*$/m.test(body) ? steamMatch[1] : null;
  };

  const getSteamPersona = async (steamId) => {
    if (!steamApiKey) return null;
    const endpoint = new URL(
      "/ISteamUser/GetPlayerSummaries/v2/",
      steamApiBaseUrl,
    );
    endpoint.searchParams.set("key", steamApiKey);
    endpoint.searchParams.set("steamids", steamId);
    const response = await fetchImpl(endpoint, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Steam persona request failed: ${response.status}`);
    }
    const data = await response.json();
    const persona = data?.response?.players?.[0]?.personaname;
    return typeof persona === "string" ? persona.slice(0, 64) : null;
  };

  const handleSteamCallback = async (request, response, url) => {
    if (!steamEnabled) {
      redirectToAuth(response, "steam_error", "disabled");
      return;
    }
    const state = url.searchParams.get("state") || "";
    const stateHash = tokenHash(state);
    const linkState = db
      .prepare("SELECT * FROM steam_link_states WHERE state_hash = ?")
      .get(stateHash);
    const loginState = db
      .prepare("SELECT * FROM steam_login_states WHERE state_hash = ?")
      .get(stateHash);
    const currentSession = getSession(request);
    const isLinkFlow = Boolean(
      linkState &&
        linkState.expires_at > Date.now() &&
        currentSession &&
        currentSession.user.id === linkState.user_id &&
        currentSession.tokenHash === linkState.session_hash,
    );
    const loginCookie = parseCookies(request.headers.cookie)[STEAM_LOGIN_COOKIE];
    const isLoginFlow = Boolean(
      loginState &&
        loginState.expires_at > Date.now() &&
        loginCookie === state,
    );
    if (!isLinkFlow && !isLoginFlow) {
      redirectToAuth(response, "steam_error", "session_expired");
      return;
    }
    if (isLinkFlow) {
      db.prepare("DELETE FROM steam_link_states WHERE state_hash = ?").run(stateHash);
    } else {
      db.prepare("DELETE FROM steam_login_states WHERE state_hash = ?").run(stateHash);
      clearSteamLoginCookie(response);
    }

    const expectedReturnTo = new URL(steamReturnUrl);
    expectedReturnTo.searchParams.set("state", state);
    if (url.searchParams.get("openid.return_to") !== expectedReturnTo.toString()) {
      redirectToAuth(response, "steam_error", "invalid_response");
      return;
    }
    let steamId;
    try {
      steamId = await verifySteamAssertion(url.searchParams);
    } catch (error) {
      console.error("Steam OpenID verification failed:", error.message);
      redirectToAuth(response, "steam_error", "verification_failed");
      return;
    }
    if (!steamId) {
      redirectToAuth(response, "steam_error", "invalid_response");
      return;
    }

    let persona = null;
    try {
      persona = await getSteamPersona(steamId);
    } catch (error) {
      console.error("Steam persona lookup failed:", error.message);
    }
    if (isLinkFlow) {
      try {
        const result = db
          .prepare(
            `UPDATE users SET steam_id = ?, steam_persona = COALESCE(?, steam_persona)
             WHERE id = ? AND (steam_id IS NULL OR steam_id = ?)`,
          )
          .run(steamId, persona, currentSession.user.id, steamId);
        if (result.changes === 0) {
          redirectToAuth(response, "steam_error", "already_linked");
          return;
        }
      } catch (error) {
        if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
          redirectToAuth(response, "steam_error", "already_linked");
          return;
        }
        throw error;
      }
      redirectToAuth(response, "steam", "linked");
      return;
    }

    let user = db.prepare("SELECT * FROM users WHERE steam_id = ?").get(steamId);
    let createdAccount = false;
    if (user) {
      if (persona) {
        db.prepare("UPDATE users SET steam_persona = ? WHERE id = ?").run(
          persona,
          user.id,
        );
      }
    } else {
      const passwordHash = await hashPassword(
        crypto.randomBytes(48).toString("base64url"),
      );
      const baseUsername = `steam_${steamId.slice(-8)}`;
      for (let suffix = 0; suffix < 10_000; suffix += 1) {
        const username =
          suffix === 0 ? baseUsername : `${baseUsername}_${suffix}`;
        if (
          db.prepare("SELECT 1 FROM users WHERE username = ? COLLATE NOCASE")
            .get(username)
        ) {
          continue;
        }
        try {
          db.prepare(
            `INSERT INTO users
             (id, username, email, password_hash, steam_id, steam_persona, created_at)
             VALUES (?, ?, NULL, ?, ?, ?, ?)`,
          ).run(
            crypto.randomUUID(),
            username,
            passwordHash,
            steamId,
            persona,
            Date.now(),
          );
          user = db.prepare("SELECT * FROM users WHERE steam_id = ?").get(steamId);
          createdAccount = true;
          break;
        } catch (error) {
          if (error.code !== "SQLITE_CONSTRAINT_UNIQUE") throw error;
          user = db.prepare("SELECT * FROM users WHERE steam_id = ?").get(steamId);
          if (user) break;
        }
      }
      if (!user) {
        redirectToAuth(response, "steam_error", "account_creation_failed");
        return;
      }
    }
    if (createdAccount) onUserCreated?.(safeUser(user));
    createSession(user.id, response);
    redirectToAuth(response, "steam", createdAccount ? "created" : "logged_in");
  };

  const handleRequest = async (request, response, url) => {
    if (
      !url.pathname.startsWith("/api/auth/") &&
      url.pathname !== "/api/profile/faceit-sync" &&
      url.pathname !== "/api/leaderboard" &&
      !url.pathname.startsWith("/api/users/")
    ) {
      return false;
    }
    try {
      const { pathname } = url;
      if (pathname === "/api/leaderboard") {
        if (request.method !== "GET") {
          sendJson(
            response,
            405,
            { error: "HTTP-metodia ei tueta." },
            { Allow: "GET" },
          );
          return true;
        }
        const requestedLimit = url.searchParams.get("limit");
        const parsedLimit =
          requestedLimit === null ? 25 : Number(requestedLimit);
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
          throw makeError(400, "Leaderboardin limit-arvon pitää olla positiivinen kokonaisluku.");
        }
        const limit = Math.min(parsedLimit, 100);
        const viewer = getSession(request);
        const rows = db
          .prepare(
            `SELECT users.*,
                    COUNT(user_reps.id) AS rep_count,
                    CASE WHEN ? IS NOT NULL AND EXISTS (
                      SELECT 1 FROM user_reps viewer_rep
                      WHERE viewer_rep.from_user_id = ?
                        AND viewer_rep.to_user_id = users.id
                    ) THEN 1 ELSE 0 END AS viewer_has_repped
             FROM users
             LEFT JOIN user_reps ON user_reps.to_user_id = users.id
             GROUP BY users.id
             HAVING COUNT(user_reps.id) > 0
             ORDER BY rep_count DESC, users.username COLLATE NOCASE ASC
             LIMIT ?`,
          )
          .all(viewer?.user.id || null, viewer?.user.id || null, limit);
        sendJson(response, 200, {
          players: rows.map((row) => ({
            id: row.id,
            username: row.username,
            rep_count: row.rep_count,
            viewer_has_repped: Boolean(row.viewer_has_repped),
            faceitLevel: row.faceit_level ?? null,
            faceitElo: row.faceit_elo ?? null,
            premierRating: row.premier_rating ?? null,
            rankUpdatedAt: row.rank_updated_at ?? null,
            faceit_nickname: row.faceit_nickname ?? null,
            rank_source: row.rank_source ?? null,
            faceit_synced_at: row.faceit_synced_at ?? null,
          })),
        });
        return true;
      }
      const repRoute = /^\/api\/users\/([^/]+)\/rep$/.exec(pathname);
      if (repRoute) {
        if (!["POST", "DELETE"].includes(request.method)) {
          sendJson(
            response,
            405,
            { error: "HTTP-metodia ei tueta." },
            { Allow: "POST, DELETE" },
          );
          return true;
        }
        if (request.headers.origin !== webOrigin) {
          sendJson(response, 403, { error: "Origin is not allowed." });
          return true;
        }
        const session = getSession(request);
        if (!session) {
          sendJson(response, 401, { error: "Kirjaudu sisään antaaksesi +repin." });
          return true;
        }
        let targetUserId;
        try {
          targetUserId = decodeURIComponent(repRoute[1]);
        } catch {
          throw makeError(400, "Virheellinen käyttäjätunniste.");
        }
        const target = db
          .prepare("SELECT id FROM users WHERE id = ?")
          .get(targetUserId);
        if (!target) {
          throw makeError(404, "Käyttäjää ei löytynyt.");
        }
        if (request.method === "POST") {
          if (targetUserId === session.user.id) {
            throw makeError(400, "Et voi antaa +repiä itsellesi.");
          }
          const input = await readJson(request);
          if (Object.keys(input).some((key) => key !== "comment")) {
            throw makeError(400, "Pyyntö sisältää tuntemattoman kentän.");
          }
          if (input.comment !== undefined && typeof input.comment !== "string") {
            throw makeError(400, "Kommentin pitää olla tekstiä.");
          }
          const comment =
            typeof input.comment === "string" ? input.comment.trim() : "";
          if (comment.length > 120) {
            throw makeError(400, "Kommentin enimmäispituus on 120 merkkiä.");
          }
          try {
            db.prepare(
              `INSERT INTO user_reps (id, from_user_id, to_user_id, comment, created_at)
               VALUES (?, ?, ?, ?, ?)`,
            ).run(
              crypto.randomUUID(),
              session.user.id,
              targetUserId,
              comment || null,
              Date.now(),
            );
          } catch (error) {
            if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
              throw makeError(409, "Olet jo antanut tälle käyttäjälle +repin.");
            }
            throw error;
          }
          sendJson(response, 201, {
            ok: true,
            ...getRepStats(targetUserId, session.user.id),
          });
          return true;
        }
        db.prepare(
          "DELETE FROM user_reps WHERE from_user_id = ? AND to_user_id = ?",
        ).run(session.user.id, targetUserId);
        sendJson(response, 200, {
          ok: true,
          ...getRepStats(targetUserId, session.user.id),
        });
        return true;
      }
      if (pathname === "/api/auth/me" && request.method === "GET") {
        const session = getSession(request);
        sendJson(response, 200, {
          authenticated: Boolean(session),
          user: session
            ? { ...session.user, ...getRepStats(session.user.id, session.user.id) }
            : null,
          steamEnabled,
          faceit_sync_enabled: faceitSyncEnabled,
        });
        return true;
      }
      if (pathname === "/api/auth/profile/ranks") {
        if (request.method !== "PATCH") {
          sendJson(
            response,
            405,
            { error: "HTTP-metodia ei tueta." },
            { Allow: "PATCH" },
          );
          return true;
        }
        if (request.headers.origin !== webOrigin) {
          sendJson(response, 403, { error: "Origin is not allowed." });
          return true;
        }
        const session = getSession(request);
        if (!session) {
          sendJson(response, 401, { error: "Kirjaudu sisään muokataksesi profiilia." });
          return true;
        }

        const input = await readJson(request);
        const updates = validateProfileRanks(input);
        const assignments = updates.map(({ column }) => `${column} = ?`);
        db.prepare(
          `UPDATE users
           SET ${assignments.join(", ")},
               rank_source = 'manual',
               faceit_synced_at = NULL,
               rank_updated_at = ?
           WHERE id = ?`,
        ).run(...updates.map(({ value }) => value), Date.now(), session.user.id);
        const updatedUser = db
          .prepare("SELECT * FROM users WHERE id = ?")
          .get(session.user.id);
        sendJson(response, 200, {
          user: profileUser(updatedUser, session.user.id),
        });
        return true;
      }
      if (pathname === "/api/profile/faceit-sync") {
        if (request.method !== "POST") {
          sendJson(
            response,
            405,
            { error: "HTTP-metodia ei tueta." },
            { Allow: "POST" },
          );
          return true;
        }
        if (request.headers.origin !== webOrigin) {
          sendJson(response, 403, { error: "Origin is not allowed." });
          return true;
        }
        const session = getSession(request);
        if (!session) {
          sendJson(response, 401, { error: "Kirjaudu sisään FACEIT-synkronointia varten." });
          return true;
        }
        if (!faceitSyncEnabled) {
          sendJson(
            response,
            503,
            {
              error:
                "FACEIT API -synkronointi ei ole käytössä tällä palvelimella. Voit silti tallentaa tasot käsin.",
            },
          );
          return true;
        }

        const input = await readJson(request);
        if (Object.keys(input).some((key) => key !== "nickname")) {
          throw makeError(400, "Pyyntö sisältää tuntemattoman kentän.");
        }
        if (input.nickname !== undefined && typeof input.nickname !== "string") {
          throw makeError(400, "FACEIT-nimimerkin pitää olla tekstiä.");
        }
        const nickname = typeof input.nickname === "string" ? input.nickname.trim() : "";
        if (nickname.length > 50) {
          throw makeError(400, "FACEIT-nimimerkki on liian pitkä.");
        }
        const steamId = session.user.steamId;
        if (!nickname && !steamId) {
          throw makeError(
            400,
            "Anna FACEIT-nimimerkki tai liitä Steam-tili FACEIT-hakua varten.",
          );
        }
        if (!consumeRateLimit(request, response, session.user.id)) return true;

        const playerUrl = new URL(`${faceitApiBaseUrl}/players`);
        if (nickname) {
          playerUrl.searchParams.set("nickname", nickname);
        } else {
          playerUrl.searchParams.set("game", "cs2");
          playerUrl.searchParams.set("game_player_id", steamId);
        }

        let playerResponse;
        try {
          playerResponse = await fetchImpl(playerUrl, {
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${faceitApiKey}`,
            },
            signal: AbortSignal.timeout(10_000),
          });
        } catch {
          throw makeError(502, "FACEIT API -palveluun ei saatu yhteyttä.");
        }
        if (playerResponse.status === 404) {
          throw makeError(404, "FACEIT-pelaajaa ei löytynyt.");
        }
        if (playerResponse.status === 429) {
          throw makeError(429, "FACEIT API rajoitti pyyntöjä. Yritä myöhemmin uudelleen.");
        }
        if (!playerResponse.ok) {
          throw makeError(502, "FACEIT API -palvelu ei hyväksynyt pyyntöä.");
        }

        let player;
        try {
          player = await playerResponse.json();
        } catch {
          throw makeError(502, "FACEIT API palautti virheellisen vastauksen.");
        }
        const faceitProfile = validateFaceitPlayer(player);
        const syncedAt = Date.now();
        db.prepare(
          `UPDATE users
           SET faceit_level = ?,
               faceit_elo = ?,
               faceit_nickname = ?,
               faceit_player_id = ?,
               rank_source = 'faceit_api',
               faceit_synced_at = ?,
               rank_updated_at = ?
           WHERE id = ?`,
        ).run(
          faceitProfile.level,
          faceitProfile.elo,
          faceitProfile.nickname,
          faceitProfile.playerId,
          syncedAt,
          syncedAt,
          session.user.id,
        );
        const updatedUser = db
          .prepare("SELECT * FROM users WHERE id = ?")
          .get(session.user.id);
        sendJson(response, 200, {
          user: profileUser(updatedUser, session.user.id),
        });
        return true;
      }
      if (pathname === "/api/auth/steam/callback" && request.method === "GET") {
        await handleSteamCallback(request, response, url);
        return true;
      }
      if (pathname === "/api/auth/steam" && request.method === "GET") {
        if (!steamEnabled) {
          sendJson(response, 404, { error: "Steam-linkitys ei ole käytössä." });
          return true;
        }
        const session = getSession(request);
        if (!consumeRateLimit(request, response)) return true;
        const destination = session
          ? createSteamLink(session)
          : createSteamLogin(response);
        response.writeHead(303, {
          "Cache-Control": "no-store",
          Location: destination,
        });
        response.end();
        return true;
      }

      const isRegistration = pathname === "/api/auth/register";
      const isLogin = pathname === "/api/auth/login";
      const isLogout = pathname === "/api/auth/logout";
      if (!isRegistration && !isLogin && !isLogout) {
        sendJson(response, 404, { error: "Reittiä ei löytynyt." });
        return true;
      }
      const expectedMethod = "POST";
      if (request.method !== expectedMethod) {
        sendJson(
          response,
          405,
          { error: "HTTP-metodia ei tueta." },
          { Allow: expectedMethod },
        );
        return true;
      }
      if (!consumeRateLimit(request, response)) return true;

      if (isLogout) {
        const session = getSession(request);
        if (session) {
          db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(
            session.tokenHash,
          );
          onSessionRevoked?.(session);
        }
        clearSessionCookie(response);
        sendJson(response, 200, { ok: true });
        return true;
      }

      const input = await readJson(request);
      const user = isRegistration
        ? await register(input, response)
        : await login(input, response);
      sendJson(response, isRegistration ? 201 : 200, {
        user: { ...user, ...getRepStats(user.id, user.id) },
      });
      return true;
    } catch (error) {
      if (error.status) {
        sendJson(response, error.status, { error: error.message });
      } else {
        console.error("Auth route failed:", error);
        sendJson(response, 500, { error: "Tunnistautumisessa tapahtui virhe." });
      }
      return true;
    }
  };

  return {
    handleRequest,
    getSession,
    getWebSocketUser(request) {
      return getSession(request)?.user || null;
    },
    getWebSocketSession(request) {
      return getSession(request);
    },
    isRegisteredUsername(username) {
      return (
        typeof username === "string" &&
        Boolean(
          db
            .prepare("SELECT 1 FROM users WHERE username = ? COLLATE NOCASE")
            .get(username),
        )
      );
    },
    webOrigin,
    close() {
      db.close();
    },
  };
}
