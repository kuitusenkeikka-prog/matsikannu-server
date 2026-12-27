import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { WebSocket } from "ws";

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

function createClient(port) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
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

async function connectWithRetry(port) {
  let lastError;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const client = createClient(port);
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

test("pool creation and membership broadcasts preserve normalized match details", { timeout: 15000 }, async () => {
  const port = await getAvailablePort();
  const server = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(port) },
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
    if (server.exitCode === null && server.signalCode === null) {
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
  }
});
