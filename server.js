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
  }
});

// Har code ka alag private world yahan store hoga
const rooms = new Map();

function generateRoomCode() {
  let code;
  do {
    code = String(Math.floor(10000 + Math.random() * 90000)); // 5-digit unique code (e.g. 56842)
  } while (rooms.has(code));
  return code;
}

function getPlayersObject(room) {
  const obj = {};
  for (const [id, player] of room.players.entries()) {
    obj[id] = player;
  }
  return obj;
}

function leaveCurrentRoom(socket) {
  const code = socket.roomCode;
  if (!code) return;

  const room = rooms.get(code);
  socket.leave(code);
  socket.roomCode = null;

  if (!room) return;
  room.players.delete(socket.id);

  if (room.players.size === 0) {
    rooms.delete(code); // Sab players chale jaayein to room auto-delete
  } else {
    io.to(code).emit('playerLeft', {
      id: socket.id,
      count: room.players.size
    });
  }
}

app.get('/', (req, res) => {
  res.send(`Dwivedi World Server LIVE | Active Rooms: ${rooms.size}`);
});

io.on('connection', (socket) => {
  // 1. Naya Room Code create karna
  socket.on('createRoom', (payload, cb) => {
    leaveCurrentRoom(socket);

    const code = generateRoomCode();
    const name = String(payload?.name || 'Player').trim().slice(0, 18) || 'Player';
    const playerData = {
      id: socket.id,
      name,
      x: -281,
      y: 0,
      z: 246,
      rotY: 0,
      mode: 'onfoot',
      vehicleName: '',
      vehicleType: '',
      weapon: 'fist',
      hp: 200
    };

    const room = {
      code,
      hostId: socket.id,
      players: new Map([[socket.id, playerData]])
    };

    rooms.set(code, room);
    socket.join(code);
    socket.roomCode = code;

    if (typeof cb === 'function') {
      cb({ ok: true, code, id: socket.id, count: room.players.size });
    }
  });

  // 2. Code daal kar kisi dusre ke world me join karna
  socket.on('joinRoom', (payload, cb) => {
    const code = String(payload?.code || '').trim().toUpperCase();
    const room = rooms.get(code);

    if (!room) {
      if (typeof cb === 'function') {
        cb({ ok: false, error: 'Galat Code! Aisa koi active room nahi mila.' });
      }
      return;
    }

    leaveCurrentRoom(socket);

    const name = String(payload?.name || 'Player').trim().slice(0, 18) || 'Player';
    const playerData = {
      id: socket.id,
      name,
      x: -281,
      y: 0,
      z: 246,
      rotY: 0,
      mode: 'onfoot',
      vehicleName: '',
      vehicleType: '',
      weapon: 'fist',
      hp: 200
    };

    room.players.set(socket.id, playerData);
    socket.join(code);
    socket.roomCode = code;

    socket.to(code).emit('playerJoined', {
      player: playerData,
      count: room.players.size
    });

    if (typeof cb === 'function') {
      cb({
        ok: true,
        code,
        id: socket.id,
        players: getPlayersObject(room),
        count: room.players.size
      });
    }
  });

  // 3. Movement, car, plane, weapon sync (sirf usi Room Code ke andar)
  socket.on('playerState', (data) => {
    const code = socket.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    const existing = room.players.get(socket.id);
    if (!existing) return;

    Object.assign(existing, data, { id: socket.id });
    socket.to(code).emit('playerState', existing);
  });

  // 4. Firing aur damage sync (sirf usi Room Code ke andar)
  socket.on('playerShoot', (data) => {
    const code = socket.roomCode;
    if (!code) return;
    socket.to(code).emit('playerShoot', { ...data, id: socket.id });
  });

  socket.on('playerHit', (data) => {
    const code = socket.roomCode;
    if (!code || !data?.targetId) return;
    const room = rooms.get(code);
    if (!room || !room.players.has(data.targetId)) return;

    io.to(data.targetId).emit('playerHit', {
      fromId: socket.id,
      damage: Number(data.damage) || 0,
      headshot: !!data.headshot,
      weapon: data.weapon || 'ar'
    });
  });

  socket.on('leaveRoom', () => leaveCurrentRoom(socket));
  socket.on('disconnect', () => leaveCurrentRoom(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Dwivedi World Server running on port ${PORT}`);
});
