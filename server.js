const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');

const app = express();
app.use(cors());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  perMessageDeflate: false, // Zero compression delay -> ultra-low latency
  pingInterval: 10000,
  pingTimeout: 15000
});

// Har room code ka alag private world (players + vehicles) yahan store hoga
const rooms = new Map();
const EMPTY_ROOM_GRACE_MS = 90000;

function generateRoomCode() {
  let code;
  do {
    code = String(Math.floor(10000 + Math.random() * 90000));
  } while (rooms.has(code));
  return code;
}

function normalizeCode(raw) {
  const cleaned = String(raw || '').trim().toUpperCase();
  const fiveDigits = cleaned.match(/\d{5}/);
  return fiveDigits ? fiveDigits[0] : cleaned.replace(/[^A-Z0-9]/g, '');
}

function getPlayersObject(room) {
  const obj = {};
  for (const [id, player] of room.players.entries()) {
    obj[id] = player;
  }
  return obj;
}

function getVehiclesObject(room) {
  const obj = {};
  for (const [vehId, v] of room.vehicles.entries()) {
    obj[vehId] = v;
  }
  return obj;
}

function releaseVehiclesOwnedBy(room, code, socketId, fallbackPlayer) {
  for (const [vehId, v] of room.vehicles.entries()) {
    if (v.claimedBy === socketId) {
      v.claimedBy = null;
      if (fallbackPlayer) {
        v.x = fallbackPlayer.x != null ? fallbackPlayer.x : v.x;
        v.y = 0;
        v.z = fallbackPlayer.z != null ? fallbackPlayer.z : v.z;
        v.heading = fallbackPlayer.yaw != null ? fallbackPlayer.yaw : (v.heading || 0);
      }
      io.to(code).emit('vehicleReleased', {
        vehId,
        x: v.x,
        y: v.y || 0,
        z: v.z,
        heading: v.heading || 0
      });
    }
  }
}

function scheduleRoomCleanup(code, room, immediate = false) {
  if (room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
  }
  if (room.players.size > 0) return;

  if (immediate) {
    rooms.delete(code);
    return;
  }

  room.cleanupTimer = setTimeout(() => {
    const current = rooms.get(code);
    if (current && current.players.size === 0) {
      rooms.delete(code);
    }
  }, EMPTY_ROOM_GRACE_MS);
}

function leaveCurrentRoom(socket, immediate = false) {
  const code = socket.roomCode;
  if (!code) return;

  const room = rooms.get(code);
  socket.leave(code);
  socket.roomCode = null;

  if (!room) return;
  const leavingPlayer = room.players.get(socket.id);
  releaseVehiclesOwnedBy(room, code, socket.id, leavingPlayer);
  room.players.delete(socket.id);

  if (room.players.size === 0) {
    scheduleRoomCleanup(code, room, immediate);
  } else {
    io.to(code).emit('playerLeft', {
      id: socket.id,
      count: room.players.size
    });
  }
}

app.get('/', (req, res) => {
  res.send(`Dwivedi World Server LIVE v3 | Active Rooms: ${rooms.size}`);
});

app.get('/health', (req, res) => {
  res.json({ ok: true, version: 3, rooms: rooms.size });
});

io.on('connection', (socket) => {
  // 1. Naya Room Code create karna
  socket.on('createRoom', (payload, cb) => {
    leaveCurrentRoom(socket, false);

    const code = generateRoomCode();
    const name = String(payload?.name || 'Player').trim().slice(0, 18) || 'Player';
    const playerData = {
      id: socket.id,
      name,
      x: -281,
      y: 0,
      z: 246,
      vx: 0,
      vy: 0,
      vz: 0,
      rotY: 0,
      yaw: 0,
      mode: 'onfoot',
      vType: 'none',
      vName: '',
      vehId: '',
      weapon: 'fist',
      hp: 200,
      dead: false
    };

    const room = {
      code,
      hostId: socket.id,
      cleanupTimer: null,
      players: new Map([[socket.id, playerData]]),
      vehicles: new Map()
    };

    rooms.set(code, room);
    socket.join(code);
    socket.roomCode = code;

    if (typeof cb === 'function') {
      cb({ ok: true, code, id: socket.id, count: room.players.size, vehicles: {} });
    }
  });

  // 2. Code daal kar kisi ke world me join karna
  socket.on('joinRoom', (payload, cb) => {
    const code = normalizeCode(payload?.code);
    const room = rooms.get(code);

    if (!room) {
      if (typeof cb === 'function') {
        cb({ ok: false, error: 'Galat Code! Aisa koi active room nahi mila.' });
      }
      return;
    }

    if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;
    }

    const alreadyInThisRoom = socket.roomCode === code;
    if (socket.roomCode && !alreadyInThisRoom) {
      leaveCurrentRoom(socket, false);
    }

    const name = String(payload?.name || 'Player').trim().slice(0, 18) || 'Player';
    const existing = room.players.get(socket.id);
    const playerData = existing
      ? Object.assign(existing, { name })
      : {
          id: socket.id,
          name,
          x: -281,
          y: 0,
          z: 246,
          vx: 0,
          vy: 0,
          vz: 0,
          rotY: 0,
          yaw: 0,
          mode: 'onfoot',
          vType: 'none',
          vName: '',
          vehId: '',
          weapon: 'fist',
          hp: 200,
          dead: false
        };

    rooms.set(code, room);
    room.players.set(socket.id, playerData);
    socket.join(code);
    socket.roomCode = code;

    if (!alreadyInThisRoom) {
      socket.to(code).emit('playerJoined', {
        player: playerData,
        count: room.players.size
      });
    }

    if (typeof cb === 'function') {
      cb({
        ok: true,
        code,
        id: socket.id,
        players: getPlayersObject(room),
        vehicles: getVehiclesObject(room),
        count: room.players.size
      });
    }
  });

  // 3. Synchronized Vehicle Claim (1 player gaadi le -> sabke world/map se gayab!)
  socket.on('vehicleClaim', (payload, cb) => {
    const code = socket.roomCode;
    const vehId = String(payload?.vehId || '').trim();
    if (!code || !vehId) {
      if (typeof cb === 'function') cb({ ok: false });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      if (typeof cb === 'function') cb({ ok: false });
      return;
    }
    const cur = room.vehicles.get(vehId);
    if (cur && cur.claimedBy && cur.claimedBy !== socket.id) {
      if (typeof cb === 'function') cb({ ok: false, claimedBy: cur.claimedBy });
      return;
    }
    const next = cur || { vehId, claimedBy: null, x: null, y: 0, z: null, heading: 0 };
    next.claimedBy = socket.id;
    room.vehicles.set(vehId, next);

    io.to(code).emit('vehicleClaimed', { vehId, claimedBy: socket.id });
    if (typeof cb === 'function') cb({ ok: true, vehId });
  });

  // 4. Synchronized Vehicle Release (gaadi chhodein -> wahan sabke world me aa jaye!)
  socket.on('vehicleRelease', (payload) => {
    const code = socket.roomCode;
    const vehId = String(payload?.vehId || '').trim();
    if (!code || !vehId) return;
    const room = rooms.get(code);
    if (!room) return;
    const cur = room.vehicles.get(vehId) || { vehId, claimedBy: null, x: 0, y: 0, z: 0, heading: 0 };
    if (cur.claimedBy && cur.claimedBy !== socket.id) return;

    cur.claimedBy = null;
    if (typeof payload.x === 'number') cur.x = payload.x;
    if (typeof payload.y === 'number') cur.y = payload.y;
    if (typeof payload.z === 'number') cur.z = payload.z;
    if (typeof payload.heading === 'number') cur.heading = payload.heading;
    room.vehicles.set(vehId, cur);

    io.to(code).emit('vehicleReleased', {
      vehId,
      x: cur.x,
      y: cur.y || 0,
      z: cur.z,
      heading: cur.heading || 0
    });
  });

  // 5. Ultra-Low-Latency Movement, Car, Plane, Weapon sync
  socket.on('playerState', (data) => {
    const code = socket.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    const existing = room.players.get(socket.id);
    if (!existing) return;

    const authHp = existing.hp;
    const authDead = existing.dead;
    Object.assign(existing, data, { id: socket.id, hp: authHp, dead: authDead });
    socket.to(code).emit('playerState', existing);
  });

  // 6. Firing sync
  socket.on('playerShoot', (data) => {
    const code = socket.roomCode;
    if (!code) return;
    socket.to(code).emit('playerShoot', { ...data, id: socket.id });
  });

  // 7. Authoritative PvP Hit + Headshot/Bodyshot Elimination + Room-Wide Kill Feed
  socket.on('playerHit', (data) => {
    const code = socket.roomCode;
    if (!code || !data?.targetId) return;
    const room = rooms.get(code);
    if (!room) return;

    const target = room.players.get(data.targetId);
    const attacker = room.players.get(socket.id);
    if (!target || !attacker || target.dead) return;

    const dmg = Math.max(1, Math.min(200, Math.round(Number(data.damage) || 17)));
    target.hp = Math.max(0, (target.hp == null ? 200 : target.hp) - dmg);

    io.to(target.id).emit('playerHit', {
      fromId: socket.id,
      fromName: attacker.name,
      damage: dmg,
      headshot: !!data.headshot,
      weapon: data.weapon || 'ar',
      hp: target.hp
    });

    io.to(code).emit('playerHpUpdate', { id: target.id, hp: target.hp });

    if (target.hp <= 0) {
      target.dead = true;
      target.hp = 0;
      io.to(code).emit('playerEliminated', {
        killerId: socket.id,
        killerName: attacker.name,
        victimId: target.id,
        victimName: target.name,
        headshot: !!data.headshot,
        weapon: data.weapon || 'ar'
      });
    }
  });

  // 8. PvE / Accidental Death -> Room-Wide Notification
  socket.on('playerDied', (data) => {
    const code = socket.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;
    const victim = room.players.get(socket.id);
    if (!victim || victim.dead) return;

    victim.dead = true;
    victim.hp = 0;
    io.to(code).emit('playerEliminated', {
      killerId: null,
      killerName: String(data?.killerName || '').trim().slice(0, 24),
      victimId: victim.id,
      victimName: victim.name,
      headshot: false,
      weapon: ''
    });
  });

  // 9. Heal & Respawn HP Sync
  socket.on('playerHeal', (data) => {
    const code = socket.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p || p.dead) return;
    const amt = Math.max(0, Math.min(200, Math.round(Number(data?.amount) || 75)));
    p.hp = Math.min(200, (p.hp == null ? 200 : p.hp) + amt);
    io.to(code).emit('playerHpUpdate', { id: p.id, hp: p.hp });
  });

  socket.on('playerRespawned', () => {
    const code = socket.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (!p) return;
    p.dead = false;
    p.hp = 200;
    io.to(code).emit('playerHpUpdate', { id: p.id, hp: 200 });
  });

  socket.on('leaveRoom', () => leaveCurrentRoom(socket, true));
  socket.on('disconnect', () => leaveCurrentRoom(socket, false));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Dwivedi World Server v3 running on port ${PORT}`);
});
