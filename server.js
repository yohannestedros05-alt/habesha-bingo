const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors({ origin: '*', methods: ['GET', 'POST'] }));
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
});

const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || '9099';
const BOT_ADMIN_PIN = process.env.BOT_ADMIN_PIN || '1209099';
const DB_FILE = path.join(__dirname, 'db.json');
const HOUSE_CUT = 0.20;        // 20% house fee, 80% goes to prize pool
const JOIN_DURATION = 40;      // Seconds in lobby before round starts
const BALL_INTERVAL_MS = 3500; // Interval between called numbers

// ==========================================
// 1. PERSISTENT STORAGE (JSON)
// ==========================================
let db = {
    users: {},      // { [id]: { id, username, balance } }
    dailyStats: {}  // { [id]: { username, tickets, staked, won } }
};

function loadDB() {
    try {
        if (fs.existsSync(DB_FILE)) {
            db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        }
    } catch (err) {
        console.error('Failed to load DB:', err);
    }
}

function saveDB() {
    try {
        fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
    } catch (err) {
        console.error('Failed to save DB:', err);
    }
}

loadDB();

function getOrCreateUser(id, username) {
    const uid = String(id);
    if (!db.users[uid]) {
        db.users[uid] = {
            id: uid,
            username: username || `Player_${uid.slice(-4)}`,
            balance: 1000
        };
        saveDB();
    } else if (username && db.users[uid].username !== username) {
        db.users[uid].username = username;
        saveDB();
    }
    return db.users[uid];
}

function recordStat(uid, username, tickets, staked, won) {
    if (!db.dailyStats[uid]) {
        db.dailyStats[uid] = { username, tickets: 0, staked: 0, won: 0 };
    }
    db.dailyStats[uid].username = username;
    db.dailyStats[uid].tickets += tickets;
    db.dailyStats[uid].staked += staked;
    db.dailyStats[uid].won += won;
    saveDB();
}

// ==========================================
// 2. 100 DETERMINISTIC CARTELAS (1..100)
// ==========================================
function generate100Cards() {
    const cards = {};
    let seed = 987654321;
    const rand = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
    };

    for (let id = 1; id <= 100; id++) {
        const card = [];
        for (let c = 0; c < 5; c++) {
            const min = c * 15 + 1;
            const pool = Array.from({ length: 15 }, (_, i) => min + i);
            for (let i = pool.length - 1; i > 0; i--) {
                const j = Math.floor(rand() * (i + 1));
                [pool[i], pool[j]] = [pool[j], pool[i]];
            }
            card.push(pool.slice(0, 5));
        }
        cards[id] = card;
    }
    return cards;
}

const globalCards = generate100Cards();

// ==========================================
// 3. WIN VERIFICATION (Lines, Corners, 2x2 Square)
// ==========================================
function checkWin(cardData, calledNums) {
    const calledSet = new Set(calledNums);
    calledSet.add('FREE');

    const getVal = (c, r) => (c === 2 && r === 2) ? 'FREE' : cardData[c][r];
    const isHit = (c, r) => calledSet.has(getVal(c, r));

    // Rows
    for (let r = 0; r < 5; r++) {
        if ([0, 1, 2, 3, 4].every(c => isHit(c, r))) {
            return [0, 1, 2, 3, 4].map(c => ({ r, c }));
        }
    }

    // Columns
    for (let c = 0; c < 5; c++) {
        if ([0, 1, 2, 3, 4].every(r => isHit(c, r))) {
            return [0, 1, 2, 3, 4].map(r => ({ r, c }));
        }
    }

    // Main Diagonal
    if ([0, 1, 2, 3, 4].every(i => isHit(i, i))) {
        return [0, 1, 2, 3, 4].map(i => ({ r: i, c: i }));
    }

    // Anti-Diagonal
    if ([0, 1, 2, 3, 4].every(i => isHit(i, 4 - i))) {
        return [0, 1, 2, 3, 4].map(i => ({ r: 4 - i, c: i }));
    }

    // 4 Corners
    if (isHit(0, 0) && isHit(4, 0) && isHit(0, 4) && isHit(4, 4)) {
        return [
            { r: 0, c: 0 }, { r: 0, c: 4 },
            { r: 4, c: 0 }, { r: 4, c: 4 }
        ];
    }

    // Little Square (Any 2x2 block)
    for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
            if (isHit(c, r) && isHit(c + 1, r) && isHit(c, r + 1) && isHit(c + 1, r + 1)) {
                return [
                    { r, c },
                    { r, c: c + 1 },
                    { r: r + 1, c },
                    { r: r + 1, c: c + 1 }
                ];
            }
        }
    }

    return null;
}

// ==========================================
// 4. STAKE ROOMS & GAME LOOP
// ==========================================
const STAKES = ['10', '20', '50', '100'];
const rooms = {};

STAKES.forEach(stake => {
    rooms[stake] = {
        stake: Number(stake),
        phase: 'JOINING',
        timer: JOIN_DURATION,
        gameNo: 1000 + Number(stake),
        players: {},
        bots: {},
        calledList: [],
        history: [],
        ballPool: [],
        ballTimer: null
    };
});

function getRoomTakenCards(room) {
    const taken = [];
    Object.values(room.players).forEach(p => { if (p.ready && p.cardId) taken.push(p.cardId); });
    Object.values(room.bots).forEach(b => { if (b.ready && b.cardId) taken.push(b.cardId); });
    return taken;
}

function getRoomCounts(room) {
    const realPlayers = Object.values(room.players);
    const activeBots = Object.values(room.bots);
    const totalCount = realPlayers.length + activeBots.length;
    const readyCount = realPlayers.filter(p => p.ready).length + activeBots.filter(b => b.ready).length;
    const prize = Math.floor(readyCount * room.stake * (1 - HOUSE_CUT));
    return { totalCount, readyCount, prize };
}

function broadcastRoomsUpdate() {
    const payload = {};
    STAKES.forEach(stake => {
        const r = rooms[stake];
        const { totalCount, readyCount, prize } = getRoomCounts(r);
        payload[stake] = {
            phase: r.phase,
            timer: r.timer,
            count: totalCount,
            readyCount,
            prize,
            taken: getRoomTakenCards(r),
            calledCount: r.calledList.length
        };
    });
    io.emit('roomsUpdate', payload);
}

function emitBotDataTrigger(stake) {
    io.emit('admin_bot_data_trigger', stake);
}

function handleBotsJoiningPhase(stake) {
    const room = rooms[stake];
    Object.keys(room.bots).forEach(botId => {
        const bot = room.bots[botId];
        if (bot.gamesLeft <= 0) {
            delete room.bots[botId];
            return;
        }
        if (!bot.ready && room.timer <= JOIN_DURATION - 3 && Math.random() < 0.45) {
            const taken = new Set(getRoomTakenCards(room));
            const available = [];
            for (let i = 1; i <= 100; i++) {
                if (!taken.has(i)) available.push(i);
            }
            if (available.length > 0) {
                bot.cardId = available[Math.floor(Math.random() * available.length)];
                bot.ready = true;
                bot.gamesLeft -= 1;
                emitBotDataTrigger(stake);
            }
        }
    });
}

function startGame(stake) {
    const room = rooms[stake];
    const { readyCount } = getRoomCounts(room);

    if (readyCount < 2) {
        Object.entries(room.players).forEach(([sockId, p]) => {
            if (p.ready) {
                const user = db.users[p.uid];
                if (user) {
                    user.balance += room.stake;
                    saveDB();
                    io.to(sockId).emit('balanceUpdate', user.balance);
                    io.to(sockId).emit('systemMessage', 'Not enough players. Stake refunded!');
                }
                p.ready = false;
                p.cardId = null;
            }
        });
        Object.values(room.bots).forEach(b => {
            if (b.ready) {
                b.ready = false;
                b.cardId = null;
                b.gamesLeft += 1;
            }
        });
        room.timer = JOIN_DURATION;
        io.to(`room-${stake}`).emit('phaseChange', { phase: 'JOINING' });
        broadcastRoomsUpdate();
        return;
    }

    room.phase = 'PLAYING';
    room.gameNo += 1;
    room.calledList = [];
    room.history = [];
    room.ballPool = Array.from({ length: 75 }, (_, i) => i + 1);

    for (let i = room.ballPool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [room.ballPool[i], room.ballPool[j]] = [room.ballPool[j], room.ballPool[i]];
    }

    broadcastRoomsUpdate();
    emitBotDataTrigger(stake);

    callNextBall(stake);
    room.ballTimer = setInterval(() => callNextBall(stake), BALL_INTERVAL_MS);
}

function callNextBall(stake) {
    const room = rooms[stake];
    if (room.phase !== 'PLAYING') return;

    if (room.ballPool.length === 0) {
        endGameNoWinner(stake);
        return;
    }

    const ball = room.ballPool.pop();
    room.calledList.push(ball);
    room.history.push(ball);
    if (room.history.length > 5) room.history.shift();

    const { readyCount, prize } = getRoomCounts(room);

    io.to(`room-${stake}`).emit('newBall', {
        ball,
        gameNo: room.gameNo,
        players: readyCount,
        count: room.calledList.length,
        history: room.history,
        prize
    });

    emitBotDataTrigger(stake);

    for (const botId of Object.keys(room.bots)) {
        const bot = room.bots[botId];
        if (bot.ready && !bot.paused && bot.cardId) {
            const winPattern = checkWin(globalCards[bot.cardId], room.calledList);
            if (winPattern) {
                declareWinner(stake, {
                    winnerId: bot.botId,
                    winnerName: bot.username,
                    cardId: bot.cardId,
                    winningPattern: winPattern,
                    isBot: true
                });
                return;
            }
        }
    }
}

function declareWinner(stake, { winnerId, winnerName, cardId, winningPattern, isBot }) {
    const room = rooms[stake];
    if (room.phase !== 'PLAYING') return;

    clearInterval(room.ballTimer);
    room.ballTimer = null;
    room.phase = 'ENDED';

    const { prize } = getRoomCounts(room);

    if (!isBot && db.users[winnerId]) {
        db.users[winnerId].balance += prize;
        saveDB();
        recordStat(winnerId, winnerName, 0, 0, prize);

        Object.entries(room.players).forEach(([sockId, p]) => {
            if (p.uid === winnerId) {
                io.to(sockId).emit('balanceUpdate', db.users[winnerId].balance);
            }
        });
    }

    io.to(`room-${stake}`).emit('gameWinner', {
        winnerId,
        winnerName,
        prize,
        cardId,
        cardData: globalCards[cardId],
        calledNums: room.calledList,
        winningPattern
    });

    setTimeout(() => resetRoomToJoining(stake), 6000);
}

function endGameNoWinner(stake) {
    const room = rooms[stake];
    clearInterval(room.ballTimer);
    room.ballTimer = null;
    io.to(`room-${stake}`).emit('systemMessage', 'All 75 balls called! Starting next round...');
    resetRoomToJoining(stake);
}

function resetRoomToJoining(stake) {
    const room = rooms[stake];
    room.phase = 'JOINING';
    room.timer = JOIN_DURATION;
    room.calledList = [];
    room.history = [];

    Object.values(room.players).forEach(p => {
        p.ready = false;
        p.cardId = null;
    });

    Object.keys(room.bots).forEach(botId => {
        const bot = room.bots[botId];
        bot.ready = false;
        bot.cardId = null;
        if (bot.gamesLeft <= 0) {
            delete room.bots[botId];
        }
    });

    io.to(`room-${stake}`).emit('phaseChange', { phase: 'JOINING' });
    broadcastRoomsUpdate();
    emitBotDataTrigger(stake);
}

setInterval(() => {
    STAKES.forEach(stake => {
        const room = rooms[stake];
        if (room.phase === 'JOINING') {
            handleBotsJoiningPhase(stake);
            room.timer -= 1;
            if (room.timer <= 0) {
                startGame(stake);
            }
        }
    });
    broadcastRoomsUpdate();
}, 1000);

// ==========================================
// 5. SOCKET.IO EVENTS
// ==========================================
io.on('connection', socket => {
    socket.data.uid = null;
    socket.data.username = null;
    socket.data.currentStake = null;

    socket.on('telegramAuth', ({ id, username }) => {
        if (!id) return socket.emit('authFailed');
        const user = getOrCreateUser(id, username);
        socket.data.uid = user.id;
        socket.data.username = user.username;

        socket.emit('authSuccess', user);
        socket.emit('initSync', { globalCards });
        broadcastRoomsUpdate();
    });

    socket.on('joinRoom', ({ stake }) => {
        const s = String(stake);
        const room = rooms[s];
        if (!room) return;

        if (socket.data.currentStake && socket.data.currentStake !== s) {
            const prevRoom = rooms[socket.data.currentStake];
            if (prevRoom && !prevRoom.players[socket.id]?.ready) {
                delete prevRoom.players[socket.id];
            }
            socket.leave(`room-${socket.data.currentStake}`);
        }

        socket.join(`room-${s}`);
        socket.data.currentStake = s;

        let existingEntry = null;
        let oldSocketId = null;
        for (const [sid, p] of Object.entries(room.players)) {
            if (p.uid === socket.data.uid) {
                existingEntry = p;
                oldSocketId = sid;
                break;
            }
        }

        if (existingEntry && oldSocketId !== socket.id) {
            delete room.players[oldSocketId];
            room.players[socket.id] = existingEntry;
        } else if (!existingEntry) {
            room.players[socket.id] = {
                uid: socket.data.uid,
                username: socket.data.username,
                cardId: null,
                ready: false
            };
        }

        const playerObj = room.players[socket.id];
        const isRefreshed = Boolean(playerObj.ready && room.phase === 'PLAYING');

        socket.emit('roomJoined', {
            isRefreshed,
            cardId: playerObj.cardId,
            room: {
                phase: room.phase,
                taken: getRoomTakenCards(room),
                calledCount: room.calledList.length,
                calledList: room.calledList,
                history: room.history
            }
        });

        broadcastRoomsUpdate();
    });

    socket.on('leaveRoom', stake => {
        const s = String(stake || socket.data.currentStake);
        const room = rooms[s];
        if (room && room.players[socket.id] && !room.players[socket.id].ready) {
            delete room.players[socket.id];
        }
        socket.leave(`room-${s}`);
        socket.data.currentStake = null;
        broadcastRoomsUpdate();
    });

    socket.on('playerReady', cardId => {
        const s = socket.data.currentStake;
        const room = rooms[s];
        if (!room || room.phase !== 'JOINING') return;

        const player = room.players[socket.id];
        if (!player || player.ready) return;

        const cid = Number(cardId);
        if (cid < 1 || cid > 100 || getRoomTakenCards(room).includes(cid)) {
            return socket.emit('systemMessage', 'Card already taken!');
        }

        const user = db.users[player.uid];
        if (!user || user.balance < room.stake) {
            return socket.emit('systemMessage', 'Insufficient balance!');
        }

        user.balance -= room.stake;
        saveDB();
        recordStat(user.id, user.username, 1, room.stake, 0);

        player.cardId = cid;
        player.ready = true;

        socket.emit('balanceUpdate', user.balance);
        broadcastRoomsUpdate();
    });

    socket.on('claimBingo', () => {
        const s = socket.data.currentStake;
        const room = rooms[s];
        if (!room || room.phase !== 'PLAYING') return;

        const player = room.players[socket.id];
        if (!player || !player.ready || !player.cardId) return;

        const winPattern = checkWin(globalCards[player.cardId], room.calledList);
        if (winPattern) {
            declareWinner(s, {
                winnerId: player.uid,
                winnerName: player.username,
                cardId: player.cardId,
                winningPattern: winPattern,
                isBot: false
            });
        } else {
            socket.emit('systemMessage', 'Not a valid BINGO yet!');
        }
    });

    socket.on('getBingoAdminStats', ({ pin }) => {
        if (pin === ADMIN_PIN) {
            socket.emit('bingoAdminStatsResponse', db.dailyStats);
        }
    });

    socket.on('admin_add_bots', ({ stake, names, gamesCount }) => {
        const room = rooms[String(stake)];
        if (!room || !Array.isArray(names)) return;

        names.forEach(name => {
            const botId = `bot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            room.bots[botId] = {
                botId,
                username: name,
                gamesLeft: Number(gamesCount) || 1,
                cardId: null,
                ready: false,
                paused: false
            };
        });

        broadcastRoomsUpdate();
        emitBotDataTrigger(String(stake));
    });

    socket.on('admin_get_bots', stake => {
        const room = rooms[String(stake)];
        if (!room) return;

        const botsList = Object.values(room.bots).map(b => ({
            botId: b.botId,
            username: b.username,
            gamesLeft: b.gamesLeft,
            ready: b.ready,
            paused: b.paused,
            cardId: b.cardId,
            cardData: b.cardId ? globalCards[b.cardId] : null,
            calledNums: room.calledList
        }));

        socket.emit('admin_bot_data', { bots: botsList });
    });

    socket.on('admin_update_bot', ({ stake, botId, gamesLeft }) => {
        const room = rooms[String(stake)];
        if (!room || !room.bots[botId]) return;

        const gl = Number(gamesLeft);
        if (gl <= 0 && !room.bots[botId].ready) {
            delete room.bots[botId];
        } else {
            room.bots[botId].gamesLeft = Math.max(0, gl);
        }
        emitBotDataTrigger(String(stake));
    });

    socket.on('admin_pause_bot', ({ stake, botId }) => {
        const room = rooms[String(stake)];
        if (room && room.bots[botId]) {
            room.bots[botId].paused = true;
            emitBotDataTrigger(String(stake));
        }
    });

    socket.on('admin_resume_bot', ({ stake, botId }) => {
        const room = rooms[String(stake)];
        if (room && room.bots[botId]) {
            room.bots[botId].paused = false;
            emitBotDataTrigger(String(stake));
        }
    });

    socket.on('disconnect', () => {
        const s = socket.data.currentStake;
        if (s && rooms[s] && rooms[s].players[socket.id]) {
            if (!rooms[s].players[socket.id].ready) {
                delete rooms[s].players[socket.id];
            }
            broadcastRoomsUpdate();
        }
    });
});

// Serve static assets and index.html directly on Render
app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

server.listen(PORT, () => {
    console.log(`Habesha Bingo Server listening on port ${PORT}`);
});
