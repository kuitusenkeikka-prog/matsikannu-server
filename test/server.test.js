import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { WebSocket } from "ws";
import Database from "better-sqlite3";
import { createAuthService } from "../auth.js";

const serverPath = fileURLToPath(new URL("../server.js", import.meta.url));

async function getAvailablePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

function createClient(port, options = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, options);
  const queue = [];
  const waiters = [];

  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    const index = waiters.findIndex((waiter) => waiter.predicate(message));
    if (index === -1) {
      queue.push(message);
      return;
    }

    const [waiter] = waiters.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  });

  return {
    socket,
    waitFor(predicate) {
      const index = queue.findIndex(predicate);
      if (index !== -1) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index !== -1) waiters.splice(index, 1);
            reject(new Error("Timed out waiting for WebSocket message"));
          }, 3000),
        };
        waiters.push(waiter);
      });
    },
  };
}

async function connectWithRetry(port, options = {}) {
  let lastError;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const client = createClient(port, options);
    try {
      await new Promise((resolve, reject) => {
        client.socket.once("open", resolve);
        client.socket.once("error", reject);
      });
      return client;
    } catch (error) {
      lastError = error;
      client.socket.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw lastError ?? new Error("WebSocket server did not start");
}

function startServer(port, extraEnv = {}) {
  return spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      SESSION_SECRET: "test-session-secret-012345678901234567890",
      AUTH_DB_PATH: ":memory:",
      COOKIE_SECURE: "false",
      FACEIT_API_KEY: "",
      FACEIT_API_BASE_URL: "https://open.faceit.com/data/v4",
      ...extraEnv,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function mockRequest(url, { method = "GET", headers = {}, body = "" } = {}) {
  return {
    url,
    method,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() {
      if (body) yield Buffer.from(body);
    },
  };
}

function mockResponse() {
  const headers = new Map();
  return {
    headers,
    statusCode: 0,
    body: "",
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
    },
    getHeader(name) {
      return headers.get(name.toLowerCase());
    },
    writeHead(status, values = {}) {
      this.statusCode = status;
      for (const [name, value] of Object.entries(values)) this.setHeader(name, value);
    },
    end(body = "") {
      this.body = body;
    },
  };
}

async function callAuth(auth, url, options = {}) {
  const request = mockRequest(url, options);
  const response = mockResponse();
  const handled = await auth.handleRequest(
    request,
    response,
    new URL(url, "https://matsikannu-server.example"),
  );
  assert.equal(handled, true);
  return response;
}

function cookieFrom(response, name) {
  const setCookies = response.getHeader("set-cookie");
  const values = Array.isArray(setCookies) ? setCookies : [setCookies];
  const cookie = values.find((value) => value?.startsWith(`${name}=`));
  assert.ok(cookie, `Expected ${name} cookie`);
  return cookie.split(";", 1)[0];
}

async function completeSteamOpenId(auth, startResponse, steamId, cookie) {
  const providerUrl = new URL(startResponse.getHeader("location"));
  const returnTo = new URL(providerUrl.searchParams.get("openid.return_to"));
  const callback = new URL(returnTo);
  const nonce = `${new Date().toISOString().replace(/\.\d{3}Z$/, "Z")}steam-test`;
  const claimedId = `https://steamcommunity.com/openid/id/${steamId}`;
  const assertions = {
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "id_res",
    "openid.op_endpoint": "https://steamcommunity.com/openid/login",
    "openid.claimed_id": claimedId,
    "openid.identity": claimedId,
    "openid.return_to": returnTo.toString(),
    "openid.response_nonce": nonce,
    "openid.signed":
      "op_endpoint,claimed_id,identity,return_to,response_nonce",
    "openid.sig": "mock-signature",
  };
  for (const [key, value] of Object.entries(assertions)) {
    callback.searchParams.set(key, value);
  }
  return callAuth(auth, `${callback.pathname}${callback.search}`, {
    headers: cookie ? { cookie } : {},
  });
}

async function stopServer(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  server.kill();
  await exited;
}

async function startFaceitMock(port) {
  const requests = [];
  const server = createHttpServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    requests.push({
      pathname: url.pathname,
      searchParams: url.searchParams,
      authorization: request.headers.authorization,
    });
    const nickname = url.searchParams.get("nickname");
    if (nickname === "missing") {
      response.writeHead(404);
      response.end();
      return;
    }
    if (nickname === "upstream-error") {
      response.writeHead(500);
      response.end("private upstream error");
      return;
    }
    if (nickname === "upstream-rate") {
      response.writeHead(429);
      response.end();
      return;
    }

    const player = url.searchParams.has("game_player_id")
      ? {
          player_id: "steam-faceit-player",
          nickname: "SteamLinkedPlayer",
          games: { cs2: { skill_level: 10, faceit_elo: 3000 } },
        }
      : {
          player_id: "nickname-faceit-player",
          nickname: "VerifiedPlayer",
          games: { cs2: { skill_level: 8, faceit_elo: 2400 } },
        };
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(player));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { server, requests };
}

async function stopHttpServer(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

async function waitForAuthApi(port, server) {
  let lastError;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/auth/me`);
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    if (server.exitCode !== null) {
      throw new Error(`Auth server exited before startup: ${lastError || server.exitCode}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw lastError ?? new Error("Auth API did not start");
}

test("pool creation and membership broadcasts preserve normalized match details", { timeout: 15000 }, async () => {
  const port = await getAvailablePort();
  const server = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "test",
      SESSION_SECRET: "test-session-secret-012345678901234567890",
      AUTH_DB_PATH: ":memory:",
      COOKIE_SECURE: "false",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serverError = "";
  server.stderr.setEncoding("utf8");
  server.stderr.on("data", (chunk) => {
    serverError += chunk;
  });
  const clients = [];

  try {
    const owner = await connectWithRetry(port);
    clients.push(owner);
    const member = await connectWithRetry(port);
    clients.push(member);
    const [ownerNick, memberNick] = await Promise.all([
      owner.waitFor((message) => message.type === "nick_assigned"),
      member.waitFor((message) => message.type === "nick_assigned"),
    ]);
    await Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);

    const memberSawLeave = member.waitFor(
      (message) =>
        message.type === "system" &&
        message.text === `${ownerNick.nick} poistui kanavalta.`,
    );
    const ownerJoinedRoom = owner.waitFor(
      (message) =>
        message.type === "room_joined" && message.room === "#test-room",
    );
    owner.socket.send(JSON.stringify({ type: "join", room: "#test-room" }));
    await Promise.all([memberSawLeave, ownerJoinedRoom]);

    const ownerReturned = owner.waitFor(
      (message) => message.type === "room_joined" && message.room === "#matsi",
    );
    owner.socket.send(JSON.stringify({ type: "join", room: "#matsi" }));
    await ownerReturned;

    const createBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    owner.socket.send(JSON.stringify({
      type: "pool_add",
      game: "  Rocket League  ",
      title: "Cross-client match",
      maxPlayers: 16,
      discordUrl: " https://discord.gg/abc123 ",
      voiceLabel: "  Lobby 2  ",
    }));
    const [ownerCreated, memberCreated] = await createBroadcasts;
    const created = ownerCreated.matches.find((match) => match.title === "Cross-client match");
    const createdForMember = memberCreated.matches.find((match) => match.id === created?.id);
    assert.ok(created);
    assert.ok(createdForMember);
    for (const match of [created, createdForMember]) {
      assert.equal(match.game, "Rocket League");
      assert.equal(match.maxPlayers, 16);
      assert.deepEqual(match.members, [ownerNick.nick]);
      assert.equal(match.discordUrl, "https://discord.gg/abc123");
      assert.equal(match.voiceLabel, "Lobby 2");
    }

    const joinBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    member.socket.send(JSON.stringify({ type: "pool_join", id: created.id }));
    const [ownerJoined, memberJoined] = await joinBroadcasts;
    for (const pool of [ownerJoined, memberJoined]) {
      const match = pool.matches.find((entry) => entry.id === created.id);
      assert.deepEqual(match.members, [ownerNick.nick, memberNick.nick]);
      assert.equal(match.discordUrl, "https://discord.gg/abc123");
      assert.equal(match.voiceLabel, "Lobby 2");
    }

    const leaveBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    member.socket.send(JSON.stringify({ type: "pool_leave", id: created.id }));
    const [ownerLeft, memberLeft] = await leaveBroadcasts;
    for (const pool of [ownerLeft, memberLeft]) {
      const match = pool.matches.find((entry) => entry.id === created.id);
      assert.deepEqual(match.members, [ownerNick.nick]);
      assert.equal(match.discordUrl, "https://discord.gg/abc123");
      assert.equal(match.voiceLabel, "Lobby 2");
    }

    const normalizedBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    owner.socket.send(JSON.stringify({
      type: "pool_add",
      game: " 12345678901234567890 ",
      title: "Invalid optional fields",
      discordUrl: "https://not-discord.example/invite/abc123",
      voiceLabel: `  ${"v".repeat(45)}  `,
    }));
    const normalizedPools = await normalizedBroadcasts;
    for (const pool of normalizedPools) {
      const normalized = pool.matches.find((match) => match.title === "Invalid optional fields");
      assert.equal(normalized.game, "1234567890123456");
      assert.equal(normalized.discordUrl, "");
      assert.equal(normalized.voiceLabel, "v".repeat(40));
      assert.deepEqual(normalized.members, [ownerNick.nick]);
    }

    const emptyGameBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    owner.socket.send(JSON.stringify({
      type: "pool_add",
      game: "   ",
      title: "Empty game fallback",
    }));
    const emptyGamePools = await emptyGameBroadcasts;
    for (const pool of emptyGamePools) {
      const emptyGame = pool.matches.find((match) => match.title === "Empty game fallback");
      assert.equal(emptyGame.game, "CS2");
      assert.equal(emptyGame.discordUrl, "");
      assert.equal(emptyGame.voiceLabel, "");
    }

    const discordComBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    owner.socket.send(JSON.stringify({
      type: "pool_add",
      game: "Apex",
      title: "Discord.com invite",
      discordUrl: "https://discord.com/invite/xyz789",
    }));
    const [discordComOwner, discordComMember] = await discordComBroadcasts;
    for (const pool of [discordComOwner, discordComMember]) {
      const match = pool.matches.find((entry) => entry.title === "Discord.com invite");
      assert.equal(match.game, "Apex");
      assert.equal(match.discordUrl, "https://discord.com/invite/xyz789");
      assert.equal(match.voiceLabel, "");
    }

    const ircAddBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    owner.socket.send(JSON.stringify({
      type: "chat",
      text: "!add Valorant ranked",
    }));
    const [ircOwnerAdded, ircMemberAdded] = await ircAddBroadcasts;
    const ircAdd = ircOwnerAdded.matches.find((match) => match.title === "ranked");
    assert.ok(ircMemberAdded.matches.some((match) => match.id === ircAdd?.id));
    assert.equal(ircAdd.game, "Valorant");

    const ircJoinBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    member.socket.send(JSON.stringify({ type: "chat", text: `!join ${ircAdd.id}` }));
    const [ircOwnerJoined, ircMemberJoined] = await ircJoinBroadcasts;
    for (const pool of [ircOwnerJoined, ircMemberJoined]) {
      const match = pool.matches.find((entry) => entry.id === ircAdd.id);
      assert.deepEqual(match.members, [ownerNick.nick, memberNick.nick]);
    }

    const ircLeaveBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    member.socket.send(JSON.stringify({ type: "chat", text: `!leave #${ircAdd.id}` }));
    const [ircOwnerLeft, ircMemberLeft] = await ircLeaveBroadcasts;
    for (const pool of [ircOwnerLeft, ircMemberLeft]) {
      const match = pool.matches.find((entry) => entry.id === ircAdd.id);
      assert.deepEqual(match.members, [ownerNick.nick]);
    }

    const deleteBroadcasts = Promise.all([
      owner.waitFor((message) => message.type === "pool"),
      member.waitFor((message) => message.type === "pool"),
    ]);
    owner.socket.send(JSON.stringify({ type: "pool_del", id: ircAdd.id }));
    const [ownerDeleted, memberDeleted] = await deleteBroadcasts;
    for (const pool of [ownerDeleted, memberDeleted]) {
      assert.equal(pool.matches.some((entry) => entry.id === ircAdd.id), false);
    }

    const dmForOwner = owner.waitFor((message) => message.type === "dm");
    const dmForMember = member.waitFor((message) => message.type === "dm");
    owner.socket.send(JSON.stringify({ type: "dm", to: memberNick.nick, text: "still works" }));
    assert.equal((await dmForOwner).text, "still works");
    assert.equal((await dmForMember).text, "still works");
  } catch (error) {
    if (serverError) error.message += `\nServer stderr: ${serverError}`;
    throw error;
  } finally {
    for (const client of clients) client.socket.close();
    await stopServer(server);
  }
});

test("account sessions survive reloads, authenticate WebSockets, and revoke on logout", { timeout: 30000 }, async () => {
  const port = await getAvailablePort();
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "matsikannu-auth-"));
  const databasePath = path.join(dataDirectory, "accounts.sqlite");
  const legacyDatabase = new Database(databasePath);
  legacyDatabase.exec(`
    CREATE TABLE users (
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
      created_at INTEGER NOT NULL
    );
    INSERT INTO users (id, username, email, password_hash, created_at)
    VALUES ('legacy-user', 'legacy', 'legacy@example.test', 'legacy-hash', 1);
  `);
  legacyDatabase.close();
  let server = startServer(port, { AUTH_STORE_PATH: databasePath });
  const clients = [];

  try {
    await waitForAuthApi(port, server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const migratedDatabase = new Database(databasePath);
    const migratedColumns = new Set(
      migratedDatabase.pragma("table_info(users)").map((column) => column.name),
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
      assert.equal(migratedColumns.has(column), true);
    }
    assert.equal(
      migratedDatabase.prepare("SELECT username FROM users WHERE id = ?").get("legacy-user")
        .username,
      "legacy",
    );
    migratedDatabase.close();

    const guestSocket = await connectWithRetry(port);
    clients.push(guestSocket);
    let guestNick = await guestSocket.waitFor(
      (message) => message.type === "nick_assigned",
    );
    guestSocket.socket.send(JSON.stringify({ type: "nick", nick: "samu" }));
    guestNick = await guestSocket.waitFor(
      (message) => message.type === "nick_assigned",
    );
    assert.equal(guestNick.nick, "samu");

    const password = "correct horse battery staple";
    const weakRegistration = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "samu", password: "short" }),
    });
    assert.equal(weakRegistration.status, 400);

    const registration = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "samu",
        email: "samu@example.test",
        password,
      }),
    });
    assert.equal(registration.status, 201);
    const registered = await registration.json();
    assert.equal(registered.user.username, "samu");
    assert.equal(registered.user.email, "samu@example.test");
    assert.equal("passwordHash" in registered.user, false);
    guestNick = await guestSocket.waitFor(
      (message) => message.type === "nick_assigned",
    );
    assert.match(guestNick.nick, /^vieras_[a-f0-9]{8}$/i);
    const duplicateRegistration = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "samu",
        email: "other@example.test",
        password,
      }),
    });
    assert.equal(duplicateRegistration.status, 409);
    const duplicateError = (await duplicateRegistration.json()).error;
    assert.match(duplicateError, /Rekisteröinti ei onnistunut/i);
    assert.doesNotMatch(duplicateError, /samu|sähköposti|käyttäjänimi/i);

    const registerCookie = registration.headers.get("set-cookie");
    assert.match(registerCookie, /HttpOnly/i);
    assert.match(registerCookie, /SameSite=Lax/i);
    const registerToken = registerCookie.split(";", 1)[0];
    const sessionResponse = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: registerToken },
    });
    assert.deepEqual(await sessionResponse.json(), {
      authenticated: true,
      user: {
        id: registered.user.id,
        username: "samu",
        email: "samu@example.test",
        steamId: null,
        steamPersona: null,
        faceitLevel: null,
        faceitElo: null,
        premierRating: null,
        rankUpdatedAt: null,
        faceit_nickname: null,
        faceit_player_id: null,
        rank_source: null,
        faceit_synced_at: null,
        rep_count: 0,
        viewer_has_repped: false,
      },
      steamEnabled: false,
      faceit_sync_enabled: false,
    });
    const disabledFaceitSync = await fetch(
      `${baseUrl}/api/profile/faceit-sync`,
      {
        method: "POST",
        headers: {
          Cookie: registerToken,
          Origin: "http://localhost:5173",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
    );
    assert.equal(disabledFaceitSync.status, 503);
    assert.match((await disabledFaceitSync.json()).error, /ei ole käytössä tällä palvelimella/i);
    const allowedOrigin = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Origin: "http://localhost:5173" },
    });
    assert.equal(
      allowedOrigin.headers.get("access-control-allow-origin"),
      "http://localhost:5173",
    );
    assert.equal(
      allowedOrigin.headers.get("access-control-allow-credentials"),
      "true",
    );
    assert.equal(
      allowedOrigin.headers.get("x-content-type-options"),
      "nosniff",
    );
    assert.equal(
      allowedOrigin.headers.get("referrer-policy"),
      "no-referrer",
    );
    assert.equal(
      allowedOrigin.headers.get("permissions-policy"),
      "camera=(), microphone=(), geolocation=()",
    );
    assert.match(
      allowedOrigin.headers.get("content-security-policy"),
      /default-src 'none'/,
    );
    assert.equal(allowedOrigin.headers.get("x-frame-options"), "DENY");
    const profilePreflight = await fetch(`${baseUrl}/api/auth/profile/ranks`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "PATCH",
      },
    });
    assert.match(
      profilePreflight.headers.get("access-control-allow-methods"),
      /PATCH/,
    );

    const profileEndpoint = `${baseUrl}/api/auth/profile/ranks`;
    const rankHeaders = {
      Cookie: registerToken,
      Origin: "http://localhost:5173",
      "Content-Type": "application/json",
    };
    const unauthenticatedRanks = await fetch(profileEndpoint, {
      method: "PATCH",
      headers: {
        Origin: "http://localhost:5173",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ faceitLevel: 5 }),
    });
    assert.equal(unauthenticatedRanks.status, 401);
    const missingOrigin = await fetch(profileEndpoint, {
      method: "PATCH",
      headers: {
        Cookie: registerToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ faceitLevel: 5 }),
    });
    assert.equal(missingOrigin.status, 403);

    for (const invalidRanks of [
      { faceitLevel: 0 },
      { faceitLevel: 11 },
      { faceitLevel: 10.5 },
      { faceitElo: 99 },
      { faceitElo: 5001 },
      { faceitElo: "2500" },
      { premierRating: -1 },
      { premierRating: 45001 },
      { extra: 1 },
      {},
    ]) {
      const invalidResponse = await fetch(profileEndpoint, {
        method: "PATCH",
        headers: rankHeaders,
        body: JSON.stringify(invalidRanks),
      });
      assert.equal(invalidResponse.status, 400, JSON.stringify(invalidRanks));
      assert.equal(typeof (await invalidResponse.json()).error, "string");
    }
    const clearRanks = await fetch(profileEndpoint, {
      method: "PATCH",
      headers: rankHeaders,
      body: JSON.stringify({ faceitLevel: null, faceitElo: null, premierRating: null }),
    });
    assert.equal(clearRanks.status, 200);
    const rankUpdate = await fetch(profileEndpoint, {
      method: "PATCH",
      headers: rankHeaders,
      body: JSON.stringify({ faceitLevel: 10, faceitElo: 5000, premierRating: 45000 }),
    });
    assert.equal(rankUpdate.status, 200);
    const savedRanks = (await rankUpdate.json()).user;
    assert.equal(savedRanks.faceitLevel, 10);
    assert.equal(savedRanks.faceitElo, 5000);
    assert.equal(savedRanks.premierRating, 45000);
    assert.equal(Number.isInteger(savedRanks.rankUpdatedAt), true);
    assert.equal(savedRanks.rank_source, "manual");
    assert.equal(savedRanks.faceit_synced_at, null);

    const authenticatedSocket = await connectWithRetry(port, {
      headers: { Cookie: registerToken },
    });
    clients.push(authenticatedSocket);
    const accountNick = await authenticatedSocket.waitFor(
      (message) => message.type === "nick_assigned",
    );
    assert.equal(accountNick.nick, "samu");
    await Promise.all([
      authenticatedSocket.waitFor((message) => message.type === "pool"),
      guestSocket.waitFor((message) => message.type === "pool"),
    ]);
    guestSocket.socket.send(JSON.stringify({ type: "nick", nick: "SAMU" }));
    const reservedNick = await guestSocket.waitFor(
      (message) =>
        message.type === "system" &&
        message.text.includes("varattu käyttäjätilille"),
    );
    assert.match(reservedNick.text, /varattu käyttäjätilille/i);
    const retainedGuestNick = await guestSocket.waitFor(
      (message) => message.type === "nick_assigned",
    );
    assert.equal(retainedGuestNick.nick, guestNick.nick);

    const authenticatedPool = authenticatedSocket.waitFor(
      (message) => message.type === "pool",
    );
    authenticatedSocket.socket.send(JSON.stringify({
      type: "pool_add",
      title: "Account-owned match",
      game: "CS2",
    }));
    const accountPool = await authenticatedPool;
    const accountMatch = accountPool.matches.find(
      (match) => match.title === "Account-owned match",
    );
    assert.ok(accountMatch);
    guestSocket.socket.send(JSON.stringify({
      type: "pool_del",
      id: accountMatch.id,
    }));
    const deniedDelete = await guestSocket.waitFor(
      (message) =>
        message.type === "system" &&
        message.text.includes("Vain matsin luoja"),
    );
    assert.match(deniedDelete.text, /Vain matsin luoja/);

    const logoutClosed = new Promise((resolve) => {
      authenticatedSocket.socket.once("close", (code) => resolve(code));
    });
    const logout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: registerToken, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
    assert.equal(await logoutClosed, 4001);
    const loggedOut = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: registerToken },
    });
    assert.equal((await loggedOut.json()).authenticated, false);

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "SAMU@example.test", password }),
    });
    assert.equal(login.status, 200);
    const loginCookie = login.headers.get("set-cookie").split(";", 1)[0];

    await stopServer(server);
    const nextPort = await getAvailablePort();
    server = startServer(nextPort, { AUTH_STORE_PATH: databasePath });
    await waitForAuthApi(nextPort, server);
    const restoredSession = await fetch(
      `http://127.0.0.1:${nextPort}/api/auth/me`,
      { headers: { Cookie: loginCookie } },
    );
    const restoredProfile = await restoredSession.json();
    assert.equal(restoredProfile.authenticated, true);
    assert.deepEqual(
      {
        faceitLevel: restoredProfile.user.faceitLevel,
        faceitElo: restoredProfile.user.faceitElo,
        premierRating: restoredProfile.user.premierRating,
        rankUpdatedAt: restoredProfile.user.rankUpdatedAt,
      },
      {
        faceitLevel: 10,
        faceitElo: 5000,
        premierRating: 45000,
        rankUpdatedAt: savedRanks.rankUpdatedAt,
      },
    );
    const clearElo = await fetch(
      `http://127.0.0.1:${nextPort}/api/auth/profile/ranks`,
      {
        method: "PATCH",
        headers: {
          Cookie: loginCookie,
          Origin: "http://localhost:5173",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ faceitElo: null }),
      },
    );
    assert.equal(clearElo.status, 200);
    const clearedProfile = (await clearElo.json()).user;
    assert.deepEqual(
      {
        faceitLevel: clearedProfile.faceitLevel,
        faceitElo: clearedProfile.faceitElo,
        premierRating: clearedProfile.premierRating,
      },
      { faceitLevel: 10, faceitElo: null, premierRating: 45000 },
    );
    const lowerBoundaryRanks = await fetch(
      `http://127.0.0.1:${nextPort}/api/auth/profile/ranks`,
      {
        method: "PATCH",
        headers: {
          Cookie: loginCookie,
          Origin: "http://localhost:5173",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          faceitLevel: 1,
          faceitElo: 100,
          premierRating: 0,
        }),
      },
    );
    assert.equal(lowerBoundaryRanks.status, 200);
    const minimumRanks = (await lowerBoundaryRanks.json()).user;
    assert.deepEqual(
      {
        faceitLevel: minimumRanks.faceitLevel,
        faceitElo: minimumRanks.faceitElo,
        premierRating: minimumRanks.premierRating,
      },
      { faceitLevel: 1, faceitElo: 100, premierRating: 0 },
    );

    const rejectedOrigin = await fetch(
      `http://127.0.0.1:${nextPort}/api/auth/me`,
      { headers: { Origin: "https://attacker.example" } },
    );
    assert.equal(rejectedOrigin.status, 403);
  } finally {
    for (const client of clients) client.socket.close();
    await stopServer(server);
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("WebSocket limits message size and throttles event floods", { timeout: 15000 }, async () => {
  const port = await getAvailablePort();
  const server = startServer(port);
  let client;
  try {
    await waitForAuthApi(port, server);
    const rejectedOriginSocket = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Origin: "https://untrusted.example" },
    });
    const originStatus = await new Promise((resolve, reject) => {
      rejectedOriginSocket.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode);
      });
      rejectedOriginSocket.once("open", () => reject(new Error("Foreign WS origin was accepted")));
      rejectedOriginSocket.once("error", reject);
    });
    assert.equal(originStatus, 403);
    rejectedOriginSocket.close();

    client = await connectWithRetry(port);
    for (let index = 0; index < 31; index += 1) {
      client.socket.send(JSON.stringify({ type: "chat", text: `flood-${index}` }));
    }
    const rateNotice = await client.waitFor(
      (message) =>
        message.type === "system" && message.text.includes("liian nopeasti"),
    );
    assert.match(rateNotice.text, /liian nopeasti/i);

    const close = new Promise((resolve) => {
      client.socket.once("close", (code) => resolve(code));
    });
    client.socket.send(JSON.stringify({
      type: "chat",
      text: "x".repeat(17 * 1024),
    }));
    assert.equal(await close, 1009);
  } finally {
    client?.socket.close();
    await stopServer(server);
  }
});

test("+rep routes require accounts, prevent duplicates and self-reps, and rank leaderboard", { timeout: 30000 }, async () => {
  const port = await getAvailablePort();
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "matsikannu-reps-"));
  const databasePath = path.join(dataDirectory, "accounts.sqlite");
  const server = startServer(port, { AUTH_STORE_PATH: databasePath });

  try {
    await waitForAuthApi(port, server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const origin = "http://localhost:5173";
    const register = async (username) => {
      const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username,
          password: "correct horse battery staple",
        }),
      });
      assert.equal(response.status, 201);
      return {
        user: (await response.json()).user,
        cookie: response.headers.get("set-cookie").split(";", 1)[0],
      };
    };
    const [samu, jere, allu] = await Promise.all([
      register("samu"),
      register("jere"),
      register("allu"),
    ]);
    const emptyLeaderboard = await fetch(`${baseUrl}/api/leaderboard`);
    assert.deepEqual((await emptyLeaderboard.json()).players, []);
    const sendRep = (user, targetId, method = "POST", body, requestOrigin = origin) =>
      fetch(`${baseUrl}/api/users/${encodeURIComponent(targetId)}/rep`, {
        method,
        headers: {
          Cookie: user?.cookie || "",
          Origin: requestOrigin,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const repPreflight = await fetch(
      `${baseUrl}/api/users/${encodeURIComponent(jere.user.id)}/rep`,
      {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "DELETE",
        },
      },
    );
    assert.equal(repPreflight.status, 204);
    assert.match(
      repPreflight.headers.get("access-control-allow-methods"),
      /DELETE/,
    );
    assert.equal(
      (await sendRep(samu, jere.user.id, "POST", {}, "https://attacker.example"))
        .status,
      403,
      "rep mutations reject a foreign web origin",
    );
    assert.equal((await sendRep(null, jere.user.id)).status, 401);
    assert.equal((await sendRep(samu, samu.user.id)).status, 400);
    assert.equal(
      (await sendRep(samu, jere.user.id, "POST", { comment: "x".repeat(121) }))
        .status,
      400,
    );

    const firstRep = await sendRep(samu, jere.user.id, "POST", {
      comment: "Hyvä pelikaveri",
    });
    assert.equal(firstRep.status, 201);
    assert.deepEqual(await firstRep.json(), {
      ok: true,
      rep_count: 1,
      viewer_has_repped: true,
    });
    assert.equal((await sendRep(samu, jere.user.id)).status, 409);
    assert.equal((await sendRep(allu, jere.user.id)).status, 201);
    assert.equal((await sendRep(allu, samu.user.id)).status, 201);

    const leaderboardResponse = await fetch(
      `${baseUrl}/api/leaderboard?limit=2`,
      { headers: { Cookie: allu.cookie } },
    );
    assert.equal(leaderboardResponse.status, 200);
    const leaderboard = (await leaderboardResponse.json()).players;
    assert.deepEqual(
      leaderboard.map(({ id, rep_count, viewer_has_repped }) => ({
        id,
        rep_count,
        viewer_has_repped,
      })),
      [
        { id: jere.user.id, rep_count: 2, viewer_has_repped: true },
        { id: samu.user.id, rep_count: 1, viewer_has_repped: true },
      ],
    );

    const profileResponse = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: jere.cookie },
    });
    const profile = (await profileResponse.json()).user;
    assert.equal(profile.rep_count, 2);
    assert.equal(profile.viewer_has_repped, false);

    const removeRep = await sendRep(samu, jere.user.id, "DELETE");
    assert.equal(removeRep.status, 200);
    assert.deepEqual(await removeRep.json(), {
      ok: true,
      rep_count: 1,
      viewer_has_repped: false,
    });

    const database = new Database(databasePath);
    const repSchema = database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_reps'")
      .get().sql;
    const repIndex = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get("idx_user_reps_to_user");
    assert.match(repSchema, /UNIQUE\s*\(from_user_id,\s*to_user_id\)/i);
    assert.ok(repIndex);
    database.close();
  } finally {
    await stopServer(server);
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("Steam OpenID supports new accounts, login, and linking only when configured", { timeout: 30000 }, async () => {
  const disabledAuth = createAuthService({
    env: {
      NODE_ENV: "test",
      SESSION_SECRET: "test-session-secret-012345678901234567890",
      AUTH_DB_PATH: ":memory:",
      STEAM_ENABLED: "true",
    },
  });
  try {
    const disabledMe = await callAuth(disabledAuth, "/api/auth/me");
    assert.equal(JSON.parse(disabledMe.body).steamEnabled, false);
    const disabledStart = await callAuth(disabledAuth, "/api/auth/steam");
    assert.equal(disabledStart.statusCode, 404);
  } finally {
    disabledAuth.close();
  }

  const keylessAuth = createAuthService({
    env: {
      NODE_ENV: "test",
      SESSION_SECRET: "test-session-secret-012345678901234567890",
      AUTH_DB_PATH: ":memory:",
      COOKIE_SECURE: "false",
      STEAM_ENABLED: "true",
      STEAM_REALM: "https://matsikannu-server.example/",
      STEAM_RETURN_URL:
        "https://matsikannu-server.example/api/auth/steam/callback",
    },
  });
  try {
    const keylessMe = await callAuth(keylessAuth, "/api/auth/me");
    assert.equal(JSON.parse(keylessMe.body).steamEnabled, true);
    assert.equal(
      (await callAuth(keylessAuth, "/api/auth/steam")).statusCode,
      303,
    );
  } finally {
    keylessAuth.close();
  }

  const steamApiKey = "steam-test-api-key";
  const auth = createAuthService({
    env: {
      NODE_ENV: "production",
      SESSION_SECRET: "test-session-secret-012345678901234567890",
      AUTH_DB_PATH: ":memory:",
      WEB_ORIGIN: "https://web.example",
      COOKIE_SECURE: "true",
      COOKIE_SAME_SITE: "Lax",
      STEAM_ENABLED: "true",
      STEAM_REALM: "https://matsikannu-server.example/",
      STEAM_RETURN_URL:
        "https://matsikannu-server.example/api/auth/steam/callback",
      STEAM_API_KEY: steamApiKey,
    },
    fetchImpl: async (input, options = {}) => {
      const url = new URL(input);
      if (url.hostname === "steamcommunity.com") {
        assert.match(String(options.body), /openid.mode=check_authentication/);
        return { ok: true, text: async () => "is_valid:true\n" };
      }
      if (url.pathname === "/ISteamUser/GetPlayerSummaries/v2/") {
        assert.equal(url.searchParams.get("key"), steamApiKey);
        return {
          ok: true,
          json: async () => ({
            response: { players: [{ personaname: "Steam Test Player" }] },
          }),
        };
      }
      throw new Error(`Unexpected mock upstream ${url.origin}${url.pathname}`);
    },
  });

  try {
    const initialMe = await callAuth(auth, "/api/auth/me");
    assert.equal(JSON.parse(initialMe.body).steamEnabled, true);

    const steamId = "76561198000000001";
    const steamStart = await callAuth(auth, "/api/auth/steam");
    assert.equal(steamStart.statusCode, 303);
    const stateCookie = cookieFrom(steamStart, "matsi_steam_login");
    const invalidCsrfCallback = await completeSteamOpenId(auth, steamStart, steamId);
    assert.match(
      new URL(invalidCsrfCallback.getHeader("location")).search,
      /steam_error=session_expired/,
    );

    const createdResponse = await completeSteamOpenId(
      auth,
      steamStart,
      steamId,
      stateCookie,
    );
    assert.match(
      new URL(createdResponse.getHeader("location")).search,
      /steam=created/,
    );
    assert.equal(new URL(createdResponse.getHeader("location")).origin, "https://web.example");
    assert.equal(new URL(createdResponse.getHeader("location")).pathname, "/kirjaudu");
    const createdSession = cookieFrom(createdResponse, "matsi_session");
    const sessionSetCookie = (createdResponse.getHeader("set-cookie") || [])
      .find((cookie) => cookie.startsWith("matsi_session="));
    assert.match(sessionSetCookie, /Path=\//i);
    assert.match(sessionSetCookie, /HttpOnly/i);
    assert.match(sessionSetCookie, /SameSite=None/i);
    assert.match(sessionSetCookie, /Secure/i);
    assert.doesNotMatch(sessionSetCookie, /;\s*Domain=/i);
    assert.ok(
      (createdResponse.getHeader("set-cookie") || [])
        .toString()
        .includes("matsi_steam_login=;"),
    );
    const createdMe = await callAuth(auth, "/api/auth/me", {
      headers: { cookie: createdSession },
    });
    const createdUser = JSON.parse(createdMe.body).user;
    assert.match(createdUser.username, /^steam_\d{8}(?:_\d+)?$/);
    assert.equal(createdUser.steamId, steamId);
    assert.equal(createdUser.steamPersona, "Steam Test Player");

    const loginStart = await callAuth(auth, "/api/auth/steam");
    const loginResponse = await completeSteamOpenId(
      auth,
      loginStart,
      steamId,
      cookieFrom(loginStart, "matsi_steam_login"),
    );
    assert.match(new URL(loginResponse.getHeader("location")).search, /steam=logged_in/);
    const loggedInMe = await callAuth(auth, "/api/auth/me", {
      headers: { cookie: cookieFrom(loginResponse, "matsi_session") },
    });
    assert.equal(JSON.parse(loggedInMe.body).user.id, createdUser.id);

    const registration = await callAuth(auth, "/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "existinguser",
        password: "correct horse battery staple",
      }),
    });
    assert.equal(registration.statusCode, 201);
    const existingCookie = cookieFrom(registration, "matsi_session");
    const linkStart = await callAuth(auth, "/api/auth/steam", {
      headers: { cookie: existingCookie },
    });
    assert.equal(
      linkStart.getHeader("set-cookie"),
      undefined,
      "link flow does not create a guest login-state cookie",
    );
    const linkedResponse = await completeSteamOpenId(
      auth,
      linkStart,
      "76561198000000002",
      existingCookie,
    );
    assert.match(new URL(linkedResponse.getHeader("location")).search, /steam=linked/);
    const linkedMe = await callAuth(auth, "/api/auth/me", {
      headers: { cookie: existingCookie },
    });
    const linkedUser = JSON.parse(linkedMe.body).user;
    assert.equal(linkedUser.username, "existinguser");
    assert.equal(linkedUser.steamId, "76561198000000002");
    assert.equal(linkedUser.steamPersona, "Steam Test Player");
  } finally {
    auth.close();
  }
});

test("FACEIT sync resolves nickname and SteamID profiles and limits failures safely", { timeout: 30000 }, async () => {
  const faceitPort = await getAvailablePort();
  const { server: faceitServer, requests } = await startFaceitMock(faceitPort);
  const port = await getAvailablePort();
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "matsikannu-faceit-"));
  const databasePath = path.join(dataDirectory, "accounts.sqlite");
  const apiKey = "test-faceit-api-key-must-not-leak";
  const server = startServer(port, {
    AUTH_RATE_LIMIT: "5",
    AUTH_STORE_PATH: databasePath,
    FACEIT_API_KEY: apiKey,
    FACEIT_API_BASE_URL: `http://127.0.0.1:${faceitPort}/data/v4`,
  });

  try {
    await waitForAuthApi(port, server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const registration = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "faceituser",
        password: "correct horse battery staple",
      }),
    });
    assert.equal(registration.status, 201);
    const cookie = registration.headers.get("set-cookie").split(";", 1)[0];
    const account = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: cookie },
    });
    const accountData = await account.json();
    assert.equal(accountData.faceit_sync_enabled, true);

    const wrongOrigin = await fetch(`${baseUrl}/api/profile/faceit-sync`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: "https://attacker.example",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(wrongOrigin.status, 403);
    const missingOrigin = await fetch(`${baseUrl}/api/profile/faceit-sync`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(missingOrigin.status, 403);

    const sync = (body) =>
      fetch(`${baseUrl}/api/profile/faceit-sync`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: "http://localhost:5173",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    const nicknameSync = await sync({ nickname: "faceit-name" });
    assert.equal(nicknameSync.status, 200);
    const nicknameProfile = (await nicknameSync.json()).user;
    assert.deepEqual(
      {
        faceitLevel: nicknameProfile.faceitLevel,
        faceitElo: nicknameProfile.faceitElo,
        faceit_nickname: nicknameProfile.faceit_nickname,
        faceit_player_id: nicknameProfile.faceit_player_id,
        rank_source: nicknameProfile.rank_source,
      },
      {
        faceitLevel: 8,
        faceitElo: 2400,
        faceit_nickname: "VerifiedPlayer",
        faceit_player_id: "nickname-faceit-player",
        rank_source: "faceit_api",
      },
    );
    assert.equal(Number.isInteger(nicknameProfile.faceit_synced_at), true);
    const syncedAccount = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: cookie },
    });
    const syncedAccountData = await syncedAccount.json();
    assert.equal(syncedAccountData.faceit_sync_enabled, true);
    assert.equal(syncedAccountData.user.faceit_nickname, "VerifiedPlayer");
    assert.equal(syncedAccountData.user.rank_source, "faceit_api");
    assert.equal(
      syncedAccountData.user.faceit_synced_at,
      nicknameProfile.faceit_synced_at,
    );

    const database = new Database(databasePath);
    database
      .prepare("UPDATE users SET steam_id = ? WHERE username = ?")
      .run("76561198000000000", "faceituser");
    database.close();
    const steamSync = await sync({});
    assert.equal(steamSync.status, 200);
    const steamProfile = (await steamSync.json()).user;
    assert.equal(steamProfile.faceit_nickname, "SteamLinkedPlayer");
    assert.equal(steamProfile.faceit_player_id, "steam-faceit-player");
    assert.equal(steamProfile.faceitLevel, 10);
    assert.equal(steamProfile.faceitElo, 3000);

    assert.equal((await sync({ nickname: "missing" })).status, 404);
    const upstreamFailure = await sync({ nickname: "upstream-error" });
    assert.equal(upstreamFailure.status, 502);
    const upstreamError = await upstreamFailure.json();
    assert.equal(JSON.stringify(upstreamError).includes(apiKey), false);
    const upstreamRateLimit = await sync({ nickname: "upstream-rate" });
    assert.equal(upstreamRateLimit.status, 429);
    assert.match((await upstreamRateLimit.json()).error, /FACEIT API rajoitti/i);
    const rateLimited = await sync({ nickname: "faceit-name" });
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.headers.has("retry-after"), true);

    assert.equal(requests.length, 5);
    assert.equal(requests[0].pathname, "/data/v4/players");
    assert.equal(requests[0].searchParams.get("nickname"), "faceit-name");
    assert.equal(requests[1].searchParams.get("game"), "cs2");
    assert.equal(requests[1].searchParams.get("game_player_id"), "76561198000000000");
    assert.equal(requests.every((request) => request.authorization === `Bearer ${apiKey}`), true);
  } finally {
    await stopServer(server);
    await stopHttpServer(faceitServer);
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("authentication endpoints rate-limit repeated attempts", { timeout: 15000 }, async () => {
  const port = await getAvailablePort();
  const server = startServer(port, { AUTH_RATE_LIMIT: "2" });
  try {
    await waitForAuthApi(port, server);
    const url = `http://127.0.0.1:${port}/api/auth/login`;
    const attempts = await Promise.all(
      Array.from({ length: 3 }, () =>
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
      ),
    );
    assert.deepEqual(
      attempts.map((response) => response.status),
      [400, 400, 429],
    );
    assert.ok(Number(attempts[2].headers.get("retry-after")) > 0);
  } finally {
    await stopServer(server);
  }
});
