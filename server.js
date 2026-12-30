import crypto from "node:crypto";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { createAuthService } from "./auth.js";

const PORT = Number(process.env.PORT || 8080);
const DEFAULT_ROOM = "#matsi";

const DEFAULT_TOPICS = new Map([
  ["#matsi", "Yleinen peliseura"],
  ["#cs2", "Counter-Strike 2 – ranked, scrimit ja 5-stack"],
  ["#lol", "League of Legends – ARAM & ranked"],
  ["#retro", "Retro & co-op – LAN-fiilis ja klassikot"],
]);

const wss = new WebSocketServer({ noServer: true });
const auth = createAuthService({
  onSessionRevoked(session) {
    for (const client of wss.clients) {
      if (client.authSessionHash === session.tokenHash) {
        client.close(4001, "Session ended");
      }
    }
  },
});
const httpServer = createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://localhost");
  const origin = request.headers.origin;
  const isSteamCallback =
    url.pathname === "/api/auth/steam/callback" && request.method === "GET";
  response.setHeader("Vary", "Origin");
  if (
    origin &&
    origin !== auth.webOrigin &&
    !(isSteamCallback && origin === "https://steamcommunity.com")
  ) {
    response.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "Origin is not allowed." }));
    return;
  }
  if (origin === auth.webOrigin) {
    response.setHeader("Access-Control-Allow-Origin", auth.webOrigin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
  }
  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Max-Age": "600",
    });
    response.end();
    return;
  }

  try {
    if (await auth.handleRequest(request, response, url)) return;
    if (url.pathname === "/health" && request.method === "GET") {
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
      });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    response.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "Not found." }));
  } catch (error) {
    console.error("HTTP request failed:", error);
    if (!response.headersSent) {
      response.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    }
    response.end(JSON.stringify({ error: "Internal server error." }));
  }
});

httpServer.on("upgrade", (request, socket, head) => {
  const origin = request.headers.origin;
  if (origin && origin !== auth.webOrigin) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    const session = auth.getWebSocketSession(request);
    ws.authSessionHash = session?.tokenHash || null;
    ws.authUser = session?.user || null;
    wss.emit("connection", ws, request);
  });
});
const clients = new Map(); // ws -> { id, nick, room }
const roomTopics = new Map(DEFAULT_TOPICS);
const roomHistory = new Map([[DEFAULT_ROOM, []]]);

const matches = [
  {
    id: "1",
    game: "CS2",
    title: "Premier, rentoa peliä",
    note: "~10–15k rating · mikki plussaa",
    players: 3,
    maxPlayers: 5,
    owner: "jere",
    members: ["jere", "mika", "teemu"],
  },
  {
    id: "2",
    game: "LoL",
    title: "ARAM & chill",
    note: "Ei tryhardia, kaikki tervetulleita",
    players: 2,
    maxPlayers: 5,
    owner: "vilma",
    members: ["vilma", "sneaky"],
  },
  {
    id: "3",
    game: "Retro",
    title: "Age of Empires II",
    note: "2v2 · nostalgiaa ja hyvää seuraa",
    players: 1,
    maxPlayers: 4,
    owner: "samu",
    members: ["samu"],
  },
];

let nextMatchId = 4;

function normalizeGame(value) {
  if (typeof value !== "string") return "CS2";
  const game = value.trim().slice(0, 16);
  if (!game) return "CS2";
  if (game.toLowerCase() === "cs2") return "CS2";
  if (game.toLowerCase() === "lol") return "LoL";
  if (game.toLowerCase() === "retro") return "Retro";
  return game;
}

function normalizeDiscordUrl(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";

  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url;
  try {
    url = new URL(withProtocol);
  } catch {
    return "";
  }

  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    return "";
  }

  const host = url.hostname.toLowerCase();
  const isShortInvite =
    host === "discord.gg" && /^\/[A-Za-z0-9_-]+\/?$/.test(url.pathname);
  const isDiscordInvite =
    host === "discord.com" && /^\/invite\/[A-Za-z0-9_-]+\/?$/i.test(url.pathname);
  return isShortInvite || isDiscordInvite
    ? url.toString()
    : "";
}

function normalizeVoiceLabel(value) {
  if (typeof value !== "string") return "";
  let length = 0;
  const label = [];
  for (const character of value.trim()) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) continue;
    if (length + character.length > 40) break;
    label.push(character);
    length += character.length;
  }
  return label.join("");
}

function sendJson(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room, payload) {
  for (const [ws, meta] of clients.entries()) {
    if (meta.room === room) {
      sendJson(ws, payload);
    }
  }
}

function serializePool() {
  return matches.map(({ members, ...rest }) => ({
    ...rest,
    members: Array.isArray(members) ? [...members] : [],
    discordUrl: typeof rest.discordUrl === "string" ? rest.discordUrl : "",
    voiceLabel: typeof rest.voiceLabel === "string" ? rest.voiceLabel : "",
  }));
}

function broadcastPool() {
  const payload = { type: "pool", matches: serializePool() };
  for (const [clientWs] of clients.entries()) {
    sendJson(clientWs, payload);
  }
}

function pushHistory(room, entry) {
  const list = roomHistory.get(room) ?? [];
  list.push(entry);
  if (list.length > 100) list.shift();
  roomHistory.set(room, list);
}

function getRoomTopic(room) {
  if (!roomTopics.has(room)) {
    roomTopics.set(room, DEFAULT_TOPICS.get(room) ?? "");
  }
  return roomTopics.get(room) ?? "";
}

function broadcastUserLists() {
  const rooms = new Set([DEFAULT_ROOM, ...[...clients.values()].map((c) => c.room)]);
  for (const room of rooms) {
    const users = [
      { nick: "MatsiBot", role: "op" },
      ...[...clients.values()]
        .filter((c) => c.room === room)
        .map((c) => ({ nick: c.nick, role: "normal" })),
    ];
    broadcastRoom(room, { type: "users", room, users });
  }
}

function isNickTaken(candidate, excludeWs) {
  const target = candidate.toLowerCase();
  if (target === "matsibot") return true;
  for (const [ws, meta] of clients.entries()) {
    if (ws !== excludeWs && meta.nick.toLowerCase() === target) {
      return true;
    }
  }
  return false;
}

function postSystemMessage(room, text) {
  const sysMsg = {
    id: crypto.randomUUID(),
    type: "system",
    room,
    nick: "MatsiBot",
    text,
    ts: Date.now(),
  };
  pushHistory(room, sysMsg);
  broadcastRoom(room, sysMsg);
}

function handlePoolCommand(ws, current, rawText) {
  const text = rawText.trim();
  const lower = text.toLowerCase();

  if (lower === "!list") {
    const summary =
      matches.length === 0
        ? "Matsipooli on tyhjä. Lisää matsi: !add <peli> <otsikko>"
        : matches
            .map((m) => `#${m.id} [${m.game}] ${m.title} (${m.players}/${m.maxPlayers}, ${m.owner})`)
            .join(" · ");
    sendJson(ws, {
      type: "system",
      room: current.room,
      nick: "MatsiBot",
      text: `Avoimet matsit: ${summary}`,
      ts: Date.now(),
    });
    return true;
  }

  if (lower === "!who") {
    const online = [...clients.values()].map((c) => `${c.nick} (${c.room})`).join(", ");
    sendJson(ws, {
      type: "system",
      room: current.room,
      nick: "MatsiBot",
      text: `Linjoilla: ${online || "ei muita"}`,
      ts: Date.now(),
    });
    return true;
  }

  if (lower.startsWith("!add ")) {
    const parts = text.slice(5).trim().split(/\s+/);
    const game = normalizeGame(parts[0] || "CS2");
    const rest = parts.slice(1).join(" ").trim() || "Avoin matsi";
    const [titlePart, notePart] = rest.split("|").map((s) => s?.trim());

    const match = {
      id: String(nextMatchId++),
      game,
      title: (titlePart || rest).slice(0, 60),
      note: (notePart || "").slice(0, 100),
      players: 1,
      maxPlayers: game === "Retro" ? 4 : 5,
      owner: current.nick,
      members: [current.nick],
    };
    matches.unshift(match);
    broadcastPool();
    postSystemMessage(
      current.room,
      `Uusi matsi lisätty pooliin (#${match.id}): ${match.game} · ${match.title} · 1/${match.maxPlayers}`
    );
    return true;
  }

  if (lower.startsWith("!join ")) {
    const id = text.slice(6).trim().replace(/^#/, "");
    const match = matches.find((m) => m.id === id);
    if (!match) {
      sendJson(ws, {
        type: "system",
        room: current.room,
        nick: "MatsiBot",
        text: `Matsia #${id} ei löytynyt. Katso lista: !list`,
        ts: Date.now(),
      });
      return true;
    }

    const alreadyIn = match.members.some(
      (n) => n.toLowerCase() === current.nick.toLowerCase()
    );
    if (alreadyIn) {
      sendJson(ws, {
        type: "system",
        room: current.room,
        nick: "MatsiBot",
        text: `Olet jo mukana matsissa #${match.id}.`,
        ts: Date.now(),
      });
      return true;
    }

    if (match.players >= match.maxPlayers) {
      sendJson(ws, {
        type: "system",
        room: current.room,
        nick: "MatsiBot",
        text: `Matsi #${match.id} on jo täynnä (${match.maxPlayers}/${match.maxPlayers}).`,
        ts: Date.now(),
      });
      return true;
    }

    match.members.push(current.nick);
    match.players = match.members.length;
    broadcastPool();
    postSystemMessage(
      current.room,
      `${current.nick} liittyi matsiin #${match.id} (${match.players}/${match.maxPlayers}).`
    );
    return true;
  }

  if (lower.startsWith("!leave ")) {
    const id = text.slice(7).trim().replace(/^#/, "");
    const match = matches.find((m) => m.id === id);
    if (!match) {
      sendJson(ws, {
        type: "system",
        room: current.room,
        nick: "MatsiBot",
        text: `Matsia #${id} ei löytynyt.`,
        ts: Date.now(),
      });
      return true;
    }

    const before = match.members.length;
    match.members = match.members.filter(
      (n) => n.toLowerCase() !== current.nick.toLowerCase()
    );
    if (match.members.length === before) {
      sendJson(ws, {
        type: "system",
        room: current.room,
        nick: "MatsiBot",
        text: `Et ole mukana matsissa #${id}.`,
        ts: Date.now(),
      });
      return true;
    }

    match.players = Math.max(match.owner ? 1 : 0, match.members.length);
    broadcastPool();
    postSystemMessage(
      current.room,
      `${current.nick} poistui matsista #${id} (${match.players}/${match.maxPlayers}).`
    );
    return true;
  }

  if (lower.startsWith("!del ")) {
    const id = text.slice(5).trim().replace(/^#/, "");
    const idx = matches.findIndex((m) => m.id === id);
    if (idx === -1) {
      sendJson(ws, {
        type: "system",
        room: current.room,
        nick: "MatsiBot",
        text: `Matsia #${id} ei löytynyt.`,
        ts: Date.now(),
      });
      return true;
    }

    const target = matches[idx];
    if (target.owner.toLowerCase() !== current.nick.toLowerCase()) {
      sendJson(ws, {
        type: "system",
        room: current.room,
        nick: "MatsiBot",
        text: `Vain matsin luoja (${target.owner}) voi poistaa matsin #${id}.`,
        ts: Date.now(),
      });
      return true;
    }

    matches.splice(idx, 1);
    broadcastPool();
    postSystemMessage(
      current.room,
      `${current.nick} poisti matsin #${id} (${target.title}).`
    );
    return true;
  }

  return false;
}

const RATE_WINDOW_MS = 5000;
const RATE_MAX_EVENTS = 8;
const clientEvents = new Map();

function isRateLimited(ws) {
  const now = Date.now();
  const timestamps = (clientEvents.get(ws) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (timestamps.length >= RATE_MAX_EVENTS) {
    clientEvents.set(ws, timestamps);
    return true;
  }
  timestamps.push(now);
  clientEvents.set(ws, timestamps);
  return false;
}

wss.on("connection", (ws) => {
  const id = crypto.randomUUID();
  const desiredNick = ws.authUser?.username || `vieras_${id.slice(0, 4)}`;
  const initialNick = isNickTaken(desiredNick)
    ? `${desiredNick.slice(0, 15)}_${id.slice(0, 4)}`
    : desiredNick;
  const meta = {
    id,
    nick: initialNick,
    room: DEFAULT_ROOM,
    userId: ws.authUser?.id || null,
  };
  clients.set(ws, meta);

  sendJson(ws, { type: "nick_assigned", nick: initialNick });

  const joinEntry = {
    id: crypto.randomUUID(),
    type: "system",
    room: DEFAULT_ROOM,
    nick: "MatsiBot",
    text: `${initialNick} liittyi kanavalle.`,
    ts: Date.now(),
  };
  pushHistory(DEFAULT_ROOM, joinEntry);

  sendJson(ws, {
    type: "room_joined",
    room: DEFAULT_ROOM,
    topic: getRoomTopic(DEFAULT_ROOM),
    history: roomHistory.get(DEFAULT_ROOM) ?? [],
  });

  sendJson(ws, {
    type: "system",
    room: DEFAULT_ROOM,
    nick: "MatsiBot",
    text: "Yhdistetty WebSocket-palvelimeen. Komennot: /nick, /join, /topic, /msg · Pooli: !add, !list, !join, !leave, !del, !who",
    ts: Date.now(),
  });

  broadcastRoom(DEFAULT_ROOM, joinEntry);
  broadcastUserLists();
  sendJson(ws, { type: "pool", matches: serializePool() });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    const current = clients.get(ws);
    if (!current) return;

    if (msg.type === "nick" && msg.nick) {
      const requested = String(msg.nick).trim().slice(0, 20);
      if (!requested) return;

      if (isNickTaken(requested, ws)) {
        sendJson(ws, {
          type: "system",
          room: current.room,
          nick: "MatsiBot",
          text: `Nimimerkki ${requested} on jo käytössä.`,
          ts: Date.now(),
        });
        sendJson(ws, { type: "nick_assigned", nick: current.nick });
        return;
      }

      const oldNick = current.nick;
      current.nick = requested;
      sendJson(ws, { type: "nick_assigned", nick: current.nick });
      postSystemMessage(
        current.room,
        `${oldNick} tunnetaan nyt nimellä ${current.nick}`
      );
      broadcastUserLists();
      return;
    }

    if (msg.type === "join" && msg.room) {
      const normalized = String(msg.room).trim().toLowerCase();
      const nextRoom = normalized.startsWith("#") ? normalized : `#${normalized}`;
      current.room = nextRoom;

      if (!roomHistory.has(nextRoom)) roomHistory.set(nextRoom, []);
      const nextTopic = getRoomTopic(nextRoom);

      sendJson(ws, {
        type: "room_joined",
        room: nextRoom,
        topic: nextTopic,
        history: roomHistory.get(nextRoom) ?? [],
      });

      postSystemMessage(nextRoom, `${current.nick} liittyi huoneeseen ${nextRoom}.`);
      broadcastUserLists();
      return;
    }

    if (msg.type === "topic" && typeof msg.topic === "string") {
      const cleanTopic = msg.topic.trim().slice(0, 140);
      roomTopics.set(current.room, cleanTopic);
      broadcastRoom(current.room, {
        type: "topic",
        room: current.room,
        topic: cleanTopic,
      });
      return;
    }

    if (msg.type === "pool_add") {
      if (typeof msg.title !== "string" || !msg.title.trim()) {
        sendJson(ws, {
          type: "system",
          room: current.room,
          nick: "MatsiBot",
          text: "Matsin otsikko puuttuu.",
          ts: Date.now(),
        });
        return;
      }

      const game = normalizeGame(msg.game);
      const discordUrl = normalizeDiscordUrl(msg.discordUrl);
      const voiceLabel = normalizeVoiceLabel(msg.voiceLabel);
      const maxPlayers = Math.max(2, Math.min(16, Number(msg.maxPlayers) || 5));
      const match = {
        id: String(nextMatchId++),
        game,
        title: String(msg.title).trim().slice(0, 60),
        note: String(msg.note || "").trim().slice(0, 100),
        players: 1,
        maxPlayers,
        owner: current.nick,
        members: [current.nick],
        discordUrl,
        voiceLabel,
      };
      matches.unshift(match);
      broadcastPool();
      postSystemMessage(
        current.room,
        `Uusi matsi lisätty pooliin (#${match.id}): ${match.game} · ${match.title} · 1/${match.maxPlayers}`
      );
      return;
    }

    if (msg.type === "pool_join" && msg.id) {
      handlePoolCommand(ws, current, `!join ${msg.id}`);
      return;
    }

    if (msg.type === "pool_leave" && msg.id) {
      handlePoolCommand(ws, current, `!leave ${msg.id}`);
      return;
    }

    if (msg.type === "pool_del" && msg.id) {
      handlePoolCommand(ws, current, `!del ${msg.id}`);
      return;
    }

    if (msg.type === "chat" && msg.text) {
      const cleanText = String(msg.text).trim();
      if (!cleanText) return;
      if (cleanText.startsWith("!") && handlePoolCommand(ws, current, cleanText)) {
        return;
      }

      const chatMsg = {
        id: crypto.randomUUID(),
        type: "chat",
        room: current.room,
        nick: current.nick,
        text: cleanText,
        ts: Date.now(),
      };
      pushHistory(current.room, chatMsg);
      broadcastRoom(current.room, chatMsg);
      return;
    }

    if (msg.type === "dm" && msg.to && msg.text) {
      const targetEntry = [...clients.entries()].find(
        ([, c]) => c.nick.toLowerCase() === String(msg.to).trim().toLowerCase()
      );

      const dmPayload = {
        type: "dm",
        id: crypto.randomUUID(),
        from: current.nick,
        to: targetEntry ? targetEntry[1].nick : String(msg.to).trim(),
        text: String(msg.text),
        ts: Date.now(),
      };

      sendJson(ws, dmPayload);
      if (targetEntry && targetEntry[0] !== ws) {
        sendJson(targetEntry[0], dmPayload);
      } else if (!targetEntry) {
        sendJson(ws, {
          type: "system",
          room: current.room,
          nick: "MatsiBot",
          text: `Käyttäjää "${msg.to}" ei löytynyt linjoilta.`,
          ts: Date.now(),
        });
      }
    }
  });

  ws.on("error", (err) => {
    console.error("WS client error:", err.message);
  });

  ws.on("close", () => {
    clientEvents.delete(ws);
    const leaving = clients.get(ws);
    clients.delete(ws);
    if (leaving) {
      let poolChanged = false;
      for (const m of matches) {
        if (m.owner.toLowerCase() === leaving.nick.toLowerCase()) continue;
        const before = m.members.length;
        m.members = m.members.filter(
          (n) => n.toLowerCase() !== leaving.nick.toLowerCase()
        );
        if (m.members.length !== before) {
          m.players = Math.max(1, m.members.length);
          poolChanged = true;
        }
      }
      if (poolChanged) broadcastPool();

      postSystemMessage(leaving.room, `${leaving.nick} poistui.`);
    }
    broadcastUserLists();
  });
});

wss.on("error", (err) => {
  console.error("WebSocketServer error:", err.message);
});

httpServer.on("error", (err) => {
  console.error("Matsikannu HTTP server error:", err.message);
});

httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`Matsikannu HTTP/WebSocket käynnissä portissa ${PORT}`);
});