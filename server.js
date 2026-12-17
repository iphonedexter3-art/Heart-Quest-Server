'use strict';

/**
 * Heart Quest Online Co-op — Authoritative Multiplayer Server (v1.0)
 *
 * Zero external runtime dependencies: uses native Node.js http, crypto, and fs
 * implementing RFC 6455 WebSockets so it runs cleanly on Node 18+ out of the box.
 *
 * Production persistence adapter mirrors server/schema.sql (PostgreSQL).
 * For local / single-node runs, worlds persist atomically under DATA_DIR as JSON.
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data', 'worlds'));
const MAX_MSG_PER_SEC = parseInt(process.env.MAX_MESSAGES_PER_SEC || '40', 10);
const MAX_SPEED_PX_PER_SEC = parseFloat(process.env.MAX_MOVE_SPEED_PX_PER_SEC || '185');
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const VALID_DIRECTIONS = new Set(['n', 's', 'e', 'w']);
const VALID_ANIMS = new Set([
  'idle', 'walk', 'run', 'sit', 'hug', 'dance', 'kiss', 'fishing', 'cooking', 'sleep', 'garden', 'interact'
]);
const VALID_EMOTES = new Set(['wave', 'heart', 'happy', 'laugh', 'surprised', 'dance']);
const VALID_COUPLE_ACTIONS = new Set(['hug', 'dance', 'kiss', 'blow_kiss', 'hold_hands', 'sit_together', 'sleep']);

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // excludes ambiguous 0/O/1/I
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Helpers: crypto, atomic persistence, validation
// ---------------------------------------------------------------------------

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function generateInviteCode() {
  const bytes = crypto.randomBytes(5);
  let code = '';
  for (let i = 0; i < 5; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `HQ-${code}`;
}

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

function safeInviteCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase();
  return /^HQ-[2-9A-HJ-NP-Z]{5}$/.test(cleaned) ? cleaned : null;
}

function worldFilePath(inviteCode) {
  return path.join(DATA_DIR, `${inviteCode}.json`);
}

function saveWorldAtomic(world) {
  world.updatedAt = Date.now();
  const target = worldFilePath(world.inviteCode);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(world, null, 2), 'utf8');
  fs.renameSync(tmp, target);
}

function loadWorldFromDisk(inviteCode) {
  const file = worldFilePath(inviteCode);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function createInitialWorld(name) {
  let inviteCode = generateInviteCode();
  while (fs.existsSync(worldFilePath(inviteCode)) || rooms.has(inviteCode)) {
    inviteCode = generateInviteCode();
  }
  const hostToken = generateToken();
  const now = Date.now();
  const world = {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    inviteCode,
    name: (typeof name === 'string' && name.trim().slice(0, 48)) || 'Our Little World',
    stateVersion: 1,
    createdAt: now,
    updatedAt: now,
    currentStage: 1,
    currentRegion: null,
    inHome: false,
    homeArea: 'cottage_interior',
    weather: 'clear',
    dayTime: 0.35,
    members: {
      soufiane: {
        role: 'soufiane',
        displayName: 'Soufiane',
        tokenHash: sha256(hostToken),
        x: 6 * 16,
        y: 13 * 16,
        dir: 's',
        animState: 'idle',
        lastSeenAt: now
      }
      // marwa slot filled on Join World
    },
    collectedItems: {},   // itemKey -> { by, kind, at }
    quests: {},           // questId -> { progress, completed }
    discoveredRegions: ['heartlight_island'],
    solvedMysteries: [],
    inventory: {
      keeper_letter: 1,
      pet_treat: 2,
      berry_ing: 2,
      flour_ing: 2,
      milk_ing: 2,
      seed_wish: 2
    },
    memories: [],
    furniture: [],
    gardenPlots: Array.from({ length: 6 }, (_, i) => ({
      slot: i, seedId: null, watered: false, stage: 0, progress: 0
    })),
    processedEventIds: [] // bounded ring buffer for idempotency
  };
  saveWorldAtomic(world);
  return { world, hostToken };
}

function sanitizeWorldSnapshot(world) {
  return {
    id: world.id,
    inviteCode: world.inviteCode,
    name: world.name,
    stateVersion: world.stateVersion,
    currentStage: world.currentStage,
    currentRegion: world.currentRegion,
    inHome: world.inHome,
    homeArea: world.homeArea,
    weather: world.weather,
    dayTime: world.dayTime,
    members: {
      soufiane: world.members.soufiane ? {
        role: 'soufiane',
        displayName: world.members.soufiane.displayName,
        x: world.members.soufiane.x,
        y: world.members.soufiane.y,
        dir: world.members.soufiane.dir,
        animState: world.members.soufiane.animState,
        online: isRoleOnline(world.inviteCode, 'soufiane')
      } : null,
      marwa: world.members.marwa ? {
        role: 'marwa',
        displayName: world.members.marwa.displayName,
        x: world.members.marwa.x,
        y: world.members.marwa.y,
        dir: world.members.marwa.dir,
        animState: world.members.marwa.animState,
        online: isRoleOnline(world.inviteCode, 'marwa')
      } : null
    },
    collectedItems: world.collectedItems,
    quests: world.quests,
    discoveredRegions: world.discoveredRegions,
    solvedMysteries: world.solvedMysteries,
    inventory: world.inventory,
    memories: world.memories,
    furniture: world.furniture,
    gardenPlots: world.gardenPlots
  };
}

// ---------------------------------------------------------------------------
// Active Room Registry
// ---------------------------------------------------------------------------

/** @type {Map<string, { world: any, clients: Map<string, any>, saveTimer: any, pendingCouple: any, pendingTravel: any, locks: Map<string, any> }>} */
const rooms = new Map();

function getOrLoadRoom(inviteCode) {
  if (rooms.has(inviteCode)) return rooms.get(inviteCode);
  const world = loadWorldFromDisk(inviteCode);
  if (!world) return null;
  const room = {
    world,
    clients: new Map(), // role -> wsClient
    saveTimer: null,
    pendingCouple: null,
    pendingTravel: null,
    locks: new Map()    // resourceId -> { role, expiresAt }
  };
  rooms.set(inviteCode, room);
  return room;
}

function isRoleOnline(inviteCode, role) {
  const room = rooms.get(inviteCode);
  if (!room) return false;
  const client = room.clients.get(role);
  return Boolean(client && !client.closed);
}

function scheduleSave(room, immediate = false) {
  if (immediate) {
    if (room.saveTimer) {
      clearTimeout(room.saveTimer);
      room.saveTimer = null;
    }
    saveWorldAtomic(room.world);
    return;
  }
  if (room.saveTimer) return;
  room.saveTimer = setTimeout(() => {
    room.saveTimer = null;
    saveWorldAtomic(room.world);
  }, 250);
}

function recordEventId(world, eventId) {
  if (!eventId || typeof eventId !== 'string') return true;
  if (world.processedEventIds.includes(eventId)) return false;
  world.processedEventIds.push(eventId);
  if (world.processedEventIds.length > 300) {
    world.processedEventIds.splice(0, world.processedEventIds.length - 300);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Minimal RFC 6455 WebSocket Framing
// ---------------------------------------------------------------------------

function encodeWsFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function sendJson(client, obj) {
  if (!client || client.closed || client.socket.destroyed) return;
  try {
    client.socket.write(encodeWsFrame(JSON.stringify(obj), 0x1));
  } catch {
    client.closed = true;
  }
}

function broadcast(room, obj, excludeRole = null) {
  for (const [role, client] of room.clients.entries()) {
    if (excludeRole && role === excludeRole) continue;
    sendJson(client, obj);
  }
}

function closeClient(client, code = 1000, reason = '') {
  if (!client || client.closed) return;
  client.closed = true;
  try {
    const rBuf = Buffer.from(reason.slice(0, 120), 'utf8');
    const body = Buffer.alloc(2 + rBuf.length);
    body.writeUInt16BE(code, 0);
    rBuf.copy(body, 2);
    client.socket.write(encodeWsFrame(body, 0x8));
    client.socket.end();
  } catch {
    client.socket.destroy();
  }
}

function parseWsFrames(client, chunk, onMessage) {
  client.buffer = Buffer.concat([client.buffer, chunk]);
  while (client.buffer.length >= 2) {
    const b0 = client.buffer[0];
    const b1 = client.buffer[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (client.buffer.length < 4) return;
      payloadLen = client.buffer.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (client.buffer.length < 10) return;
      const big = client.buffer.readBigUInt64BE(2);
      if (big > 65536n) { closeClient(client, 1009, 'Message too large'); return; }
      payloadLen = Number(big);
      offset = 10;
    }

    if (payloadLen > 65536) { closeClient(client, 1009, 'Message too large'); return; }
    const maskLen = masked ? 4 : 0;
    if (client.buffer.length < offset + maskLen + payloadLen) return;

    const maskKey = masked ? client.buffer.subarray(offset, offset + 4) : null;
    offset += maskLen;
    const payload = Buffer.from(client.buffer.subarray(offset, offset + payloadLen));
    client.buffer = client.buffer.subarray(offset + payloadLen);

    if (masked && maskKey) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
    }

    if (opcode === 0x8) {
      closeClient(client, 1000, 'bye');
      return;
    }
    if (opcode === 0x9) {
      // ping -> pong
      if (!client.socket.destroyed) client.socket.write(encodeWsFrame(payload, 0xa));
      continue;
    }
    if (opcode === 0x1) {
      onMessage(payload.toString('utf8'));
    }
  }
}

// ---------------------------------------------------------------------------
// Authoritative Message Handler
// ---------------------------------------------------------------------------

function handleRoomMessage(room, client, rawText) {
  const now = Date.now();
  // Per-second rate limit
  if (now - client.rateWindowStart > 1000) {
    client.rateWindowStart = now;
    client.rateCount = 0;
  }
  client.rateCount += 1;
  if (client.rateCount > MAX_MSG_PER_SEC) {
    sendJson(client, { type: 'error', code: 'RATE_LIMIT', message: 'Too many messages.' });
    return;
  }

  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    sendJson(client, { type: 'error', code: 'BAD_JSON', message: 'Malformed message.' });
    return;
  }
  if (!msg || typeof msg.type !== 'string') return;

  const world = room.world;
  const role = client.role;
  const member = world.members[role];
  if (!member) return;

  switch (msg.type) {
    case 'ping': {
      sendJson(client, { type: 'pong', t: msg.t || now, serverTime: now });
      return;
    }

    case 'move': {
      // Server validates character ownership (client can ONLY move its own role!)
      if (msg.role && msg.role !== role) {
        sendJson(client, { type: 'error', code: 'FORBIDDEN_ROLE', message: 'Cannot move partner character.' });
        return;
      }
      const nx = Number(msg.x);
      const ny = Number(msg.y);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;

      // Clamp to reasonable world bounds
      const clampedX = Math.max(0, Math.min(2048, nx));
      const clampedY = Math.max(0, Math.min(2048, ny));

      const dtSec = Math.max(0.05, Math.min(1.5, (now - (client.lastMoveAt || now - 100)) / 1000));
      const maxDist = MAX_SPEED_PX_PER_SEC * dtSec + 42; // small network jitter tolerance
      const dist = Math.hypot(clampedX - member.x, clampedY - member.y);

      if (dist > maxDist && !msg.snap) {
        // Reconcile client back toward last authoritative position
        sendJson(client, {
          type: 'reconcile',
          role,
          x: member.x,
          y: member.y,
          dir: member.dir,
          animState: member.animState
        });
        return;
      }

      member.x = Math.round(clampedX * 100) / 100;
      member.y = Math.round(clampedY * 100) / 100;
      if (VALID_DIRECTIONS.has(msg.dir)) member.dir = msg.dir;
      if (VALID_ANIMS.has(msg.animState)) member.animState = msg.animState;
      member.lastSeenAt = now;
      client.lastMoveAt = now;

      broadcast(room, {
        type: 'player_state',
        role,
        x: member.x,
        y: member.y,
        dir: member.dir,
        animState: member.animState,
        serverTime: now
      }, role);
      scheduleSave(room, false);
      return;
    }

    case 'emote': {
      const emote = String(msg.emote || '');
      if (!VALID_EMOTES.has(emote)) return;
      broadcast(room, { type: 'emote', role, emote, serverTime: now });
      return;
    }

    case 'couple_request': {
      const action = String(msg.action || '');
      if (!VALID_COUPLE_ACTIONS.has(action)) return;
      const partnerRole = role === 'soufiane' ? 'marwa' : 'soufiane';
      if (!isRoleOnline(world.inviteCode, partnerRole)) {
        sendJson(client, { type: 'error', code: 'PARTNER_OFFLINE', message: 'Your partner is not online right now.' });
        return;
      }
      room.pendingCouple = { from: role, to: partnerRole, action, at: now };
      sendJson(room.clients.get(partnerRole), {
        type: 'couple_invite',
        from: role,
        action,
        at: now
      });
      sendJson(client, { type: 'couple_pending', action, to: partnerRole });
      return;
    }

    case 'couple_respond': {
      const p = room.pendingCouple;
      if (!p || p.to !== role) return;
      room.pendingCouple = null;
      if (msg.accept) {
        broadcast(room, {
          type: 'couple_start',
          action: p.action,
          from: p.from,
          to: p.to,
          startAt: now + 120
        });
      } else {
        broadcast(room, { type: 'couple_declined', action: p.action, by: role });
      }
      return;
    }

    case 'collect_item': {
      const itemKey = typeof msg.itemKey === 'string' ? msg.itemKey.slice(0, 80) : '';
      if (!itemKey) return;
      if (world.collectedItems[itemKey]) {
        // Already collected — prevent duplicate reward!
        sendJson(client, { type: 'collect_ack', itemKey, duplicate: true, by: world.collectedItems[itemKey].by });
        return;
      }
      if (!recordEventId(world, msg.eventId)) return;
      world.collectedItems[itemKey] = {
        by: role,
        kind: typeof msg.kind === 'string' ? msg.kind.slice(0, 32) : 'heart',
        at: now
      };
      if (msg.inventoryItemId && typeof msg.inventoryItemId === 'string') {
        const iid = msg.inventoryItemId.slice(0, 48);
        world.inventory[iid] = (world.inventory[iid] || 0) + 1;
      }
      world.stateVersion += 1;
      scheduleSave(room, true);
      broadcast(room, {
        type: 'item_collected',
        itemKey,
        kind: world.collectedItems[itemKey].kind,
        inventoryItemId: msg.inventoryItemId || null,
        by: role,
        stateVersion: world.stateVersion
      });
      return;
    }

    case 'quest_progress': {
      const questId = typeof msg.questId === 'string' ? msg.questId.slice(0, 64) : '';
      if (!questId) return;
      const cur = world.quests[questId] || { progress: 0, completed: false };
      const nextProg = Math.max(cur.progress, Math.floor(Number(msg.progress) || 0));
      const nextDone = cur.completed || Boolean(msg.completed);
      world.quests[questId] = { progress: nextProg, completed: nextDone };
      world.stateVersion += 1;
      scheduleSave(room, true);
      broadcast(room, {
        type: 'quest_updated',
        questId,
        progress: nextProg,
        completed: nextDone,
        by: role,
        stateVersion: world.stateVersion
      });
      return;
    }

    case 'travel_propose': {
      const dest = {
        stage: Number.isInteger(msg.stage) ? msg.stage : world.currentStage,
        region: typeof msg.region === 'string' ? msg.region.slice(0, 48) : null,
        inHome: Boolean(msg.inHome),
        homeArea: typeof msg.homeArea === 'string' ? msg.homeArea.slice(0, 48) : 'cottage_interior'
      };
      const partnerRole = role === 'soufiane' ? 'marwa' : 'soufiane';
      if (!isRoleOnline(world.inviteCode, partnerRole) || msg.solo) {
        // Immediate solo update when partner offline
        world.currentStage = dest.stage;
        world.currentRegion = dest.region;
        world.inHome = dest.inHome;
        world.homeArea = dest.homeArea;
        if (dest.region && !world.discoveredRegions.includes(dest.region)) {
          world.discoveredRegions.push(dest.region);
        }
        world.stateVersion += 1;
        scheduleSave(room, true);
        broadcast(room, { type: 'travel_execute', ...dest, stateVersion: world.stateVersion });
        return;
      }
      room.pendingTravel = { from: role, to: partnerRole, dest, at: now };
      sendJson(room.clients.get(partnerRole), { type: 'travel_invite', from: role, dest });
      sendJson(client, { type: 'travel_pending', dest });
      return;
    }

    case 'travel_respond': {
      const p = room.pendingTravel;
      if (!p || p.to !== role) return;
      room.pendingTravel = null;
      if (msg.accept) {
        world.currentStage = p.dest.stage;
        world.currentRegion = p.dest.region;
        world.inHome = p.dest.inHome;
        world.homeArea = p.dest.homeArea;
        if (p.dest.region && !world.discoveredRegions.includes(p.dest.region)) {
          world.discoveredRegions.push(p.dest.region);
        }
        world.stateVersion += 1;
        scheduleSave(room, true);
        broadcast(room, { type: 'travel_execute', ...p.dest, stateVersion: world.stateVersion });
      } else {
        broadcast(room, { type: 'travel_declined', by: role });
      }
      return;
    }

    case 'furniture_update': {
      const fid = typeof msg.id === 'string' ? msg.id.slice(0, 64) : '';
      if (!fid) return;
      const lock = room.locks.get(fid);
      if (lock && lock.role !== role && lock.expiresAt > now) {
        sendJson(client, { type: 'error', code: 'OBJECT_LOCKED', message: 'Your partner is moving that right now.' });
        return;
      }
      room.locks.set(fid, { role, expiresAt: now + 1500 });
      const fx = Number(msg.x);
      const fy = Number(msg.y);
      if (!Number.isFinite(fx) || !Number.isFinite(fy)) return;
      const entry = { id: fid, x: Math.round(fx), y: Math.round(fy), rot: Number(msg.rot) || 0, by: role };
      const idx = world.furniture.findIndex((f) => f.id === fid);
      if (idx >= 0) world.furniture[idx] = entry;
      else world.furniture.push(entry);
      world.stateVersion += 1;
      scheduleSave(room, true);
      broadcast(room, { type: 'furniture_updated', entry, stateVersion: world.stateVersion });
      return;
    }

    case 'garden_action': {
      const slot = Number(msg.slot);
      if (!Number.isInteger(slot) || slot < 0 || slot >= world.gardenPlots.length) return;
      const plot = world.gardenPlots[slot];
      if (msg.action === 'plant' && typeof msg.seedId === 'string') {
        plot.seedId = msg.seedId.slice(0, 48);
        plot.stage = 0;
        plot.watered = false;
        plot.progress = 0;
      } else if (msg.action === 'water' && plot.seedId) {
        plot.watered = true;
      } else if (msg.action === 'harvest' && plot.seedId) {
        plot.seedId = null;
        plot.stage = 0;
        plot.watered = false;
        plot.progress = 0;
      }
      world.stateVersion += 1;
      scheduleSave(room, true);
      broadcast(room, { type: 'garden_updated', plot, by: role, stateVersion: world.stateVersion });
      return;
    }

    default:
      sendJson(client, { type: 'error', code: 'UNKNOWN_TYPE', message: `Unknown event: ${msg.type}` });
  }
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

function setCors(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  } else if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 32768) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function jsonReply(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  setCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    jsonReply(res, 200, {
      ok: true,
      service: 'heart-quest-multiplayer',
      version: '1.0.0',
      uptimeSec: Math.round(process.uptime()),
      activeRooms: rooms.size,
      storageMode: 'json'
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/worlds') {
    try {
      const body = await readJsonBody(req);
      const { world, hostToken } = createInitialWorld(body.name);
      const room = { world, clients: new Map(), saveTimer: null, pendingCouple: null, pendingTravel: null, locks: new Map() };
      rooms.set(world.inviteCode, room);
      jsonReply(res, 201, {
        inviteCode: world.inviteCode,
        role: 'soufiane',
        sessionToken: hostToken,
        snapshot: sanitizeWorldSnapshot(world)
      });
    } catch (e) {
      jsonReply(res, 400, { error: e.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/worlds/join') {
    try {
      const body = await readJsonBody(req);
      const code = safeInviteCode(body.inviteCode);
      if (!code) {
        jsonReply(res, 400, { error: 'Invalid invitation code format (expected HQ-XXXXX).' });
        return;
      }
      const room = getOrLoadRoom(code);
      if (!room) {
        jsonReply(res, 404, { error: 'World not found. Check your invitation code.' });
        return;
      }
      if (room.world.members.marwa) {
        // Already has 2 registered members — reject unauthorized 3rd player
        jsonReply(res, 409, { error: 'This little world already has two players (Soufiane & Marwa).' });
        return;
      }
      const guestToken = generateToken();
      room.world.members.marwa = {
        role: 'marwa',
        displayName: 'Marwa',
        tokenHash: sha256(guestToken),
        x: 4 * 16,
        y: 13 * 16,
        dir: 's',
        animState: 'idle',
        lastSeenAt: Date.now()
      };
      room.world.stateVersion += 1;
      saveWorldAtomic(room.world);
      jsonReply(res, 200, {
        inviteCode: code,
        role: 'marwa',
        sessionToken: guestToken,
        snapshot: sanitizeWorldSnapshot(room.world)
      });
    } catch (e) {
      jsonReply(res, 400, { error: e.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/worlds/reconnect') {
    try {
      const body = await readJsonBody(req);
      const code = safeInviteCode(body.inviteCode);
      const token = typeof body.sessionToken === 'string' ? body.sessionToken : '';
      if (!code || !token) {
        jsonReply(res, 400, { error: 'Missing invitation code or session token.' });
        return;
      }
      const room = getOrLoadRoom(code);
      if (!room) {
        jsonReply(res, 404, { error: 'World not found.' });
        return;
      }
      const hash = sha256(token);
      const matchedRole = Object.keys(room.world.members).find(
        (r) => room.world.members[r] && room.world.members[r].tokenHash === hash
      );
      if (!matchedRole) {
        jsonReply(res, 401, { error: 'Invalid or expired session token.' });
        return;
      }
      jsonReply(res, 200, {
        inviteCode: code,
        role: matchedRole,
        snapshot: sanitizeWorldSnapshot(room.world)
      });
    } catch (e) {
      jsonReply(res, 400, { error: e.message });
    }
    return;
  }

  jsonReply(res, 404, { error: 'Not found' });
});

// ---------------------------------------------------------------------------
// WebSocket Upgrade Handler
// ---------------------------------------------------------------------------

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }

  const key = req.headers['sec-websocket-key'];
  const code = safeInviteCode(url.searchParams.get('code') || '');
  const token = url.searchParams.get('token') || '';
  if (!key || !code || !token) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const room = getOrLoadRoom(code);
  if (!room) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const hash = sha256(token);
  const role = Object.keys(room.world.members).find(
    (r) => room.world.members[r] && room.world.members[r].tokenHash === hash
  );
  if (!role) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  // Replace stale socket if same player reconnects
  const prev = room.clients.get(role);
  if (prev && !prev.closed) closeClient(prev, 1000, 'Reconnected from another tab');

  const client = {
    role,
    socket,
    closed: false,
    buffer: Buffer.alloc(0),
    rateWindowStart: Date.now(),
    rateCount: 0,
    lastMoveAt: Date.now()
  };
  room.clients.set(role, client);
  room.world.members[role].lastSeenAt = Date.now();

  sendJson(client, {
    type: 'welcome',
    role,
    snapshot: sanitizeWorldSnapshot(room.world),
    serverTime: Date.now()
  });

  broadcast(room, {
    type: 'partner_status',
    role,
    online: true,
    serverTime: Date.now()
  }, role);

  socket.on('data', (chunk) => {
    parseWsFrames(client, chunk, (text) => handleRoomMessage(room, client, text));
  });

  const cleanup = () => {
    if (client.closed) return;
    client.closed = true;
    if (room.clients.get(role) === client) {
      room.clients.delete(role);
      scheduleSave(room, true);
      broadcast(room, { type: 'partner_status', role, online: false, serverTime: Date.now() });
    }
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
});

server.listen(PORT, HOST, () => {
  console.log(`[Heart Quest MP] Server listening on http://${HOST}:${PORT} (WS: /ws, data: ${DATA_DIR})`);
});
