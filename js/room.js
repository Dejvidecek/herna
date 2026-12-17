import {
    db,
    runTransaction,
    onSnapshot,
    roomDoc,
    userDoc,
    readRoom,
    readUser,
    writeRoomUpdate,
    writeUserUpdate
} from './firebase.js';
import {
    state,
    FIXED_TABLES_CONFIG,
    createDefaultSlotState,
    createDefaultTableData,
    normalizeSlotBet,
    serializeSlotGrid
} from './state.js';
import { escapeHtml, showToast } from './utils.js';
import { ensureFixedTablesExist } from './lobby.js';
import { renderKostkyTable } from './games/kostky.js';
import { renderMachacekTable } from './games/machacek.js';
import { openSlotView, clearSlotAnimTimers } from './games/automat.js';

export async function removePlayerFromTableById(tableId, targetUid, reasonMessage = null) {
    // Atomická transakce pro Výherní automat (zabrání souběhu při rychlém odchodu a návratu)
    if (tableId === 'table_automat') {
        await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const room = snap.data();

            const wasPlayer = (room.players || []).some(p => p.uid === targetUid);
            const wasSpec = (room.spectators || []).some(s => s.uid === targetUid);
            if (!wasPlayer && !wasSpec) return;

            const removedEntry = (room.players || []).find(p => p.uid === targetUid)
                || (room.spectators || []).find(s => s.uid === targetUid);

            const players = (room.players || []).filter(p => p.uid !== targetUid);
            const spectators = (room.spectators || []).filter(s => s.uid !== targetUid);
            const newHost = players.length > 0
                ? (players.some(p => p.uid === room.hostUid) ? room.hostUid : players[0].uid)
                : null;

            const chat = [...(room.chat || []).slice(-38), {
                sender: 'Systém',
                text: reasonMessage || `${removedEntry?.nickname || 'Hráč'} opustil místnost.`,
                time: Date.now(),
                system: true
            }];

            const slot = room.slotState || createDefaultSlotState(normalizeSlotBet(room.bet));
            const updatePayload = {
                players,
                spectators,
                hostUid: newHost,
                chat
            };

            if (wasPlayer) {
                const uncollectedWin = slot.pendingWin || 0;
                if (uncollectedWin > 0) {
                    const uRef = userDoc(targetUid);
                    const uSnap = await tx.get(uRef);
                    if (uSnap.exists()) {
                        const uData = uSnap.data();
                        tx.update(uRef, {
                            credits: (uData.credits || 0) + uncollectedWin,
                            wins: (uData.wins || 0) + 1
                        });
                    }
                    updatePayload.totalOut = (room.totalOut || 0) + uncollectedWin;
                }
                updatePayload.status = 'waiting';
                updatePayload.slotState = {
                    ...slot,
                    grid: serializeSlotGrid(slot.grid),
                    bet: normalizeSlotBet(slot.bet ?? room.bet),
                    lockedReels: [],
                    lockLineIndex: null,
                    lockSymbolId: null,
                    pendingWin: 0,
                    winLines: [],
                    gambleActive: false,
                    gambleStreak: 0,
                    lastGambleCard: null,
                    statusText: 'Automat je volný — klikni na zelené tlačítko Hrát!',
                    updatedAt: Date.now()
                };
            }

            tx.update(ref, updatePayload);
        });
        return;
    }

    const room = await readRoom(tableId);
    if (!room) return;

    const wasPlayer = (room.players || []).some(p => p.uid === targetUid);
    const wasSpec = (room.spectators || []).some(s => s.uid === targetUid);
    if (!wasPlayer && !wasSpec) return;

    const removedEntry = (room.players || []).find(p => p.uid === targetUid)
        || (room.spectators || []).find(s => s.uid === targetUid);

    const players = (room.players || []).filter(p => p.uid !== targetUid);
    const spectators = (room.spectators || []).filter(s => s.uid !== targetUid);
    const newHost = players.length > 0
        ? (players.some(p => p.uid === room.hostUid) ? room.hostUid : players[0].uid)
        : null;

    const chat = [...(room.chat || []).slice(-38), {
        sender: 'Systém',
        text: reasonMessage || `${removedEntry?.nickname || 'Hráč'} opustil místnost.`,
        time: Date.now(),
        system: true
    }];

    const updatePayload = {
        players,
        spectators,
        hostUid: newHost,
        chat
    };

    if (players.length === 0) {
        updatePayload.status = 'waiting';
        updatePayload.pot = 0;
        updatePayload.gameState = null;
    } else if (room.status === 'playing' && wasPlayer) {
        if (players.length === 1) {
            const survivor = players[0];
            const survivorData = await readUser(survivor.uid);
            if (survivorData && (room.pot || 0) > 0) {
                await writeUserUpdate(survivor.uid, {
                    credits: (survivorData.credits || 0) + (room.pot || 0),
                    wins: (survivorData.wins || 0) + 1
                });
            }
            updatePayload.status = 'round_end';
            updatePayload.gameState = {
                ...(room.gameState || {}),
                activePlayerUid: null,
                summaryText: `🏆 ${survivor.nickname} vyhrává bank ${room.pot || 0} 🪙 (zůstal u stolu poslední)!`,
                lastRevealMessage: `${survivor.nickname} bere celý bank.`
            };
        } else {
            const gs = room.gameState || {};
            if (room.gameType === 'kostky') {
                const rolls = { ...(gs.rolls || {}) };
                delete rolls[targetUid];
                const nextUnrolled = players.find(p => !rolls[p.uid]);
                if (nextUnrolled) {
                    updatePayload.gameState = {
                        ...gs,
                        rolls,
                        activePlayerUid: gs.activePlayerUid === targetUid ? nextUnrolled.uid : gs.activePlayerUid
                    };
                } else {
                    let maxSum = -1;
                    let winnerUids = [];
                    for (const p of players) {
                        const s = rolls[p.uid]?.sum ?? -1;
                        if (s > maxSum) { maxSum = s; winnerUids = [p.uid]; }
                        else if (s === maxSum) { winnerUids.push(p.uid); }
                    }
                    const pot = room.pot || 0;
                    const baseShare = Math.floor(pot / winnerUids.length);
                    const remainder = pot % winnerUids.length;
                    for (let i = 0; i < winnerUids.length; i++) {
                        const wUid = winnerUids[i];
                        const uData = await readUser(wUid);
                        if (uData) {
                            await writeUserUpdate(wUid, {
                                credits: (uData.credits || 0) + baseShare + (i === 0 ? remainder : 0),
                                wins: (uData.wins || 0) + 1
                            });
                        }
                    }
                    const winnerNames = winnerUids.map(u => players.find(p => p.uid === u)?.nickname || 'Hráč').join(' & ');
                    updatePayload.status = 'round_end';
                    updatePayload.gameState = {
                        ...gs,
                        rolls,
                        activePlayerUid: null,
                        winnerUids,
                        summaryText: `🏆 ${winnerNames} vyhrává bank ${pot} 🪙 se součtem ${maxSum}!`
                    };
                }
            } else if (room.gameType === 'machacek') {
                const aliveUids = (gs.aliveUids || []).filter(id => id !== targetUid);
                if (aliveUids.length <= 1) {
                    const wUid = aliveUids[0];
                    const winner = players.find(p => p.uid === wUid);
                    const pot = room.pot || 0;
                    if (wUid) {
                        const uData = await readUser(wUid);
                        if (uData) {
                            await writeUserUpdate(wUid, {
                                credits: (uData.credits || 0) + pot,
                                wins: (uData.wins || 0) + 1
                            });
                        }
                    }
                    updatePayload.status = 'round_end';
                    updatePayload.gameState = {
                        ...gs,
                        aliveUids,
                        activePlayerUid: null,
                        summaryText: `🏆 ${winner?.nickname || 'Hráč'} vyhrál Macháčka a bere bank ${pot} 🪙!`,
                        lastRevealMessage: 'Ostatní hráči odešli ze hry.'
                    };
                } else if (gs.activePlayerUid === targetUid || gs.lastDeclarerUid === targetUid) {
                    updatePayload.gameState = {
                        ...gs,
                        aliveUids,
                        activePlayerUid: aliveUids[0],
                        phase: 'roll',
                        pendingRoll: null,
                        actualRoll: null,
                        actualValue: null,
                        declaredValue: null,
                        lastDeclarerUid: null,
                        lastRevealMessage: 'Hráč na tahu opustil stůl — začíná nový rozhoz.'
                    };
                } else {
                    updatePayload.gameState = { ...gs, aliveUids };
                }
            }
        }
    }

    await writeRoomUpdate(tableId, updatePayload);
}

export async function joinFixedTable(tableId) {
    if (!state.currentUser || !state.userProfile || state.isActionLocked) return;
    state.isActionLocked = true;

    try {
        // Počkáme, až se případný předchozí odchod ze stolu bezpečně dopíše do Firestore
        if (state.pendingLeavePromise) {
            try { await state.pendingLeavePromise; } catch (_) {}
        }

        await ensureFixedTablesExist();

        // Sdílený Výherní automat — z lobby vstoupíme k automatu jako divák;
        // místo u automatu si hráč obsadí až dole zeleným tlačítkem „Hrát“ pod válci
        if (tableId === 'table_automat') {
            await runTransaction(db, async (tx) => {
                const ref = roomDoc(tableId);
                const snap = await tx.get(ref);
                const cfg = FIXED_TABLES_CONFIG.find(c => c.id === tableId);
                const room = snap.exists() ? snap.data() : createDefaultTableData(cfg);

                const alreadyPlayer = (room.players || []).some(p => p.uid === state.currentUser.uid);
                let players = (room.players || []).filter(p => p.uid !== state.currentUser.uid);
                let spectators = (room.spectators || []).filter(s => s.uid !== state.currentUser.uid);

                const entry = {
                    uid: state.currentUser.uid,
                    nickname: state.userProfile.nickname,
                    avatar: state.userProfile.avatar || '😎'
                };

                if (alreadyPlayer) {
                    players = [entry];
                } else {
                    spectators.push(entry);
                }

                const chat = [...(room.chat || []).slice(-39), {
                    sender: 'Systém',
                    text: `${state.userProfile.nickname} vstoupil k automatu${alreadyPlayer ? '.' : ' jako Divák.'}`,
                    time: Date.now(),
                    system: true
                }];

                const slot = room.slotState || createDefaultSlotState(normalizeSlotBet(room.bet));

                tx.set(ref, {
                    ...room,
                    bet: normalizeSlotBet(room.bet),
                    players,
                    spectators,
                    hostUid: players[0]?.uid || null,
                    status: players.length > 0 ? 'playing' : 'waiting',
                    slotState: {
                        ...slot,
                        grid: serializeSlotGrid(slot.grid),
                        bet: normalizeSlotBet(slot.bet ?? room.bet)
                    },
                    chat
                });
            });

            openSlotView();
            return;
        }

        const room = await readRoom(tableId);
        if (!room) {
            showToast("Stůl se nepodařilo načíst.", "error");
            return;
        }
        let players = (room.players || []).filter(p => p.uid !== state.currentUser.uid);
        let spectators = (room.spectators || []).filter(s => s.uid !== state.currentUser.uid);

        const isPlaying = room.status === 'playing';
        const canAfford = (state.userProfile.credits || 0) >= (room.bet || 2);
        const hasSeat = players.length < 6;
        const joinAsPlayer = !isPlaying && canAfford && hasSeat;

        const entry = {
            uid: state.currentUser.uid,
            nickname: state.userProfile.nickname,
            avatar: state.userProfile.avatar || '😎'
        };

        if (joinAsPlayer) {
            players.push(entry);
        } else {
            spectators.push(entry);
        }

        const newHost = players.length > 0
            ? (players.some(p => p.uid === room.hostUid) ? room.hostUid : players[0].uid)
            : null;

        const chat = [...(room.chat || []).slice(-39), {
            sender: 'Systém',
            text: `${state.userProfile.nickname} se připojil jako ${joinAsPlayer ? 'Hráč' : 'Divák'}.`,
            time: Date.now(),
            system: true
        }];

        await writeRoomUpdate(tableId, {
            players,
            spectators,
            hostUid: newHost,
            chat
        });

        if (isPlaying) {
            showToast("Hra právě probíhá — vstoupil jsi jako divák.", "gold");
        } else if (!canAfford) {
            showToast("Nemáš dost kreditů na sázku — sleduješ jako divák.", "info");
        }

        openRoomView(tableId);
    } catch (err) {
        console.error("Chyba připojení ke stolu:", err);
        showToast("Nepodařilo se připojit ke stolu.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.joinFixedTable = joinFixedTable;

export async function sitDownAtTable() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || !state.userProfile || state.isActionLocked) return;
    const room = state.currentRoomData;
    if (room.status === 'playing') {
        showToast("Hra právě probíhá. Počkej na konec kola.", "error");
        return;
    }
    if ((state.userProfile.credits || 0) < room.bet) {
        showToast(`Nemáš dost kreditů (${room.bet} 🪙). Počkej do dalšího dne na +10 kreditů.`, "error");
        return;
    }
    if ((room.players || []).length >= 6) {
        showToast("U stolu je momentálně plno (6/6).", "error");
        return;
    }

    state.isActionLocked = true;
    try {
        const players = (room.players || []).filter(p => p.uid !== state.currentUser.uid);
        const spectators = (room.spectators || []).filter(s => s.uid !== state.currentUser.uid);
        players.push({
            uid: state.currentUser.uid,
            nickname: state.userProfile.nickname,
            avatar: state.userProfile.avatar || '😎'
        });
        const newHost = players.some(p => p.uid === room.hostUid) ? room.hostUid : players[0].uid;
        const chat = [...(room.chat || []).slice(-39), {
            sender: 'Systém',
            text: `${state.userProfile.nickname} si přisedl ke stolu.`,
            time: Date.now(),
            system: true
        }];
        await writeRoomUpdate(state.currentRoomId, { players, spectators, hostUid: newHost, chat });
    } catch (err) {
        console.error("Chyba přisednutí:", err);
    } finally {
        state.isActionLocked = false;
    }
}
window.sitDownAtTable = sitDownAtTable;

export async function stepDownToSpectator() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || !state.userProfile || state.isActionLocked) return;
    const room = state.currentRoomData;
    if (room.status === 'playing') return;

    state.isActionLocked = true;
    try {
        const players = (room.players || []).filter(p => p.uid !== state.currentUser.uid);
        const spectators = (room.spectators || []).filter(s => s.uid !== state.currentUser.uid);
        spectators.push({
            uid: state.currentUser.uid,
            nickname: state.userProfile.nickname,
            avatar: state.userProfile.avatar || '😎'
        });
        const newHost = players.length > 0
            ? (players.some(p => p.uid === room.hostUid) ? room.hostUid : players[0].uid)
            : null;
        const chat = [...(room.chat || []).slice(-39), {
            sender: 'Systém',
            text: `${state.userProfile.nickname} odstoupil mezi diváky.`,
            time: Date.now(),
            system: true
        }];
        await writeRoomUpdate(state.currentRoomId, { players, spectators, hostUid: newHost, chat });
    } catch (err) {
        console.error("Chyba odstoupení:", err);
    } finally {
        state.isActionLocked = false;
    }
}
window.stepDownToSpectator = stepDownToSpectator;

export async function changeTableBet(newBet) {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.isActionLocked) return;
    const room = state.currentRoomData;
    if (room.hostUid !== state.currentUser.uid || room.status === 'playing') return;

    state.isActionLocked = true;
    try {
        await writeRoomUpdate(state.currentRoomId, { bet: Number(newBet) });
    } catch (err) {
        console.error("Chyba změny sázky:", err);
    } finally {
        state.isActionLocked = false;
    }
}
window.changeTableBet = changeTableBet;

export function openRoomView(roomId) {
    state.currentRoomId = roomId;
    document.getElementById('lobby-view').classList.add('hidden');
    document.getElementById('slot-view').classList.add('hidden');
    document.getElementById('room-view').classList.remove('hidden');

    if (state.unsubscribeRoom) state.unsubscribeRoom();
    let hasSeenSelfInRoom = false;

    state.unsubscribeRoom = onSnapshot(roomDoc(roomId), (snap) => {
        if (!snap.exists()) {
            leaveRoomLocal();
            return;
        }
        const data = { id: snap.id, ...snap.data() };
        const inRoom = (data.players || []).some(p => p.uid === state.currentUser?.uid)
            || (data.spectators || []).some(s => s.uid === state.currentUser?.uid);

        if (inRoom) {
            hasSeenSelfInRoom = true;
        } else {
            if (!hasSeenSelfInRoom && snap.metadata.fromCache) return;
            leaveRoomLocal();
            showToast("Byl jsi odebrán ze stolu (vyhození nebo reset správcem).", "info");
            return;
        }

        state.currentRoomData = data;
        renderRoomUI();
    }, (err) => {
        console.error("Chyba sledování stolu:", err);
    });
}

export function leaveRoomLocal() {
    if (state.unsubscribeRoom) {
        state.unsubscribeRoom();
        state.unsubscribeRoom = null;
    }
    clearSlotAnimTimers();
    state.isSlotAnimating = false;
    state.lastRenderedSlotSpinId = null;
    state.lastRenderedGambleSeq = null;
    state.slotLostCardUntil = 0;
    state.currentRoomId = null;
    state.currentRoomData = null;
    document.getElementById('room-view').classList.add('hidden');
    document.getElementById('slot-view').classList.add('hidden');
    document.getElementById('lobby-view').classList.remove('hidden');
}

export async function leaveRoom() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser) {
        leaveRoomLocal();
        return;
    }
    const rId = state.currentRoomId;
    const myUid = state.currentUser.uid;
    const myNick = state.userProfile?.nickname || 'Hráč';
    leaveRoomLocal();

    const leavePromise = removePlayerFromTableById(rId, myUid, `${myNick} opustil stůl.`);
    state.pendingLeavePromise = leavePromise;
    try {
        await leavePromise;
    } catch (err) {
        console.error("Chyba při opuštění stolu:", err);
    } finally {
        if (state.pendingLeavePromise === leavePromise) {
            state.pendingLeavePromise = null;
        }
    }
}

export function renderRoomUI() {
    const room = state.currentRoomData;
    if (!room || !state.currentUser) return;

    const isPlayer = (room.players || []).some(p => p.uid === state.currentUser.uid);
    const isHost = room.hostUid === state.currentUser.uid && isPlayer;
    const isPlaying = room.status === 'playing';
    const canAfford = (state.userProfile?.credits || 0) >= (room.bet || 2);

    document.getElementById('room-title').textContent = room.name;
    document.getElementById('room-game-badge').textContent = room.gameType === 'machacek' ? '🃏 Macháček' : '🎲 Kostky';
    document.getElementById('room-bet-display').textContent = room.bet;
    document.getElementById('room-pot-display').textContent = room.pot || 0;
    document.getElementById('room-my-role').textContent = isPlayer ? (isHost ? 'Hráč (Správce stolu)' : 'Hráč') : '👀 Divák';

    // Admin tlačítka přímo v místnosti
    const adminResetBtn = document.getElementById('room-admin-reset-btn');
    const adminClearChatBtn = document.getElementById('room-admin-clear-chat-btn');
    if (state.isAdmin) {
        adminResetBtn.classList.remove('hidden');
        adminClearChatBtn.classList.remove('hidden');
    } else {
        adminResetBtn.classList.add('hidden');
        adminClearChatBtn.classList.add('hidden');
    }

    // Banner pro diváka při rozehrané hře
    const specBanner = document.getElementById('spectator-playing-banner');
    if (!isPlayer && isPlaying) {
        specBanner.classList.remove('hidden');
    } else {
        specBanner.classList.add('hidden');
    }

    // Přisednutí / Odstoupení
    const roleActionArea = document.getElementById('room-role-action-area');
    if (!isPlaying) {
        if (isPlayer) {
            roleActionArea.innerHTML = `
                <button onclick="stepDownToSpectator()" class="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs sm:text-sm font-semibold transition">
                    👀 Odstoupit do diváků
                </button>
            `;
        } else if (canAfford && (room.players || []).length < 6) {
            roleActionArea.innerHTML = `
                <button onclick="sitDownAtTable()" class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-bold shadow transition">
                    🪑 Přisednout k další hře
                </button>
            `;
        } else {
            roleActionArea.innerHTML = `
                <button disabled title="Nemáš dost kreditů — počkej do dalšího dne na +10 kreditů"
                    class="px-3 py-2 rounded-xl bg-slate-800/80 text-slate-500 text-xs font-semibold cursor-not-allowed">
                    ${!canAfford ? '🔒 Nedostatek kreditů (čekej na zítřek)' : '🔒 Stůl je plný'}
                </button>
            `;
        }
    } else {
        roleActionArea.innerHTML = '';
    }

    // Seznam hráčů u stolu
    const players = room.players || [];
    document.getElementById('room-players-count').textContent = players.length;
    const playersList = document.getElementById('room-players-list');
    const gs = room.gameState || {};

    if (players.length === 0) {
        playersList.innerHTML = '<p class="text-xs text-slate-500 text-center py-2">U stolu zatím nikdo nesedí.</p>';
    } else {
        playersList.innerHTML = players.map(p => {
            const liveUser = state.allUsersMap[p.uid];
            const pCredits = liveUser ? liveUser.credits : '—';
            const pName = liveUser?.nickname || p.nickname;
            const pAvatar = liveUser?.avatar || p.avatar || '😎';
            const isTurn = isPlaying && gs.activePlayerUid === p.uid;
            const isEliminated = isPlaying && room.gameType === 'machacek' && Array.isArray(gs.aliveUids) && !gs.aliveUids.includes(p.uid);
            const crown = room.hostUid === p.uid ? '<span title="Správce stolu" class="text-amber-400 text-xs">👑</span>' : '';
            const kickBtn = state.isAdmin && p.uid !== state.currentUser.uid
                ? `<button onclick="adminKickFromTable('${room.id}', '${p.uid}')" title="Vyhodit hráče ze stolu" class="px-1.5 py-0.5 rounded bg-rose-950 hover:bg-rose-800 text-rose-300 text-[11px] font-bold transition">👢</button>`
                : '';
            return `
                <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border ${isTurn
                    ? 'bg-emerald-950/70 border-emerald-500/70'
                    : isEliminated
                        ? 'bg-slate-950/40 border-slate-800 opacity-50'
                        : 'bg-slate-950/80 border-slate-800'}">
                    <div class="flex items-center gap-2 min-w-0">
                        <span class="text-lg">${pAvatar}</span>
                        <span class="text-sm font-semibold text-white truncate ${isEliminated ? 'line-through text-slate-400' : ''}">${escapeHtml(pName)}</span>
                        ${crown}
                        ${isTurn ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600 text-white font-bold">Na tahu</span>' : ''}
                        ${isEliminated ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-rose-900/70 text-rose-300 font-bold">Venku</span>' : ''}
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                        <span class="text-xs font-bold text-amber-300">🪙 ${pCredits}</span>
                        ${kickBtn}
                    </div>
                </div>
            `;
        }).join('');
    }

    // Seznam diváků
    const spectators = room.spectators || [];
    const specSection = document.getElementById('room-spectators-section');
    const specList = document.getElementById('room-spectators-list');
    document.getElementById('room-spectators-count').textContent = spectators.length;
    if (spectators.length > 0) {
        specSection.classList.remove('hidden');
        specList.innerHTML = spectators.map(s => {
            const liveUser = state.allUsersMap[s.uid];
            const sName = liveUser?.nickname || s.nickname;
            const sAvatar = liveUser?.avatar || s.avatar || '👀';
            const kickBtn = state.isAdmin && s.uid !== state.currentUser.uid
                ? `<button onclick="adminKickFromTable('${room.id}', '${s.uid}')" title="Vyhodit diváka" class="ml-1 text-rose-400 hover:text-rose-200">✕</button>`
                : '';
            return `
                <span class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 inline-flex items-center">
                    ${sAvatar} ${escapeHtml(sName)}${kickBtn}
                </span>
            `;
        }).join('');
    } else {
        specSection.classList.add('hidden');
    }

    // Chat místnosti
    const chatBox = document.getElementById('chat-messages');
    chatBox.innerHTML = (room.chat || []).map((msg, idx) => {
        const delBtn = state.isAdmin
            ? `<button onclick="adminDeleteChatMessage('${room.id}', ${idx})" title="Smazat zprávu" class="ml-1.5 text-[10px] text-slate-500 hover:text-rose-400 transition">🗑️</button>`
            : '';
        if (msg.system) {
            return `<div class="text-center text-[11px] text-slate-400 italic py-0.5">— ${escapeHtml(msg.text)} —${delBtn}</div>`;
        }
        const roleTag = msg.role === 'Divák'
            ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 ml-1">Divák</span>`
            : `<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-400 ml-1">Hráč</span>`;
        return `
            <div class="bg-slate-950/60 rounded-xl px-3 py-1.5 flex items-start justify-between gap-2">
                <div class="min-w-0">
                    <span class="font-bold text-emerald-400 text-xs">${msg.avatar || ''} ${escapeHtml(msg.sender)}</span>${roleTag}
                    <span class="text-slate-200 text-xs ml-1.5 break-words">${escapeHtml(msg.text)}</span>
                </div>
                ${delBtn}
            </div>
        `;
    }).join('');
    chatBox.scrollTop = chatBox.scrollHeight;

    if (room.gameType === 'kostky') {
        renderKostkyTable(room, isPlayer, isHost);
    } else {
        renderMachacekTable(room, isPlayer, isHost);
    }
}

export function renderHostPreGameControls(room, isHost, buttonLabel) {
    const count = (room.players || []).length;
    if (!isHost) {
        return `<p class="text-xs text-emerald-200/75">Čeká se, až správce stolu spustí hru...</p>`;
    }
    const betButtons = [2, 5, 10, 20].map(val => `
        <button onclick="changeTableBet(${val})"
            class="px-3 py-1.5 rounded-lg text-xs font-bold border transition ${room.bet === val
                ? 'border-amber-400 bg-amber-500/25 text-amber-300'
                : 'border-white/15 bg-black/30 text-slate-300 hover:border-white/30'}">
            ${val} 🪙
        </button>
    `).join('');

    return `
        <div class="flex flex-col items-center gap-3 w-full">
            <div class="flex items-center gap-2 flex-wrap justify-center">
                <span class="text-xs text-emerald-200/80 font-semibold">Sázka do kola:</span>
                ${betButtons}
            </div>
            <button onclick="startGameRound()" ${count < 2 ? 'disabled' : ''}
                class="px-6 py-3 rounded-2xl font-extrabold text-base shadow-xl transition ${count < 2
                    ? 'bg-slate-700 text-slate-400 cursor-not-allowed'
                    : 'bg-gradient-to-r from-amber-500 to-yellow-500 hover:from-amber-400 hover:to-yellow-400 text-slate-950 active:scale-95'}">
                ${buttonLabel} (${room.bet} 🪙)
            </button>
        </div>
    `;
}

export async function startGameRound() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.isActionLocked) return;
    const room = state.currentRoomData;
    if (room.hostUid !== state.currentUser.uid || room.status === 'playing') return;

    state.isActionLocked = true;
    try {
        const bet = room.bet || 2;
        const seated = room.players || [];
        const eligiblePlayers = [];
        const movedToSpec = [...(room.spectators || [])];
        const chat = [...(room.chat || []).slice(-35)];

        const seatedProfiles = await Promise.all(seated.map(p => readUser(p.uid)));
        seated.forEach((p, idx) => {
            const uData = seatedProfiles[idx];
            const credits = uData?.credits || 0;
            if (uData && !uData.banned && credits >= bet) {
                eligiblePlayers.push({
                    uid: p.uid,
                    nickname: uData.nickname || p.nickname,
                    avatar: uData.avatar || p.avatar,
                    currentCredits: credits,
                    gamesPlayed: uData.gamesPlayed || 0
                });
            } else {
                movedToSpec.push({ uid: p.uid, nickname: p.nickname, avatar: p.avatar });
                chat.push({
                    sender: 'Systém',
                    text: `${p.nickname} nemá dost kreditů (${bet} 🪙) a přesouvá se mezi diváky.`,
                    time: Date.now(),
                    system: true
                });
            }
        });

        if (eligiblePlayers.length < 2) {
            showToast("Ke spuštění hry musí mít alespoň 2 hráči dost kreditů na sázku!", "error");
            const cleanPlayers = eligiblePlayers.map(({ uid, nickname, avatar }) => ({ uid, nickname, avatar }));
            await writeRoomUpdate(state.currentRoomId, {
                players: cleanPlayers,
                spectators: movedToSpec,
                hostUid: cleanPlayers[0]?.uid || null,
                chat
            });
            return;
        }

        const pot = eligiblePlayers.length * bet;
        await Promise.all(eligiblePlayers.map(p => writeUserUpdate(p.uid, {
            credits: p.currentCredits - bet,
            gamesPlayed: p.gamesPlayed + 1
        })));

        const cleanPlayers = eligiblePlayers.map(({ uid, nickname, avatar }) => ({ uid, nickname, avatar }));
        const firstUid = cleanPlayers[0].uid;

        let gameState;
        if (room.gameType === 'kostky') {
            gameState = {
                activePlayerUid: firstUid,
                rolls: {},
                lastRollUid: null,
                winnerUids: [],
                summaryText: ''
            };
        } else {
            gameState = {
                aliveUids: cleanPlayers.map(p => p.uid),
                activePlayerUid: firstUid,
                phase: 'roll',
                pendingRoll: null,
                actualRoll: null,
                actualValue: null,
                declaredValue: null,
                lastDeclarerUid: null,
                lastRevealMessage: '',
                summaryText: ''
            };
        }

        chat.push({
            sender: 'Systém',
            text: `Kolo začalo! V banku je ${pot} kreditů (${eligiblePlayers.length} hráčů × ${bet} 🪙).`,
            time: Date.now(),
            system: true
        });

        await writeRoomUpdate(state.currentRoomId, {
            status: 'playing',
            pot,
            players: cleanPlayers,
            spectators: movedToSpec,
            hostUid: cleanPlayers.some(p => p.uid === room.hostUid) ? room.hostUid : cleanPlayers[0].uid,
            gameState,
            chat
        });
    } catch (err) {
        console.error("Chyba startu kola:", err);
        showToast("Nepodařilo se spustit kolo.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.startGameRound = startGameRound;
