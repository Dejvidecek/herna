import { db, runTransaction, roomDoc, userDoc } from './firebase.js';
import {
    state,
    createDefaultSlotState,
    normalizeSlotBet,
    serializeSlotGrid
} from './state.js';
import { removePlayerFromTableById } from './room.js';

export const HEARTBEAT_INTERVAL_MS = 15000;
export const AUTOMAT_HIDDEN_LEAVE_MS = 25000;
export const AUTOMAT_STALE_MS = 55000;
export const TABLE_HIDDEN_LEAVE_MS = 90000;
export const TABLE_STALE_MS = 120000;

let heartbeatTimer = null;
let hiddenLeaveTimer = null;
let activePresenceRoomId = null;
let listenersBound = false;
let lastPingAt = 0;

// Map pro detekci neaktivity bez závislosti na rozdílu hodin mezi telefony
const observedBeats = new Map();
const evictionsInFlight = new Set();

function isUserSeatedInRoom(room, uid) {
    if (!room || !uid) return false;
    return (Array.isArray(room.players) && room.players.some(p => p?.uid === uid));
}

function getStaleTimeoutMs(roomId) {
    return roomId === 'table_automat' ? AUTOMAT_STALE_MS : TABLE_STALE_MS;
}

function getHiddenGraceMs(roomId) {
    return roomId === 'table_automat' ? AUTOMAT_HIDDEN_LEAVE_MS : TABLE_HIDDEN_LEAVE_MS;
}

export async function pingPresenceHeartbeat(roomId) {
    const myUid = state.currentUser?.uid;
    if (!roomId || !myUid || document.visibilityState === 'hidden') return;
    if (Date.now() - lastPingAt < 4000) return;
    lastPingAt = Date.now();

    try {
        await runTransaction(db, async (tx) => {
            const ref = roomDoc(roomId);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const room = snap.data();
            if (!isUserSeatedInRoom(room, myUid)) return;

            const nextBeats = { ...(room.seatHeartbeats && typeof room.seatHeartbeats === 'object' ? room.seatHeartbeats : {}) };
            nextBeats[myUid] = Date.now();
            tx.update(ref, { seatHeartbeats: nextBeats });
        });
    } catch (_) {
        // Síťová chyba — další pokus proběhne v dalším intervalu
    }
}

function clearHiddenLeaveTimer() {
    if (hiddenLeaveTimer) {
        clearTimeout(hiddenLeaveTimer);
        hiddenLeaveTimer = null;
    }
}

export function startPresenceHeartbeat(roomId) {
    initPresenceListeners();
    if (!roomId || !state.currentUser?.uid) return;
    if (activePresenceRoomId === roomId) return;

    stopPresenceHeartbeat();
    activePresenceRoomId = roomId;
    if (document.visibilityState === 'hidden') return;

    lastPingAt = 0;
    pingPresenceHeartbeat(roomId);
    heartbeatTimer = setInterval(() => {
        if (activePresenceRoomId) pingPresenceHeartbeat(activePresenceRoomId);
    }, HEARTBEAT_INTERVAL_MS);
}

export function stopPresenceHeartbeat() {
    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
    clearHiddenLeaveTimer();
    activePresenceRoomId = null;
}

function performBestEffortLeave(reason = 'odešel z prohlížeče.') {
    const roomId = activePresenceRoomId || state.currentRoomId;
    const myUid = state.currentUser?.uid;
    if (!roomId || !myUid) return;
    const room = state.currentRoomData;
    if (!isUserSeatedInRoom(room, myUid)) return;

    const myNick = state.userProfile?.nickname || 'Hráč';
    stopPresenceHeartbeat();
    removePlayerFromTableById(roomId, myUid, `${myNick} ${reason}`).catch(() => {});
}

export function initPresenceListeners() {
    if (listenersBound) return;
    listenersBound = true;

    document.addEventListener('visibilitychange', () => {
        if (!activePresenceRoomId || !state.currentUser) return;

        if (document.visibilityState === 'hidden') {
            if (heartbeatTimer) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = null;
            }
            clearHiddenLeaveTimer();
            const graceMs = getHiddenGraceMs(activePresenceRoomId);
            hiddenLeaveTimer = setTimeout(() => {
                if (document.visibilityState === 'hidden' && activePresenceRoomId) {
                    performBestEffortLeave('byl odpojen pro neaktivitu (odešel z aplikace).');
                }
            }, graceMs);
        } else {
            clearHiddenLeaveTimer();
            lastPingAt = 0;
            pingPresenceHeartbeat(activePresenceRoomId);
            if (!heartbeatTimer) {
                heartbeatTimer = setInterval(() => {
                    if (activePresenceRoomId) pingPresenceHeartbeat(activePresenceRoomId);
                }, HEARTBEAT_INTERVAL_MS);
            }
        }
    });

    // Best-effort odchod při zavření karty nebo přechodu na jinou stránku
    window.addEventListener('pagehide', () => {
        if (activePresenceRoomId && state.currentUser) {
            performBestEffortLeave('zavřel stránku.');
        }
    });
}

// Volá se po každém snapshotu aktivní místnosti nebo automatu
export function syncPresenceForRoom(roomId, roomData) {
    initPresenceListeners();
    const myUid = state.currentUser?.uid;

    if (!roomId || !myUid || !isUserSeatedInRoom(roomData, myUid)) {
        if (activePresenceRoomId === roomId || !roomId) {
            stopPresenceHeartbeat();
        }
        return;
    }

    if (activePresenceRoomId !== roomId) {
        stopPresenceHeartbeat();
        activePresenceRoomId = roomId;
        lastPingAt = 0;
        if (document.visibilityState !== 'hidden') {
            pingPresenceHeartbeat(roomId);
            heartbeatTimer = setInterval(() => {
                if (activePresenceRoomId) pingPresenceHeartbeat(activePresenceRoomId);
            }, HEARTBEAT_INTERVAL_MS);
        }
    }
}

// Atomické uvolnění neaktivního automatu — ověří, že se heartbeat mezitím neaktualizoval, a vrátí nevyzvednutou výhru
async function evictStaleAutomatSeat(targetUid, expectedBeat) {
    const flightKey = `table_automat:${targetUid}`;
    if (evictionsInFlight.has(flightKey)) return;
    evictionsInFlight.add(flightKey);

    try {
        await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const room = snap.data();
            const players = Array.isArray(room.players) ? room.players : [];
            const seated = players.find(p => p?.uid === targetUid);
            if (!seated) return;

            const currentBeat = Number(room.seatHeartbeats?.[targetUid]) || 0;
            if (currentBeat !== (Number(expectedBeat) || 0)) {
                return; // Hráč se mezitím znovu ozval
            }

            const slot = room.slotState || createDefaultSlotState(normalizeSlotBet(room.bet));
            const uncollectedWin = Math.max(0, Number(slot.pendingWin) || 0);
            let nextTotalOut = Math.max(0, Number(room.totalOut) || 0);

            if (uncollectedWin > 0) {
                const uRef = userDoc(targetUid);
                const uSnap = await tx.get(uRef);
                if (uSnap.exists()) {
                    const uData = uSnap.data();
                    tx.update(uRef, {
                        credits: Math.max(0, Number(uData.credits) || 0) + uncollectedWin,
                        wins: (Number(uData.wins) || 0) + 1
                    });
                    nextTotalOut += uncollectedWin;
                }
            }

            const nextBeats = { ...(room.seatHeartbeats || {}) };
            delete nextBeats[targetUid];

            const baseChat = Array.isArray(room.chat) ? room.chat : [];
            const chat = [...baseChat.slice(-38), {
                sender: 'Systém',
                text: `${seated.nickname || 'Hráč'} byl uvolněn od automatu pro neaktivitu.${uncollectedWin > 0 ? ` Výhra ${uncollectedWin} 🪙 byla připsána na účet.` : ''}`,
                time: Date.now(),
                system: true
            }];

            tx.update(ref, {
                players: players.filter(p => p?.uid !== targetUid),
                hostUid: null,
                status: 'waiting',
                totalOut: nextTotalOut,
                seatHeartbeats: nextBeats,
                slotState: {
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
                },
                chat
            });
        });
    } catch (err) {
        console.error('Chyba uvolnění neaktivního automatu:', err);
    } finally {
        evictionsInFlight.delete(flightKey);
    }
}

async function evictStaleTableSeat(roomId, targetUid, expectedBeat, nickname) {
    const flightKey = `${roomId}:${targetUid}`;
    if (evictionsInFlight.has(flightKey)) return;
    evictionsInFlight.add(flightKey);

    try {
        // Ověříme uvnitř čerstvé kontroly, že heartbeat stále stojí
        let stillStale = false;
        await runTransaction(db, async (tx) => {
            const snap = await tx.get(roomDoc(roomId));
            if (!snap.exists()) return;
            const room = snap.data();
            if (!isUserSeatedInRoom(room, targetUid)) return;
            const currentBeat = Number(room.seatHeartbeats?.[targetUid]) || 0;
            if (currentBeat === (Number(expectedBeat) || 0)) {
                stillStale = true;
            }
        });
        if (!stillStale) return;

        await removePlayerFromTableById(
            roomId,
            targetUid,
            `${nickname || 'Hráč'} byl odpojen od stolu pro neaktivitu.`
        );
    } catch (err) {
        console.error(`Chyba uvolnění neaktivního hráče (${roomId}):`, err);
    } finally {
        evictionsInFlight.delete(flightKey);
    }
}

// Zkontroluje, jestli u stolu/automatu nesedí hráč, který už neposílá heartbeat
export function sweepStaleSeatsInRoom(room) {
    if (!room || !room.id || room.isConfig || !state.currentUser) return;
    const myUid = state.currentUser.uid;
    const players = Array.isArray(room.players) ? room.players : [];
    const timeoutMs = getStaleTimeoutMs(room.id);
    const now = Date.now();
    const beats = (room.seatHeartbeats && typeof room.seatHeartbeats === 'object') ? room.seatHeartbeats : {};
    const activeKeys = new Set();

    for (const p of players) {
        if (!p?.uid || p.uid === myUid) continue;
        const obsKey = `${room.id}:${p.uid}`;
        activeKeys.add(obsKey);

        const rawBeat = Number(beats[p.uid]) || 0;
        const prevObs = observedBeats.get(obsKey);

        if (!prevObs || prevObs.value !== rawBeat) {
            observedBeats.set(obsKey, { value: rawBeat, observedAt: now });
            // Pokud je razítko výrazně staré už při prvním načtení (hráč odešel dávno), uvolníme hned
            if (rawBeat > 0 && (now - rawBeat) >= Math.max(timeoutMs * 2, 180000)) {
                if (room.id === 'table_automat') {
                    evictStaleAutomatSeat(p.uid, rawBeat);
                } else {
                    evictStaleTableSeat(room.id, p.uid, rawBeat, p.nickname);
                }
            }
            continue;
        }

        const unchangedMs = now - prevObs.observedAt;
        if (unchangedMs >= timeoutMs) {
            if (room.id === 'table_automat') {
                evictStaleAutomatSeat(p.uid, rawBeat);
            } else {
                evictStaleTableSeat(room.id, p.uid, rawBeat, p.nickname);
            }
        }
    }

    // Úklid mapy pro hráče, kteří už u stolu nesedí
    for (const key of observedBeats.keys()) {
        if (key.startsWith(`${room.id}:`) && !activeKeys.has(key)) {
            observedBeats.delete(key);
        }
    }
}

export function sweepStaleSeatsInAllRooms(roomsMap) {
    if (!roomsMap || typeof roomsMap !== 'object') return;
    Object.values(roomsMap).forEach(room => sweepStaleSeatsInRoom(room));
}