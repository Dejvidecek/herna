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
    FARKLE_BETS,
    FARKLE_TARGET,
    normalizeFarkleBet,
    createDefaultSlotState,
    createDefaultTableData,
    normalizeSlotBet,
    serializeSlotGrid
} from './state.js';
import { escapeHtml, showToast } from './utils.js';
import { ensureFixedTablesExist } from './lobby.js';
import {
    renderKostkyTable,
    handleFarklePlayerLeft,
    clearFarkleRoundEndTimer,
    createFarkleRoundEndMeta
} from './games/kostky.js';
import { renderMachacekTable } from './games/machacek.js';
import { openSlotView, clearSlotAnimTimers } from './games/automat.js';

// Vrací největší sázku z FARKLE_BETS <= kredity hráče (0 pokud má méně než 2)
export function getPlannedFarkleBet(rawBet, credits) {
    const safeCredits = Math.floor(Number(credits) || 0);
    if (safeCredits < 2) return 0;
    const safeBet = normalizeFarkleBet(rawBet);
    if (safeCredits >= safeBet) return safeBet;
    for (let i = FARKLE_BETS.length - 1; i >= 0; i--) {
        if (safeCredits >= FARKLE_BETS[i]) return FARKLE_BETS[i];
    }
    return 0;
}

// Zastropuje nepokrytý přeplatek na druhou nejvyšší sázku (aby si hráč nenechal „viset“ nevsazené kredity)
export function applyFarkleBetCap(betsMap) {
    const entries = Object.entries(betsMap || {})
        .map(([uid, val]) => [uid, Math.max(0, Math.floor(Number(val) || 0))])
        .filter(([, val]) => val > 0);

    const cappedBets = {};
    const cappedInfo = [];
    if (entries.length < 2) {
        entries.forEach(([uid, val]) => { cappedBets[uid] = val; });
        return { cappedBets, cappedInfo };
    }

    const sortedDesc = [...entries].sort((a, b) => b[1] - a[1]);
    const maxCallable = sortedDesc[1][1];

    for (const [uid, val] of entries) {
        if (val > maxCallable) {
            cappedBets[uid] = maxCallable;
            cappedInfo.push({ uid, requested: val, effective: maxCallable, excess: val - maxCallable });
        } else {
            cappedBets[uid] = val;
        }
    }
    return { cappedBets, cappedInfo };
}

// Rozdělí sázky na Hlavní bank a Boční banky (jako v pokeru)
export function computeFarkleSidePots(betsMap, activePlayerUids = null) {
    const entries = Object.entries(betsMap || {})
        .map(([uid, amount]) => ({ uid, amount: Math.max(0, Math.floor(Number(amount) || 0)) }))
        .filter(e => e.amount > 0);

    if (entries.length === 0) return [];

    const activeSet = Array.isArray(activePlayerUids) ? new Set(activePlayerUids) : null;
    const levels = [...new Set(entries.map(e => e.amount))].sort((a, b) => a - b);
    const pots = [];
    let prevLevel = 0;

    for (const level of levels) {
        const delta = level - prevLevel;
        if (delta <= 0) continue;
        const contributors = entries.filter(e => e.amount >= level);
        const amount = delta * contributors.length;
        const eligibleUids = contributors
            .map(e => e.uid)
            .filter(uid => !activeSet || activeSet.has(uid));

        pots.push({
            amount,
            level,
            label: pots.length === 0 ? 'Hlavní bank' : `Boční bank ${pots.length}`,
            eligibleUids
        });
        prevLevel = level;
    }

    return pots;
}

// Atomické spuštění Farkle uvnitř existující Firestore transakce (všechna čtení před zápisy)
async function tryStartFarkleInTx(tx, ref, latest, prefetchedSnaps = {}) {
    const seated = latest.players || [];
    const profileSnaps = await Promise.all(
        seated.map(p => prefetchedSnaps[p.uid] ? Promise.resolve(prefetchedSnaps[p.uid]) : tx.get(userDoc(p.uid)))
    );

    const eligiblePlayers = [];
    const movedToSpec = [...(latest.spectators || [])];
    const chat = [...(latest.chat || []).slice(-34)];
    const playerBets = { ...(latest.playerBets || {}) };
    const requestedBets = {};

    seated.forEach((p, idx) => {
        const uSnap = profileSnaps[idx];
        const uData = uSnap.exists() ? uSnap.data() : null;
        const credits = uData?.credits || 0;

        if (uData && !uData.banned && credits >= 2) {
            const rawBet = normalizeFarkleBet(playerBets[p.uid] ?? 2);
            const adjustedBet = getPlannedFarkleBet(rawBet, credits);
            if (adjustedBet < rawBet) {
                chat.push({
                    sender: 'Systém',
                    text: `${uData.nickname || p.nickname} má jen ${credits} 🪙 — sázka upravena z ${rawBet} na ${adjustedBet} 🪙.`,
                    time: Date.now(),
                    system: true
                });
            }
            requestedBets[p.uid] = adjustedBet;
            eligiblePlayers.push({
                uid: p.uid,
                nickname: uData.nickname || p.nickname,
                avatar: uData.avatar || p.avatar || '😎',
                currentCredits: credits,
                gamesPlayed: uData.gamesPlayed || 0
            });
        } else {
            delete playerBets[p.uid];
            movedToSpec.push({ uid: p.uid, nickname: p.nickname, avatar: p.avatar });
            chat.push({
                sender: 'Systém',
                text: `${p.nickname} nemá ani 2 🪙 a přesouvá se mezi diváky.`,
                time: Date.now(),
                system: true
            });
        }
    });

    if (eligiblePlayers.length < 2) {
        const cleanPlayers = eligiblePlayers.map(({ uid, nickname, avatar }) => ({ uid, nickname, avatar }));
        const eligibleUidSet = new Set(cleanPlayers.map(p => p.uid));
        const nextReady = (latest.readyUids || []).filter(uid => eligibleUidSet.has(uid));
        tx.update(ref, {
            players: cleanPlayers,
            spectators: movedToSpec,
            hostUid: cleanPlayers[0]?.uid || null,
            playerBets,
            readyUids: nextReady,
            chat
        });
        return {
            started: false,
            errorToast: "Ke spuštění hry musí mít alespoň 2 hráči minimálně 2 kredity!"
        };
    }

    const { cappedBets, cappedInfo } = applyFarkleBetCap(requestedBets);
    cappedInfo.forEach(ci => {
        const p = eligiblePlayers.find(x => x.uid === ci.uid);
        chat.push({
            sender: 'Systém',
            text: `Sázka hráče ${p?.nickname || 'Hráč'} (${ci.requested} 🪙) dorovnána na krytých ${ci.effective} 🪙 (přeplatek ${ci.excess} 🪙 neodečten).`,
            time: Date.now(),
            system: true
        });
    });

    // Odečteme každému hráči jen jeho skutečnou (krytou) sázku
    for (const p of eligiblePlayers) {
        const effBet = cappedBets[p.uid] || 0;
        tx.update(userDoc(p.uid), {
            credits: p.currentCredits - effBet,
            gamesPlayed: p.gamesPlayed + 1
        });
    }

    const pots = computeFarkleSidePots(cappedBets);
    const pot = pots.reduce((sum, pt) => sum + pt.amount, 0);
    const cleanPlayers = eligiblePlayers.map(({ uid, nickname, avatar }) => ({ uid, nickname, avatar }));
    const scores = {};
    cleanPlayers.forEach(p => { scores[p.uid] = 0; });

    const potSummary = pots.map(pt => `${pt.label}: ${pt.amount} 🪙`).join(', ');
    chat.push({
        sender: 'Systém',
        text: `Farkle začal (cíl ${FARKLE_TARGET} bodů)! Celkem v banku: ${pot} 🪙 (${potSummary}).`,
        time: Date.now(),
        system: true
    });

    const gameState = {
        phase: 'roll',
        targetScore: FARKLE_TARGET,
        bets: cappedBets,
        pots,
        roundNumber: 1,
        activePlayerUid: cleanPlayers[0].uid,
        scores,
        playedThisRound: [],
        finalRoundActive: false,
        finalStarterUid: null,

        turnTempScore: 0,
        dice: [],
        keptDice: [],
        selectedDiceIds: [],
        rollNumber: 0,
        isBust: false,
        bustMessage: '',
        hotDiceBanner: false,
        lastTurnSummary: '',

        tiebreakParticipants: [],
        tiebreakLevel: 0,
        tiebreakRolls: {},
        tiebreakRoundScores: {},
        tiebreakHistory: [],

        finalRanking: [],
        potResults: [],
        winnerUids: [],
        summaryText: ''
    };

    tx.update(ref, {
        status: 'playing',
        pot,
        players: cleanPlayers,
        spectators: movedToSpec,
        hostUid: cleanPlayers.some(p => p.uid === latest.hostUid) ? latest.hostUid : cleanPlayers[0].uid,
        playerBets,
        readyUids: [],
        gameState,
        chat
    });

    return { started: true };
}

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

    // Pro Farkle mimo probíhající hru použijeme transakci kvůli čištění připravenosti a případnému auto-startu
    if (tableId === 'table_kostky') {
        const preSnap = await readRoom(tableId);
        if (!preSnap) return;
        if (preSnap.status !== 'playing') {
            await runTransaction(db, async (tx) => {
                const ref = roomDoc(tableId);
                const snap = await tx.get(ref);
                if (!snap.exists()) return;
                const latest = snap.data();
                if (latest.status === 'playing') return;

                const wasPlayer = (latest.players || []).some(p => p.uid === targetUid);
                const wasSpec = (latest.spectators || []).some(s => s.uid === targetUid);
                if (!wasPlayer && !wasSpec) return;

                const removedEntry = (latest.players || []).find(p => p.uid === targetUid)
                    || (latest.spectators || []).find(s => s.uid === targetUid);

                const players = (latest.players || []).filter(p => p.uid !== targetUid);
                const spectators = (latest.spectators || []).filter(s => s.uid !== targetUid);
                const newHost = players.length > 0
                    ? (players.some(p => p.uid === latest.hostUid) ? latest.hostUid : players[0].uid)
                    : null;

                const validUidSet = new Set(players.map(p => p.uid));
                const nextPlayerBets = { ...(latest.playerBets || {}) };
                delete nextPlayerBets[targetUid];
                const nextReady = (latest.readyUids || []).filter(uid => validUidSet.has(uid));

                const chat = [...(latest.chat || []).slice(-38), {
                    sender: 'Systém',
                    text: reasonMessage || `${removedEntry?.nickname || 'Hráč'} opustil místnost.`,
                    time: Date.now(),
                    system: true
                }];

                if (players.length === 0) {
                    tx.update(ref, {
                        players: [],
                        spectators,
                        hostUid: null,
                        status: 'waiting',
                        pot: 0,
                        gameState: null,
                        playerBets: {},
                        readyUids: [],
                        chat
                    });
                    return;
                }

                const allRemainingReady = latest.status === 'waiting'
                    && wasPlayer
                    && players.length >= 2
                    && players.every(p => nextReady.includes(p.uid));

                if (allRemainingReady) {
                    await tryStartFarkleInTx(tx, ref, {
                        ...latest,
                        players,
                        spectators,
                        hostUid: newHost,
                        playerBets: nextPlayerBets,
                        readyUids: nextReady,
                        chat
                    });
                    return;
                }

                tx.update(ref, {
                    players,
                    spectators,
                    hostUid: newHost,
                    playerBets: nextPlayerBets,
                    readyUids: nextReady,
                    chat
                });
            });
            return;
        }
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

    if (room.gameType === 'kostky') {
        const validUidSet = new Set(players.map(p => p.uid));
        const nextPlayerBets = { ...(room.playerBets || {}) };
        delete nextPlayerBets[targetUid];
        updatePayload.playerBets = nextPlayerBets;
        updatePayload.readyUids = (room.readyUids || []).filter(uid => validUidSet.has(uid));
    }

    if (players.length === 0) {
        updatePayload.status = 'waiting';
        updatePayload.pot = 0;
        updatePayload.gameState = null;
        if (room.gameType === 'kostky') {
            updatePayload.playerBets = {};
            updatePayload.readyUids = [];
        }
    } else if (room.status === 'playing' && wasPlayer) {
        if (players.length === 1) {
            const survivor = players[0];
            const pot = room.pot || 0;
            const survivorData = await readUser(survivor.uid);
            if (survivorData && pot > 0) {
                await writeUserUpdate(survivor.uid, {
                    credits: (survivorData.credits || 0) + pot,
                    wins: (survivorData.wins || 0) + 1
                });
            }
            const summaryText = `🏆 ${survivor.nickname} vyhrává celý bank ${pot} 🪙 (zůstal u stolu poslední)!`;
            updatePayload.status = 'round_end';
            if (room.gameType === 'kostky') {
                const prevGs = room.gameState || {};
                const survivorBet = prevGs.bets?.[survivor.uid] || 0;
                updatePayload.gameState = {
                    ...prevGs,
                    ...createFarkleRoundEndMeta(),
                    phase: 'round_end',
                    activePlayerUid: null,
                    winnerUids: [survivor.uid],
                    finalRanking: [{
                        uid: survivor.uid,
                        nickname: survivor.nickname,
                        avatar: survivor.avatar || '😎',
                        score: prevGs.scores?.[survivor.uid] || 0,
                        tiebreakScore: null,
                        reachedTarget: (prevGs.scores?.[survivor.uid] || 0) >= (prevGs.targetScore || FARKLE_TARGET),
                        rank: 1,
                        bet: survivorBet,
                        won: pot
                    }],
                    potResults: pot > 0 ? [{
                        label: 'Celý bank (soupeři odešli)',
                        amount: pot,
                        eligibleUids: [survivor.uid],
                        winnerUids: [survivor.uid],
                        shares: [{ uid: survivor.uid, amount: pot }]
                    }] : [],
                    summaryText,
                    lastTurnSummary: `${survivor.nickname} bere celý bank.`
                };
            } else {
                updatePayload.gameState = {
                    ...(room.gameState || {}),
                    activePlayerUid: null,
                    summaryText,
                    lastRevealMessage: `${survivor.nickname} bere celý bank.`
                };
            }
        } else {
            const gs = room.gameState || {};
            if (room.gameType === 'kostky') {
                const farkleLeave = await handleFarklePlayerLeft(room, targetUid, players, chat);
                updatePayload.status = farkleLeave.status;
                updatePayload.gameState = farkleLeave.gameState;
                updatePayload.chat = farkleLeave.chat;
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

        // Atomické připojení pro Farkle (bezpečné při současném auto-startu přes Připraven)
        if (tableId === 'table_kostky') {
            let joinedWhilePlaying = false;
            let joinedWithoutCredits = false;
            let tableLoaded = false;

            await runTransaction(db, async (tx) => {
                const ref = roomDoc(tableId);
                const snap = await tx.get(ref);
                if (!snap.exists()) return;
                tableLoaded = true;
                const room = snap.data();

                const myUid = state.currentUser.uid;
                let players = (room.players || []).filter(p => p.uid !== myUid);
                let spectators = (room.spectators || []).filter(s => s.uid !== myUid);

                const isPlaying = room.status === 'playing';
                const canAfford = (state.userProfile.credits || 0) >= 2;
                const hasSeat = players.length < 6;
                const joinAsPlayer = !isPlaying && canAfford && hasSeat;

                joinedWhilePlaying = isPlaying;
                joinedWithoutCredits = !isPlaying && !canAfford;

                const entry = {
                    uid: myUid,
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

                const nextPlayerBets = { ...(room.playerBets || {}) };
                if (joinAsPlayer) {
                    const existing = nextPlayerBets[myUid];
                    nextPlayerBets[myUid] = getPlannedFarkleBet(existing ?? 2, state.userProfile.credits || 0) || 2;
                } else {
                    delete nextPlayerBets[myUid];
                }

                const validUidSet = new Set(players.map(p => p.uid));
                const nextReady = (room.readyUids || []).filter(uid => uid !== myUid && validUidSet.has(uid));

                tx.update(ref, {
                    players,
                    spectators,
                    hostUid: newHost,
                    playerBets: nextPlayerBets,
                    readyUids: nextReady,
                    chat
                });
            });

            if (!tableLoaded) {
                showToast("Stůl se nepodařilo načíst.", "error");
                return;
            }
            if (joinedWhilePlaying) {
                showToast("Hra právě probíhá — vstoupil jsi jako divák.", "gold");
            } else if (joinedWithoutCredits) {
                showToast("Nemáš dost kreditů na sázku — sleduješ jako divák.", "info");
            }

            openRoomView(tableId);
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
        const minBet = room.bet || 2;
        const canAfford = (state.userProfile.credits || 0) >= minBet;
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
    const isFarkle = room.gameType === 'kostky';
    const minBet = isFarkle ? 2 : (room.bet || 2);
    if ((state.userProfile.credits || 0) < minBet) {
        showToast(`Nemáš dost kreditů (${minBet} 🪙). Počkej do dalšího dne na +10 kreditů.`, "error");
        return;
    }
    if ((room.players || []).length >= 6) {
        showToast("U stolu je momentálně plno (6/6).", "error");
        return;
    }

    state.isActionLocked = true;
    try {
        if (isFarkle) {
            const tableId = state.currentRoomId;
            const myUid = state.currentUser.uid;
            let errorToast = null;

            await runTransaction(db, async (tx) => {
                const ref = roomDoc(tableId);
                const snap = await tx.get(ref);
                if (!snap.exists()) return;
                const latest = snap.data();
                if (latest.status === 'playing') {
                    errorToast = "Hra právě začala. Počkej na konec kola.";
                    return;
                }
                const players = (latest.players || []).filter(p => p.uid !== myUid);
                if (players.length >= 6) {
                    errorToast = "U stolu je momentálně plno (6/6).";
                    return;
                }
                const spectators = (latest.spectators || []).filter(s => s.uid !== myUid);
                players.push({
                    uid: myUid,
                    nickname: state.userProfile.nickname,
                    avatar: state.userProfile.avatar || '😎'
                });
                const newHost = players.some(p => p.uid === latest.hostUid) ? latest.hostUid : players[0].uid;
                const chat = [...(latest.chat || []).slice(-39), {
                    sender: 'Systém',
                    text: `${state.userProfile.nickname} si přisedl ke stolu.`,
                    time: Date.now(),
                    system: true
                }];
                const validUidSet = new Set(players.map(p => p.uid));
                const nextReady = (latest.readyUids || []).filter(uid => uid !== myUid && validUidSet.has(uid));

                tx.update(ref, {
                    players,
                    spectators,
                    hostUid: newHost,
                    playerBets: {
                        ...(latest.playerBets || {}),
                        [myUid]: getPlannedFarkleBet(latest.playerBets?.[myUid] ?? 2, state.userProfile.credits || 0) || 2
                    },
                    readyUids: nextReady,
                    chat
                });
            });

            if (errorToast) showToast(errorToast, "error");
            return;
        }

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
        if (room.gameType === 'kostky') {
            const tableId = state.currentRoomId;
            const myUid = state.currentUser.uid;
            let errorToast = null;

            await runTransaction(db, async (tx) => {
                const ref = roomDoc(tableId);
                const snap = await tx.get(ref);
                if (!snap.exists()) return;
                const latest = snap.data();
                if (latest.status === 'playing') return;

                const players = (latest.players || []).filter(p => p.uid !== myUid);
                const spectators = (latest.spectators || []).filter(s => s.uid !== myUid);
                spectators.push({
                    uid: myUid,
                    nickname: state.userProfile.nickname,
                    avatar: state.userProfile.avatar || '😎'
                });
                const newHost = players.length > 0
                    ? (players.some(p => p.uid === latest.hostUid) ? latest.hostUid : players[0].uid)
                    : null;
                const chat = [...(latest.chat || []).slice(-39), {
                    sender: 'Systém',
                    text: `${state.userProfile.nickname} odstoupil mezi diváky.`,
                    time: Date.now(),
                    system: true
                }];
                const nextPlayerBets = { ...(latest.playerBets || {}) };
                delete nextPlayerBets[myUid];
                const validUidSet = new Set(players.map(p => p.uid));
                const nextReady = (latest.readyUids || []).filter(uid => uid !== myUid && validUidSet.has(uid));

                if (players.length === 0) {
                    tx.update(ref, {
                        players: [],
                        spectators,
                        hostUid: null,
                        status: 'waiting',
                        pot: 0,
                        gameState: null,
                        playerBets: {},
                        readyUids: [],
                        chat
                    });
                    return;
                }

                const allRemainingReady = latest.status === 'waiting'
                    && players.length >= 2
                    && players.every(p => nextReady.includes(p.uid));

                if (allRemainingReady) {
                    const res = await tryStartFarkleInTx(tx, ref, {
                        ...latest,
                        players,
                        spectators,
                        hostUid: newHost,
                        playerBets: nextPlayerBets,
                        readyUids: nextReady,
                        chat
                    });
                    if (!res.started && res.errorToast) errorToast = res.errorToast;
                    return;
                }

                tx.update(ref, {
                    players,
                    spectators,
                    hostUid: newHost,
                    playerBets: nextPlayerBets,
                    readyUids: nextReady,
                    chat
                });
            });

            if (errorToast) showToast(errorToast, "error");
            return;
        }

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
    if (room.gameType === 'kostky') return;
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

// Individuální volba sázky ve Farkle (2, 5, 10 nebo 20)
export async function changePlayerBet(newBet) {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || !state.userProfile || state.isActionLocked) return;
    const room = state.currentRoomData;
    if (room.gameType !== 'kostky' || room.status !== 'waiting') return;

    const isPlayer = (room.players || []).some(p => p.uid === state.currentUser.uid);
    if (!isPlayer) return;

    const val = normalizeFarkleBet(newBet);
    if ((state.userProfile.credits || 0) < val) {
        showToast(`Nemáš dost kreditů na sázku ${val} 🪙.`, "error");
        return;
    }

    state.isActionLocked = true;
    try {
        const tableId = state.currentRoomId;
        const myUid = state.currentUser.uid;
        let didCancelReady = false;

        await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const latest = snap.data();
            if (latest.status !== 'waiting') return;
            const players = latest.players || [];
            if (!players.some(p => p.uid === myUid)) return;

            const validUidSet = new Set(players.map(p => p.uid));
            const currentReady = (latest.readyUids || []).filter(uid => validUidSet.has(uid));
            didCancelReady = currentReady.includes(myUid);

            tx.update(ref, {
                playerBets: {
                    ...(latest.playerBets || {}),
                    [myUid]: val
                },
                readyUids: currentReady.filter(uid => uid !== myUid)
            });
        });

        if (didCancelReady) {
            showToast("Změnil jsi sázku — potvrď znovu Připraven.", "info");
        }
    } catch (err) {
        console.error("Chyba změny vlastní sázky:", err);
        showToast("Nepodařilo se uložit sázku.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.changePlayerBet = changePlayerBet;

// Přepnutí stavu Připraven / Zrušit ve Farkle — když jsou připraveni všichni (>= 2), hra automaticky začne
export async function toggleFarkleReady() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || !state.userProfile || state.isActionLocked) return;
    const room = state.currentRoomData;
    if (room.gameType !== 'kostky' || room.status !== 'waiting') return;

    const myUid = state.currentUser.uid;
    if (!(room.players || []).some(p => p.uid === myUid)) return;

    state.isActionLocked = true;
    try {
        const tableId = state.currentRoomId;
        let errorToast = null;

        await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const latest = snap.data();
            if (latest.gameType !== 'kostky' || latest.status !== 'waiting') return;

            const players = latest.players || [];
            if (!players.some(p => p.uid === myUid)) return;

            const validUidSet = new Set(players.map(p => p.uid));
            const currentReady = (latest.readyUids || []).filter(uid => validUidSet.has(uid));

            if (currentReady.includes(myUid)) {
                tx.update(ref, {
                    readyUids: currentReady.filter(uid => uid !== myUid)
                });
                return;
            }

            const mySnap = await tx.get(userDoc(myUid));
            const myCredits = mySnap.exists() ? (mySnap.data()?.credits || 0) : 0;
            if (myCredits < 2) {
                errorToast = "Nemáš alespoň 2 kredity pro vstup do hry.";
                return;
            }

            const nextReady = [...new Set([...currentReady, myUid])];
            const allReady = players.length >= 2 && players.every(p => nextReady.includes(p.uid));

            if (!allReady) {
                tx.update(ref, { readyUids: nextReady });
                return;
            }

            const res = await tryStartFarkleInTx(
                tx,
                ref,
                { ...latest, readyUids: nextReady },
                { [myUid]: mySnap }
            );
            if (!res.started && res.errorToast) {
                errorToast = res.errorToast;
            }
        });

        if (errorToast) showToast(errorToast, "error");
    } catch (err) {
        console.error("Chyba připravenosti Farkle:", err);
        showToast("Nepodařilo se změnit připravenost.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.toggleFarkleReady = toggleFarkleReady;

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
    clearFarkleRoundEndTimer();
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

    const isFarkle = room.gameType === 'kostky';
    const isPlayer = (room.players || []).some(p => p.uid === state.currentUser.uid);
    const isHost = room.hostUid === state.currentUser.uid && isPlayer;
    const isPlaying = room.status === 'playing';
    const minBet = isFarkle ? 2 : (room.bet || 2);
    const canAfford = (state.userProfile?.credits || 0) >= minBet;
    const gs = room.gameState || {};

    document.getElementById('room-title').textContent = isFarkle ? 'Farkle' : room.name;
    document.getElementById('room-game-badge').textContent = isFarkle ? '🎲 Farkle' : '🃏 Macháček';
    if (isFarkle) {
        const myEffective = gs.bets?.[state.currentUser.uid];
        document.getElementById('room-bet-display').textContent =
            (isPlaying && isPlayer && myEffective) ? String(myEffective) : 'každý 2–20';
    } else {
        document.getElementById('room-bet-display').textContent = room.bet;
    }
    document.getElementById('room-pot-display').textContent = room.pot || 0;
    document.getElementById('room-my-role').textContent = isPlayer
        ? (!isFarkle && isHost ? 'Hráč (Správce stolu)' : 'Hráč')
        : '👀 Divák';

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
    const validUidSet = new Set(players.map(p => p.uid));
    const readySet = new Set((room.readyUids || []).filter(uid => validUidSet.has(uid)));

    document.getElementById('room-players-count').textContent = players.length;
    const playersList = document.getElementById('room-players-list');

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
            const crown = (!isFarkle && room.hostUid === p.uid) ? '<span title="Správce stolu" class="text-amber-400 text-xs">👑</span>' : '';
            const kickBtn = state.isAdmin && p.uid !== state.currentUser.uid
                ? `<button onclick="adminKickFromTable('${room.id}', '${p.uid}')" title="Vyhodit hráče ze stolu" class="px-1.5 py-0.5 rounded bg-rose-950 hover:bg-rose-800 text-rose-300 text-[11px] font-bold transition">👢</button>`
                : '';

            let betBadge = '';
            let readyBadge = '';
            if (isFarkle) {
                const rawBet = normalizeFarkleBet(room.playerBets?.[p.uid] ?? 2);
                const shownBet = isPlaying
                    ? (gs.bets?.[p.uid] ?? rawBet)
                    : (liveUser ? (getPlannedFarkleBet(rawBet, liveUser.credits) || rawBet) : rawBet);
                betBadge = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-200 font-bold" title="${isPlaying ? 'Aktuální sázka v banku' : 'Zvolená sázka'}">Sázka ${shownBet}</span>`;
                if (room.status === 'waiting') {
                    readyBadge = readySet.has(p.uid)
                        ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 font-bold">✓ Připraven</span>`
                        : `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-400 font-semibold">Čeká</span>`;
                }
            }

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
                    <div class="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                        ${readyBadge}
                        ${betBadge}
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

    if (isFarkle) {
        renderKostkyTable(room, isPlayer, isHost);
    } else {
        renderMachacekTable(room, isPlayer, isHost);
    }
}

export function renderHostPreGameControls(room, isHost, buttonLabel) {
    const players = room.players || [];
    const count = players.length;

    // Pro Farkle si volí vlastní sázku i připravenost KAŽDÝ sedící hráč (bez správce stolu)
    if (room.gameType === 'kostky') {
        const myUid = state.currentUser?.uid;
        const isPlayer = Boolean(myUid && players.some(p => p.uid === myUid));
        const myCredits = state.userProfile?.credits || 0;
        const myRawBet = normalizeFarkleBet(room.playerBets?.[myUid] ?? 2);
        const myPlannedBet = getPlannedFarkleBet(myRawBet, myCredits);

        const validUidSet = new Set(players.map(p => p.uid));
        const readyUids = (room.readyUids || []).filter(uid => validUidSet.has(uid));
        const readyCount = readyUids.length;
        const isMeReady = Boolean(myUid && readyUids.includes(myUid));

        let betSelectorHtml = '';
        if (isPlayer) {
            const buttons = FARKLE_BETS.map(val => {
                const affordable = myCredits >= val;
                const active = myRawBet === val;
                return `
                    <button onclick="changePlayerBet(${val})" ${!affordable ? 'disabled' : ''}
                        class="px-3.5 py-1.5 rounded-lg text-xs font-bold border transition ${active
                            ? 'border-amber-400 bg-amber-500/25 text-amber-300 shadow'
                            : affordable
                                ? 'border-white/15 bg-black/30 text-slate-200 hover:border-amber-400/60'
                                : 'border-white/5 bg-black/20 text-slate-500 cursor-not-allowed opacity-50'}">
                        ${val} 🪙
                    </button>
                `;
            }).join('');

            const lowCreditWarn = (myCredits >= 2 && myRawBet > myCredits)
                ? `<p class="text-[11px] text-rose-300">Máš jen ${myCredits} 🪙 — při startu se tvá sázka sníží na ${myPlannedBet} 🪙.</p>`
                : '';

            betSelectorHtml = `
                <div class="flex flex-col items-center gap-1.5">
                    <div class="flex items-center gap-2 flex-wrap justify-center">
                        <span class="text-xs text-emerald-200/90 font-semibold">Tvoje sázka:</span>
                        ${buttons}
                    </div>
                    ${lowCreditWarn}
                </div>
            `;
        }

        // Náhled hlavního a bočních banků před startem
        let potPreviewHtml = '';
        const plannedBetsMap = {};
        for (const p of players) {
            const pCredits = state.allUsersMap[p.uid]?.credits ?? 20;
            const pBet = getPlannedFarkleBet(room.playerBets?.[p.uid] ?? 2, pCredits);
            if (pBet >= 2) plannedBetsMap[p.uid] = pBet;
        }
        const eligibleCount = Object.keys(plannedBetsMap).length;
        if (eligibleCount >= 2) {
            const { cappedBets, cappedInfo } = applyFarkleBetCap(plannedBetsMap);
            const previewPots = computeFarkleSidePots(cappedBets);
            const totalPreview = previewPots.reduce((sum, pt) => sum + pt.amount, 0);
            const potChips = previewPots.map(pt => {
                const names = pt.eligibleUids
                    .map(uid => escapeHtml(state.allUsersMap[uid]?.nickname || players.find(p => p.uid === uid)?.nickname || 'Hráč'))
                    .join(', ');
                return `<span class="px-2 py-0.5 rounded-lg bg-black/40 border border-amber-500/30 text-[11px] text-amber-200">
                    <strong>${pt.label}:</strong> ${pt.amount} 🪙 <span class="text-slate-300">(${names})</span>
                </span>`;
            }).join('');

            const capNotice = cappedInfo.map(ci => {
                const nick = escapeHtml(state.allUsersMap[ci.uid]?.nickname || players.find(p => p.uid === ci.uid)?.nickname || 'Hráč');
                return `<p class="text-[11px] text-amber-200/85">ℹ️ ${nick} vsadil ${ci.requested} 🪙, ale nikdo nedorovnal — do hry půjde jen <strong>${ci.effective} 🪙</strong> (${ci.excess} 🪙 zůstává na účtu).</p>`;
            }).join('');

            potPreviewHtml = `
                <div class="bg-black/30 border border-white/10 rounded-xl px-3 py-2 flex flex-col items-center gap-1.5 max-w-xl w-full">
                    <div class="text-[11px] text-emerald-200/85 font-semibold">
                        Předpokládaný celkový bank: <strong class="text-amber-300">${totalPreview} 🪙</strong>
                    </div>
                    <div class="flex flex-wrap items-center justify-center gap-1.5">${potChips}</div>
                    ${capNotice}
                </div>
            `;
        }

        const readyCounterHtml = `
            <p class="text-xs text-emerald-200/85 font-semibold">
                Připraveno: <strong class="text-amber-300">${readyCount}/${count}</strong> hráčů
                ${count < 2 ? ' <span class="text-slate-300 font-normal">(pro start jsou potřeba alespoň 2 hráči)</span>' : ''}
            </p>
        `;

        let readyBtnHtml = '';
        if (isPlayer) {
            if (myCredits < 2 && !isMeReady) {
                readyBtnHtml = `
                    <button disabled
                        class="px-6 py-3 rounded-2xl font-extrabold text-base bg-slate-700 text-slate-400 cursor-not-allowed">
                        🔒 Nemáš alespoň 2 🪙
                    </button>
                `;
            } else if (isMeReady) {
                readyBtnHtml = `
                    <button onclick="toggleFarkleReady()"
                        class="px-7 py-3 rounded-2xl font-extrabold text-base border-2 border-emerald-400 bg-emerald-500/25 hover:bg-rose-950/60 hover:border-rose-400 text-emerald-200 hover:text-rose-200 shadow-xl transition active:scale-95">
                        ✓ Připraven (kliknutím zrušit)
                    </button>
                `;
            } else {
                readyBtnHtml = `
                    <button onclick="toggleFarkleReady()"
                        class="px-8 py-3 rounded-2xl font-extrabold text-base shadow-xl transition bg-gradient-to-r from-emerald-500 to-green-400 hover:from-emerald-400 hover:to-green-300 text-slate-950 active:scale-95">
                        ✅ Připraven
                    </button>
                `;
            }
        } else {
            readyBtnHtml = `<p class="text-xs text-emerald-200/75">Čeká se, až budou všichni hráči připraveni...</p>`;
        }

        return `
            <div class="flex flex-col items-center gap-3 w-full">
                ${betSelectorHtml}
                ${potPreviewHtml}
                ${readyCounterHtml}
                ${readyBtnHtml}
            </div>
        `;
    }

    // Standardní kontrolky pro Macháčka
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
    if (room.gameType === 'kostky') return;
    if (room.hostUid !== state.currentUser.uid || room.status === 'playing') return;

    state.isActionLocked = true;
    try {
        // Standardní start pro Macháčka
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

        const gameState = {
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
