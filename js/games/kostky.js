import { db, runTransaction, roomDoc, userDoc } from '../firebase.js';
import { state, FARKLE_TARGET } from '../state.js';
import { escapeHtml, escapeJsAttr, renderDiceSVG, getPlayerDiceSkin, showToast } from '../utils.js';
import { recordChallengeEvent, applyChallengeEventToUserData } from '../challenges.js';
import { finalizeDuelMatch } from '../duels.js';
import { getNameplateStyles, getEquippedAvatarEmoji, resolveUserCustomization } from '../catalog.js';


function diceSvgForUid(uid, value, animate = false, sizeClass = 'w-11 h-11 sm:w-14 sm:h-14') {
    const skin = getPlayerDiceSkin(uid, 'kostky');
    return renderDiceSVG(value, animate, sizeClass, skin);
}

import { renderHostPreGameControls } from '../room.js';

const MAX_TIEBREAK_ROUNDS = 5;
const FARKLE_ROUND_END_SECONDS = 10;
const FARKLE_BUST_AUTO_ADVANCE_MS = 2000;
const FARKLE_BUST_FALLBACK_EXTRA_MS = 1500;
const SELECTION_SYNC_DEBOUNCE_MS = 120;

// Lokální stav výběru kostek a sledování animací (rychlé klikání bez zpoždění sítě)
let localSelectionKey = '';
let localSelectedIds = new Set();
let lastAnimatedRollKey = '';
let lastTiebreakAnimLevel = null;
let animatedTiebreakRollKeys = new Set();
let lastRenderCtx = null;

// Synchronizace označených kostek do Firestore (aby je viděli ostatní hráči i diváci)
let selectionSyncTimer = null;
let selectionSyncInFlight = false;
let pendingSelectionSync = null;
let selectionSyncGen = 0;

// Lokální odpočet 10 sekund na konci hry před návratem na sázky a pravidla
let roundEndCountdownTimer = null;
let activeRoundEndKey = null;
let activeRoundEndDeadlineMs = 0;
let roundEndResetInFlightKey = null;

// Lokální odpočet 2 sekund při „nic nepadlo“ (automatické předání tahu bez tlačítka)
let bustAutoAdvanceTimer = null;
let bustRetryTimer = null;
let activeBustKey = null;
let activeBustDeadlineMs = 0;
let activeBustFallbackAtMs = 0;
let activeBustTriggered = false;
let bustAdvanceInFlightKey = null;

export function createFarkleRoundEndMeta() {
    const now = Date.now();
    return {
        roundEndId: `${now}_${Math.random().toString(36).slice(2, 8)}`,
        roundEndAt: now,
        returnToWaitingAt: now + FARKLE_ROUND_END_SECONDS * 1000
    };
}

function createFarkleBustMeta() {
    const now = Date.now();
    return {
        bustId: `${now}_${Math.random().toString(36).slice(2, 8)}`,
        bustAdvanceAt: now + FARKLE_BUST_AUTO_ADVANCE_MS
    };
}

function clearBustAutoAdvanceTimer() {
    if (bustAutoAdvanceTimer) {
        clearInterval(bustAutoAdvanceTimer);
        bustAutoAdvanceTimer = null;
    }
    if (bustRetryTimer) {
        clearTimeout(bustRetryTimer);
        bustRetryTimer = null;
    }
    activeBustKey = null;
    activeBustDeadlineMs = 0;
    activeBustFallbackAtMs = 0;
    activeBustTriggered = false;
}

function cancelSelectionSync() {
    selectionSyncGen++;
    if (selectionSyncTimer) {
        clearTimeout(selectionSyncTimer);
        selectionSyncTimer = null;
    }
    pendingSelectionSync = null;
}

function scheduleSelectionSync(room) {
    const gs = room?.gameState || {};
    const tableId = state.currentRoomId || room?.id || 'table_kostky';
    const myUid = state.currentUser?.uid;
    if (!myUid || room?.status !== 'playing' || gs.phase !== 'select' || gs.isBust || gs.activePlayerUid !== myUid) {
        return;
    }

    const validIds = new Set((gs.dice || []).map(d => d.id));
    pendingSelectionSync = {
        tableId,
        roundNumber: gs.roundNumber || 1,
        activePlayerUid: myUid,
        rollNumber: gs.rollNumber || 0,
        firstDieId: gs.dice?.[0]?.id || '',
        ids: [...localSelectedIds].filter(id => validIds.has(id))
    };

    if (selectionSyncTimer) clearTimeout(selectionSyncTimer);
    selectionSyncTimer = setTimeout(() => {
        selectionSyncTimer = null;
        flushSelectionSync();
    }, SELECTION_SYNC_DEBOUNCE_MS);
}

async function flushSelectionSync() {
    if (selectionSyncInFlight || !pendingSelectionSync) return;

    const payload = pendingSelectionSync;
    pendingSelectionSync = null;
    const myGen = selectionSyncGen;

    if (
        state.currentRoomId !== payload.tableId ||
        !state.currentUser ||
        state.currentUser.uid !== payload.activePlayerUid
    ) {
        return;
    }

    selectionSyncInFlight = true;
    try {
        await runTransaction(db, async (tx) => {
            if (myGen !== selectionSyncGen) return;

            const ref = roomDoc(payload.tableId);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            if (myGen !== selectionSyncGen) return;

            const latest = snap.data();
            const gs = latest.gameState || {};
            if (latest.status !== 'playing' || latest.gameType !== 'kostky') return;
            if (gs.phase !== 'select' || gs.isBust || gs.activePlayerUid !== payload.activePlayerUid) return;
            if ((gs.roundNumber || 1) !== payload.roundNumber) return;
            if ((gs.rollNumber || 0) !== payload.rollNumber) return;
            if ((gs.dice?.[0]?.id || '') !== payload.firstDieId) return;

            const validIdsSet = new Set((gs.dice || []).map(d => d.id));
            const nextIds = [...new Set(payload.ids.filter(id => validIdsSet.has(id)))];
            const prevSorted = [...new Set(Array.isArray(gs.selectedDiceIds) ? gs.selectedDiceIds : [])].sort().join('|');
            const nextSorted = [...nextIds].sort().join('|');
            if (prevSorted === nextSorted) return;

            tx.update(ref, {
                gameState: {
                    ...gs,
                    selectedDiceIds: nextIds
                }
            });
        });
    } catch (err) {
        console.error('Chyba synchronizace výběru kostek:', err);
    } finally {
        selectionSyncInFlight = false;
        if (pendingSelectionSync) {
            flushSelectionSync();
        }
    }
}

export function clearFarkleRoundEndTimer() {
    if (roundEndCountdownTimer) {
        clearInterval(roundEndCountdownTimer);
        roundEndCountdownTimer = null;
    }
    activeRoundEndKey = null;
    activeRoundEndDeadlineMs = 0;
    lastRenderCtx = null;
    clearBustAutoAdvanceTimer();
    cancelSelectionSync();
}

async function returnFarkleToWaiting(tableId, expectedRoundEndId) {
    const guardKey = expectedRoundEndId || 'legacy_end';
    if (roundEndResetInFlightKey === guardKey) return;
    roundEndResetInFlightKey = guardKey;

    try {
        await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const latest = snap.data();
            if (latest.gameType !== 'kostky' || latest.status !== 'round_end') return;
            if (expectedRoundEndId && latest.gameState?.roundEndId !== expectedRoundEndId) return;

            const validUidSet = new Set((latest.players || []).map(p => p.uid));
            const keptBets = {};
            for (const [uid, val] of Object.entries(latest.playerBets || {})) {
                if (validUidSet.has(uid)) keptBets[uid] = val;
            }

            tx.update(ref, {
                status: 'waiting',
                pot: 0,
                gameState: null,
                readyUids: [],
                playerBets: keptBets
            });
        });
    } catch (err) {
        console.error('Chyba návratu Farkle na sázky:', err);
        roundEndResetInFlightKey = null;
        if (state.currentRoomId === tableId && state.currentRoomData?.status === 'round_end') {
            setTimeout(() => {
                if (state.currentRoomId === tableId && state.currentRoomData?.status === 'round_end') {
                    returnFarkleToWaiting(tableId, expectedRoundEndId);
                }
            }, 1500);
        }
    }
}

function ensureRoundEndCountdown(room, gs) {
    const tableId = room.id || 'table_kostky';
    const expectedId = gs.roundEndId || null;
    const endKey = expectedId || String(gs.returnToWaitingAt || gs.roundEndAt || 'legacy_end');

    if (activeRoundEndKey !== endKey) {
        if (roundEndCountdownTimer) {
            clearInterval(roundEndCountdownTimer);
            roundEndCountdownTimer = null;
        }
        activeRoundEndKey = endKey;
        const rawRemaining = gs.returnToWaitingAt
            ? gs.returnToWaitingAt - Date.now()
            : FARKLE_ROUND_END_SECONDS * 1000;
        const clampedRemaining = Math.min(FARKLE_ROUND_END_SECONDS * 1000, Math.max(0, rawRemaining));
        activeRoundEndDeadlineMs = Date.now() + clampedRemaining;

        if (clampedRemaining <= 0) {
            returnFarkleToWaiting(tableId, expectedId);
            return;
        }

        roundEndCountdownTimer = setInterval(() => {
            if (state.currentRoomId !== tableId || state.currentRoomData?.status !== 'round_end') {
                if (roundEndCountdownTimer) {
                    clearInterval(roundEndCountdownTimer);
                    roundEndCountdownTimer = null;
                }
                activeRoundEndKey = null;
                activeRoundEndDeadlineMs = 0;
                return;
            }
            const remMs = Math.max(0, activeRoundEndDeadlineMs - Date.now());
            const remSec = Math.ceil(remMs / 1000);
            const pct = Math.max(0, Math.min(100, (remMs / (FARKLE_ROUND_END_SECONDS * 1000)) * 100));

            const countEl = document.getElementById('farkle-return-countdown');
            if (countEl) countEl.textContent = String(remSec);
            const progEl = document.getElementById('farkle-return-progress');
            if (progEl) progEl.style.width = `${pct}%`;

            if (remMs <= 0) {
                if (roundEndCountdownTimer) {
                    clearInterval(roundEndCountdownTimer);
                    roundEndCountdownTimer = null;
                }
                const statusBox = document.getElementById('farkle-return-countdown-text');
                if (statusBox) statusBox.textContent = 'Vracím na sázky a pravidla...';
                returnFarkleToWaiting(tableId, expectedId);
            }
        }, 200);
    }
}

function isSameBustState(curGs, expectedBustId, fallbackMeta) {
    if (!curGs?.isBust) return false;
    if (expectedBustId) return curGs.bustId === expectedBustId;
    return (
        (curGs.roundNumber || 1) === fallbackMeta.roundNumber &&
        curGs.activePlayerUid === fallbackMeta.activePlayerUid &&
        (curGs.rollNumber || 0) === fallbackMeta.rollNumber
    );
}

async function advanceFarkleBust(tableId, expectedBustId, fallbackMeta) {
    const guardKey = expectedBustId
        || `legacy_${fallbackMeta.roundNumber}_${fallbackMeta.activePlayerUid}_${fallbackMeta.rollNumber}`;
    if (bustAdvanceInFlightKey === guardKey) return;

    if (state.isActionLocked) {
        if (bustRetryTimer) clearTimeout(bustRetryTimer);
        bustRetryTimer = setTimeout(() => {
            bustRetryTimer = null;
            const curRoom = state.currentRoomData;
            if (
                state.currentRoomId === tableId &&
                curRoom?.status === 'playing' &&
                isSameBustState(curRoom.gameState, expectedBustId, fallbackMeta)
            ) {
                advanceFarkleBust(tableId, expectedBustId, fallbackMeta);
            }
        }, 300);
        return;
    }

    bustAdvanceInFlightKey = guardKey;
    try {
        const res = await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const snap = await tx.get(ref);
            if (!snap.exists()) return null;
            const latest = snap.data();
            const gs = latest.gameState || {};
            if (latest.status !== 'playing' || latest.gameType !== 'kostky') return null;
            if (!isSameBustState(gs, expectedBustId, fallbackMeta)) return null;

            const bustedUid = gs.activePlayerUid;
            const players = latest.players || [];
            const bustedNick = getPlayerNick(players, bustedUid);
            const chat = [...(latest.chat || []).slice(-38)];
            const lastTurnSummary = `💥 ${bustedNick} zapsal 0 bodů (nic nepadlo).`;
            const updatedScores = { ...(gs.scores || {}) };

            const transition = computePostTurnTransition(players, gs, bustedUid, updatedScores, lastTurnSummary, chat);

            if (transition.action === 'finalize') {
                const fin = buildFinalRankingAndPots(players, transition.nextGameState, false);
                const payoutUids = Object.keys(fin.winningsByUid).filter(uid => fin.winningsByUid[uid] > 0);
                const winRank1Set = new Set(fin.winnerUids);
                const readUids = [...new Set([...payoutUids, ...fin.winnerUids, ...(bustedUid ? [bustedUid] : [])])];
                const uSnaps = await Promise.all(readUids.map(uid => tx.get(userDoc(uid))));

                readUids.forEach((uid, idx) => {
                    const uSnap = uSnaps[idx];
                    if (!uSnap.exists()) return;
                    const uData = uSnap.data();
                    const won = fin.winningsByUid[uid] || 0;
                    let cs = applyChallengeEventToUserData(uData, 'play_game', 1);
                    if (uid === bustedUid) {
                        cs = applyChallengeEventToUserData({ ...uData, challengeState: cs }, 'farkle_bust', 1);
                    }
                    if (winRank1Set.has(uid)) {
                        cs = applyChallengeEventToUserData({ ...uData, challengeState: cs }, 'farkle_win', 1);
                    }
                    tx.update(userDoc(uid), {
                        credits: (uData.credits || 0) + won,
                        wins: (uData.wins || 0) + (winRank1Set.has(uid) ? 1 : 0),
                        challengeState: cs
                    });
                });

                transition.chat.push({
                    sender: 'Systém',
                    text: `${fin.summaryText} ${fin.potText}`,
                    time: Date.now(),
                    system: true
                });

                tx.update(ref, {
                    status: 'round_end',
                    gameState: {
                        ...transition.nextGameState,
                        ...createFarkleRoundEndMeta(),
                        phase: 'round_end',
                        activePlayerUid: null,
                        bustId: null,
                        bustAdvanceAt: null,
                        finalRanking: fin.finalRanking,
                        potResults: fin.potResults,
                        winnerUids: fin.winnerUids,
                        summaryText: fin.summaryText
                    },
                    chat: transition.chat
                });
                return latest.isDuel ? {
                    duelRoom: { ...latest, id: tableId },
                    winnerUids: fin.winnerUids,
                    summaryText: fin.summaryText
                } : null;
            }

            if (bustedUid) {
                const bSnap = await tx.get(userDoc(bustedUid));
                if (bSnap.exists()) {
                    const bData = bSnap.data();
                    const nextCs = applyChallengeEventToUserData(bData, 'farkle_bust', 1);
                    tx.update(userDoc(bustedUid), { challengeState: nextCs });
                }
            }

            tx.update(ref, {
                gameState: transition.nextGameState,
                chat: transition.chat
            });
            return null;
        });

        localSelectedIds = new Set();
        if (res?.duelRoom) {
            finalizeDuelMatch(res.duelRoom, {
                winnerUids: res.winnerUids || [],
                summaryText: res.summaryText || 'Duel Farkle skončil.'
            });
        }
    } catch (err) {
        console.error('Chyba automatického předání tahu po bustu:', err);
        bustAdvanceInFlightKey = null;
        if (bustRetryTimer) clearTimeout(bustRetryTimer);
        bustRetryTimer = setTimeout(() => {
            bustRetryTimer = null;
            const curRoom = state.currentRoomData;
            if (
                state.currentRoomId === tableId &&
                curRoom?.status === 'playing' &&
                isSameBustState(curRoom.gameState, expectedBustId, fallbackMeta)
            ) {
                advanceFarkleBust(tableId, expectedBustId, fallbackMeta);
            }
        }, 1000);
    }
}

function ensureBustAutoAdvance(room, gs, isPlayer, isMyTurn) {
    const tableId = state.currentRoomId || room.id || 'table_kostky';
    const expectedId = gs.bustId || null;
    const fallbackMeta = {
        roundNumber: gs.roundNumber || 1,
        activePlayerUid: gs.activePlayerUid || null,
        rollNumber: gs.rollNumber || 0
    };
    const bustKey = expectedId || `legacy_${fallbackMeta.roundNumber}_${fallbackMeta.activePlayerUid}_${fallbackMeta.rollNumber}`;

    if (activeBustKey !== bustKey) {
        clearBustAutoAdvanceTimer();
        activeBustKey = bustKey;
        activeBustTriggered = false;

        let clampedRemaining = FARKLE_BUST_AUTO_ADVANCE_MS;
        if (isMyTurn && gs.bustAdvanceAt) {
            clampedRemaining = Math.min(FARKLE_BUST_AUTO_ADVANCE_MS, Math.max(0, gs.bustAdvanceAt - Date.now()));
        }
        activeBustDeadlineMs = Date.now() + clampedRemaining;
        activeBustFallbackAtMs = activeBustDeadlineMs + FARKLE_BUST_FALLBACK_EXTRA_MS;

        const tryTriggerIfDue = () => {
            if (activeBustTriggered) return;
            const now = Date.now();
            if (isMyTurn) {
                if (now >= activeBustDeadlineMs) {
                    activeBustTriggered = true;
                    if (bustAutoAdvanceTimer) {
                        clearInterval(bustAutoAdvanceTimer);
                        bustAutoAdvanceTimer = null;
                    }
                    advanceFarkleBust(tableId, expectedId, fallbackMeta);
                }
            } else if (isPlayer && now >= activeBustFallbackAtMs) {
                activeBustTriggered = true;
                if (bustAutoAdvanceTimer) {
                    clearInterval(bustAutoAdvanceTimer);
                    bustAutoAdvanceTimer = null;
                }
                advanceFarkleBust(tableId, expectedId, fallbackMeta);
            }
        };

        if (isMyTurn && clampedRemaining <= 0) {
            tryTriggerIfDue();
            return;
        }

        bustAutoAdvanceTimer = setInterval(() => {
            const curRoom = state.currentRoomData;
            if (
                state.currentRoomId !== tableId ||
                curRoom?.status !== 'playing' ||
                !isSameBustState(curRoom.gameState, expectedId, fallbackMeta)
            ) {
                clearBustAutoAdvanceTimer();
                return;
            }

            const remMs = Math.max(0, activeBustDeadlineMs - Date.now());
            const remSec = Math.ceil(remMs / 1000);
            const pct = Math.max(0, Math.min(100, (remMs / FARKLE_BUST_AUTO_ADVANCE_MS) * 100));

            const progEl = document.getElementById('farkle-bust-progress');
            if (progEl) progEl.style.width = `${pct}%`;

            const statusEl = document.getElementById('farkle-bust-countdown-text');
            if (statusEl) {
                if (remMs > 0) {
                    const countEl = document.getElementById('farkle-bust-countdown');
                    if (countEl) {
                        countEl.textContent = String(remSec);
                    } else {
                        statusEl.innerHTML = `💥 Nic nepadlo — další hráč za <span id="farkle-bust-countdown" class="text-amber-300 font-black tabular-nums">${remSec}</span> s`;
                    }
                } else {
                    statusEl.textContent = 'Předávám tah dalšímu hráči...';
                }
            }

            tryTriggerIfDue();
        }, 100);
    }
}

function getPlayerNick(players, uid) {
    return state.allUsersMap[uid]?.nickname || players.find(p => p.uid === uid)?.nickname || 'Hráč';
}

function getPlayerAvatar(players, uid) {
    const userObj = state.allUsersMap[uid] || players.find(p => p.uid === uid) || null;
    return getEquippedAvatarEmoji(userObj);
}

function syncLocalSelectionContext(room) {
    const gs = room.gameState || {};
    const firstDieId = gs.dice?.[0]?.id || '';
    const key = `${room.id || 'table_kostky'}_${gs.roundNumber || 1}_${gs.activePlayerUid || ''}_${gs.rollNumber || 0}_${gs.phase || ''}_${firstDieId}`;
    const validIds = new Set((gs.dice || []).map(d => d.id));

    if (key !== localSelectionKey) {
        localSelectionKey = key;
        if (
            gs.phase === 'select' &&
            !gs.isBust &&
            gs.activePlayerUid === state.currentUser?.uid &&
            Array.isArray(gs.selectedDiceIds)
        ) {
            localSelectedIds = new Set(gs.selectedDiceIds.filter(id => validIds.has(id)));
        } else {
            localSelectedIds = new Set();
        }
    }

    for (const id of [...localSelectedIds]) {
        if (!validIds.has(id)) localSelectedIds.delete(id);
    }
}

function getDisplayedSelectedIds(gs, isMyTurn) {
    const validIds = new Set((gs.dice || []).map(d => d.id));
    if (isMyTurn) {
        const filtered = new Set();
        for (const id of localSelectedIds) {
            if (validIds.has(id)) filtered.add(id);
        }
        return filtered;
    }
    const synced = Array.isArray(gs.selectedDiceIds) ? gs.selectedDiceIds : [];
    return new Set(synced.filter(id => validIds.has(id)));
}

// ---------- Bodovací engine Farkle ----------

function formatBreakdown(parts) {
    return parts.filter(Boolean).join(' + ');
}

/**
 * Vyhodnotí přesně zadanou množinu hodnot kostek.
 * Vrací { valid, score, label } — valid je true jen tehdy, když KAŽDÁ vybraná kostka boduje.
 * Pravidla:
 * - 1 = 100, 5 = 50
 * - 3 stejné: 1,1,1 = 1000; 2–6 = hodnota × 100
 * - 4/5/6 stejných: za každou kostku navíc se hodnota zdvojnásobí (např. 5×2 = 800, 6×1 = 8000)
 * - Postupka 1–5 = 500, 2–6 = 750, 1–6 = 1500
 * - Bez pravidla tří dvojic.
 */
export function evaluateFarkleSelection(values) {
    if (!Array.isArray(values) || values.length === 0) {
        return { valid: false, score: 0, label: '' };
    }

    const baseCounts = [0, 0, 0, 0, 0, 0, 0];
    for (const v of values) {
        if (v < 1 || v > 6) return { valid: false, score: 0, label: '' };
        baseCounts[v]++;
    }

    const options = [
        { name: 'Postupka 1–6', faces: [1, 2, 3, 4, 5, 6], pts: 1500 },
        { name: 'Postupka 2–6', faces: [2, 3, 4, 5, 6], pts: 750 },
        { name: 'Postupka 1–5', faces: [1, 2, 3, 4, 5], pts: 500 },
        { name: '', faces: [], pts: 0 }
    ];

    let best = null;

    for (const opt of options) {
        const rem = [...baseCounts];
        let canUse = true;
        for (const f of opt.faces) {
            if (rem[f] < 1) { canUse = false; break; }
            rem[f]--;
        }
        if (!canUse) continue;

        let total = opt.pts;
        const parts = opt.name ? [opt.name] : [];
        let valid = true;

        for (let f = 1; f <= 6; f++) {
            const c = rem[f];
            if (c === 0) continue;

            if (c >= 3) {
                const tripleBase = f === 1 ? 1000 : f * 100;
                const pts = tripleBase * Math.pow(2, c - 3);
                total += pts;
                parts.push(`${c}×${f}`);
            } else if (f === 1) {
                total += c * 100;
                parts.push(`${c}×1`);
            } else if (f === 5) {
                total += c * 50;
                parts.push(`${c}×5`);
            } else {
                valid = false;
                break;
            }
        }

        if (valid && total > 0 && (!best || total > best.score)) {
            best = { valid: true, score: total, label: formatBreakdown(parts) };
        }
    }

    return best || { valid: false, score: 0, label: 'Obsahuje nebodující kostku' };
}

/**
 * Vrátí nejlepší bodovanou podmnožinu kostek (používá se pro rozhoz i tlačítko „Vybrat vše bodované“).
 */
export function findBestScoringSubset(dice) {
    if (!Array.isArray(dice) || dice.length === 0) {
        return { ids: [], score: 0, label: 'Nic (0 b.)' };
    }

    const byFace = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
    dice.forEach(d => {
        if (byFace[d.value]) byFace[d.value].push(d.id);
    });

    const options = [
        { name: 'Postupka 1–6', faces: [1, 2, 3, 4, 5, 6], pts: 1500 },
        { name: 'Postupka 2–6', faces: [2, 3, 4, 5, 6], pts: 750 },
        { name: 'Postupka 1–5', faces: [1, 2, 3, 4, 5], pts: 500 },
        { name: '', faces: [], pts: 0 }
    ];

    let best = { ids: [], score: 0, label: 'Nic (0 b.)' };

    for (const opt of options) {
        const usedIds = [];
        const rem = {
            1: [...byFace[1]],
            2: [...byFace[2]],
            3: [...byFace[3]],
            4: [...byFace[4]],
            5: [...byFace[5]],
            6: [...byFace[6]]
        };

        let canUse = true;
        for (const f of opt.faces) {
            if (rem[f].length < 1) { canUse = false; break; }
            usedIds.push(rem[f].shift());
        }
        if (!canUse) continue;

        let total = opt.pts;
        const parts = opt.name ? [opt.name] : [];

        for (let f = 1; f <= 6; f++) {
            const c = rem[f].length;
            if (c === 0) continue;

            if (c >= 3) {
                const tripleBase = f === 1 ? 1000 : f * 100;
                total += tripleBase * Math.pow(2, c - 3);
                usedIds.push(...rem[f]);
                parts.push(`${c}×${f}`);
            } else if (f === 1) {
                total += c * 100;
                usedIds.push(...rem[f]);
                parts.push(`${c}×1`);
            } else if (f === 5) {
                total += c * 50;
                usedIds.push(...rem[f]);
                parts.push(`${c}×5`);
            }
        }

        if (total > best.score || (total === best.score && total > 0 && usedIds.length > best.ids.length)) {
            best = {
                ids: usedIds,
                score: total,
                label: total > 0 ? formatBreakdown(parts) : 'Nic (0 b.)'
            };
        }
    }

    return best;
}

/**
 * Které kostky na stole mohou být součástí alespoň jedné bodované kombinace.
 */
function getScorableDieIds(dice) {
    const counts = [0, 0, 0, 0, 0, 0, 0];
    dice.forEach(d => { counts[d.value]++; });

    const has1to5 = [1, 2, 3, 4, 5].every(f => counts[f] >= 1);
    const has2to6 = [2, 3, 4, 5, 6].every(f => counts[f] >= 1);
    const scorable = new Set();

    dice.forEach(d => {
        const v = d.value;
        if (
            v === 1 ||
            v === 5 ||
            counts[v] >= 3 ||
            (has1to5 && v >= 1 && v <= 5) ||
            (has2to6 && v >= 2 && v <= 6)
        ) {
            scorable.add(d.id);
        }
    });

    return scorable;
}

function hasAnyScoringRoll(dice) {
    return getScorableDieIds(dice).size > 0;
}

// Náhodně rozhází kostky po stole bez vzájemného překrývání
function generateScatteredDice(count, rollNumber) {
    const placed = [];
    const dice = [];

    const fallbackSlots = [
        { x: 22, y: 31 }, { x: 50, y: 29 }, { x: 78, y: 32 },
        { x: 25, y: 70 }, { x: 52, y: 71 }, { x: 77, y: 69 }
    ];

    for (let i = 0; i < count; i++) {
        let x = 50;
        let y = 50;
        let found = false;

        for (let attempt = 0; attempt < 70; attempt++) {
            const cx = 14 + Math.random() * 72; // % šířky
            const cy = 20 + Math.random() * 60; // % výšky
            const tooClose = placed.some(p => {
                const dx = (cx - p.x) * 3.0;
                const dy = (cy - p.y) * 2.45;
                return Math.hypot(dx, dy) < 58;
            });
            if (!tooClose) {
                x = cx;
                y = cy;
                found = true;
                break;
            }
        }

        if (!found) {
            const slot = fallbackSlots[i % fallbackSlots.length];
            x = slot.x + (Math.random() - 0.5) * 6;
            y = slot.y + (Math.random() - 0.5) * 6;
        }

        placed.push({ x, y });
        dice.push({
            id: `d_${rollNumber}_${i}_${Math.random().toString(36).slice(2, 6)}`,
            value: Math.floor(Math.random() * 6) + 1,
            x: Math.round(x * 10) / 10,
            y: Math.round(y * 10) / 10,
            rot: Math.round((Math.random() - 0.5) * 54)
        });
    }

    return dice;
}

// ---------- Výpočet pořadí, rozhozu a bočních banků ----------

function compareNumberArraysDesc(arrA, arrB) {
    const a = Array.isArray(arrA) ? arrA : [];
    const b = Array.isArray(arrB) ? arrB : [];
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
        const va = a[i] ?? -1;
        const vb = b[i] ?? -1;
        if (va !== vb) return vb - va;
    }
    return 0;
}

function getPlayerScoreRanks(players, scores) {
    const sorted = [...players]
        .map(p => ({ uid: p.uid, score: scores[p.uid] || 0 }))
        .sort((a, b) => b.score - a.score);
    const ranks = {};
    let pos = 1;
    for (let i = 0; i < sorted.length;) {
        let j = i + 1;
        while (j < sorted.length && sorted[j].score === sorted[i].score) j++;
        for (let k = i; k < j; k++) ranks[sorted[k].uid] = pos;
        pos += (j - i);
        i = j;
    }
    return { sorted, ranks };
}

function findTiedGroups(uids, scoresSeqMap) {
    const sorted = [...uids].sort((a, b) => compareNumberArraysDesc(scoresSeqMap[a], scoresSeqMap[b]));
    const groups = [];
    for (let i = 0; i < sorted.length;) {
        let j = i + 1;
        while (j < sorted.length && compareNumberArraysDesc(scoresSeqMap[sorted[i]], scoresSeqMap[sorted[j]]) === 0) {
            j++;
        }
        if (j - i > 1) groups.push(sorted.slice(i, j));
        i = j;
    }
    return groups;
}

function buildFinalRankingAndPots(players, gs, useSumTiebreak = false) {
    const target = gs.targetScore || FARKLE_TARGET;
    const scores = gs.scores || {};
    const bets = gs.bets || {};
    const seqMap = gs.tiebreakScoresSeq || {};
    const sumMap = gs.tiebreakSumSeq || {};
    const hadTiebreak = (Array.isArray(gs.tiebreakHistory) && gs.tiebreakHistory.length > 0)
        || Object.keys(seqMap).length > 0;

    const reached = players.filter(p => (scores[p.uid] || 0) >= target);
    const below = players.filter(p => (scores[p.uid] || 0) < target);

    const compareReached = (a, b) => {
        if (hadTiebreak) {
            const cmpPts = compareNumberArraysDesc(seqMap[a.uid], seqMap[b.uid]);
            if (cmpPts !== 0) return cmpPts;
            if (useSumTiebreak) {
                const cmpSum = compareNumberArraysDesc(sumMap[a.uid], sumMap[b.uid]);
                if (cmpSum !== 0) return cmpSum;
            }
            return 0;
        }
        return (scores[b.uid] || 0) - (scores[a.uid] || 0);
    };

    const sortedReached = [...reached].sort(compareReached);
    const sortedBelow = [...below].sort((a, b) => (scores[b.uid] || 0) - (scores[a.uid] || 0));

    const ranking = [];
    let pos = 1;

    for (let i = 0; i < sortedReached.length;) {
        let j = i + 1;
        while (j < sortedReached.length && compareReached(sortedReached[i], sortedReached[j]) === 0) j++;
        for (let k = i; k < j; k++) {
            const p = sortedReached[k];
            const tbArr = seqMap[p.uid] || [];
            ranking.push({
                uid: p.uid,
                nickname: getPlayerNick(players, p.uid),
                avatar: getPlayerAvatar(players, p.uid),
                score: scores[p.uid] || 0,
                tiebreakScore: tbArr.length > 0 ? tbArr[tbArr.length - 1] : null,
                tiebreakSeq: [...tbArr],
                reachedTarget: true,
                rank: pos,
                bet: bets[p.uid] || 0,
                won: 0
            });
        }
        pos += (j - i);
        i = j;
    }

    for (let i = 0; i < sortedBelow.length;) {
        let j = i + 1;
        while (j < sortedBelow.length && (scores[sortedBelow[j].uid] || 0) === (scores[sortedBelow[i].uid] || 0)) j++;
        for (let k = i; k < j; k++) {
            const p = sortedBelow[k];
            ranking.push({
                uid: p.uid,
                nickname: getPlayerNick(players, p.uid),
                avatar: getPlayerAvatar(players, p.uid),
                score: scores[p.uid] || 0,
                tiebreakScore: null,
                tiebreakSeq: [],
                reachedTarget: false,
                rank: pos,
                bet: bets[p.uid] || 0,
                won: 0
            });
        }
        pos += (j - i);
        i = j;
    }

    // Rozdělení hlavního a bočních banků podle výsledného pořadí
    const rankByUid = Object.fromEntries(ranking.map(r => [r.uid, r]));
    const activeUidSet = new Set(players.map(p => p.uid));
    const potResults = [];
    const winningsByUid = {};
    players.forEach(p => { winningsByUid[p.uid] = 0; });

    for (const potObj of (gs.pots || [])) {
        let eligible = (potObj.eligibleUids || []).filter(uid => activeUidSet.has(uid));
        if (eligible.length === 0) {
            eligible = players.map(p => p.uid);
        }

        const bestRank = Math.min(...eligible.map(uid => rankByUid[uid].rank));
        const potWinners = eligible.filter(uid => rankByUid[uid].rank === bestRank);
        const amount = potObj.amount || 0;
        const baseShare = Math.floor(amount / potWinners.length);
        const remainder = amount % potWinners.length;

        const shares = potWinners.map((uid, idx) => {
            const share = baseShare + (idx < remainder ? 1 : 0);
            winningsByUid[uid] = (winningsByUid[uid] || 0) + share;
            return { uid, amount: share };
        });

        potResults.push({
            label: potObj.label,
            amount,
            eligibleUids: eligible,
            winnerUids: potWinners,
            shares
        });
    }

    ranking.forEach(r => { r.won = winningsByUid[r.uid] || 0; });
    const winnerUids = ranking.filter(r => r.rank === 1).map(r => r.uid);

    const potText = potResults.map(pr => {
        const wNames = pr.winnerUids.map(u => getPlayerNick(players, u)).join(' & ');
        return `${pr.label} (${pr.amount} 🪙) → ${wNames}`;
    }).join(' | ');

    const topNames = winnerUids.map(u => getPlayerNick(players, u)).join(' & ');
    const summaryText = winnerUids.length > 1
        ? `🏆 Remíza na 1. místě: ${topNames}!`
        : `🏆 Vítěz: ${topNames}!`;

    return {
        finalRanking: ranking,
        potResults,
        winnerUids,
        winningsByUid,
        summaryText,
        potText
    };
}

function createCleanTurnFields(nextUid) {
    return {
        phase: 'roll',
        activePlayerUid: nextUid,
        turnTempScore: 0,
        dice: [],
        keptDice: [],
        selectedDiceIds: [],
        rollNumber: 0,
        isBust: false,
        bustMessage: '',
        bustId: null,
        bustAdvanceAt: null,
        hotDiceBanner: false
    };
}

function pickNextUnplayedUid(players, currentUid, playedSet) {
    const curIdx = players.findIndex(p => p.uid === currentUid);
    if (curIdx === -1) {
        return players.find(p => !playedSet.has(p.uid))?.uid || players[0]?.uid || null;
    }
    for (let step = 1; step <= players.length; step++) {
        const cand = players[(curIdx + step) % players.length];
        if (!playedSet.has(cand.uid)) return cand.uid;
    }
    return null;
}

// Vypočítá přechod po ukončení tahu hráče (zápis nebo bust)
function computePostTurnTransition(players, gs, finishedUid, updatedScores, lastTurnSummary, chat) {
    const target = gs.targetScore || FARKLE_TARGET;
    const playedThisRound = [...new Set([...(gs.playedThisRound || []), finishedUid])];
    const playedSet = new Set(playedThisRound);

    let finalRoundActive = Boolean(gs.finalRoundActive);
    let finalStarterUid = gs.finalStarterUid || null;

    if ((updatedScores[finishedUid] || 0) >= target && !finalRoundActive) {
        finalRoundActive = true;
        finalStarterUid = finishedUid;
        chat.push({
            sender: 'Systém',
            text: `🔥 ${getPlayerNick(players, finishedUid)} dosáhl ${updatedScores[finishedUid]} bodů! Ostatní dohrávají poslední kolo.`,
            time: Date.now(),
            system: true
        });
    }

    const nextUnplayedUid = pickNextUnplayedUid(players, finishedUid, playedSet);

    if (nextUnplayedUid) {
        return {
            action: 'continue',
            nextGameState: {
                ...gs,
                ...createCleanTurnFields(nextUnplayedUid),
                scores: updatedScores,
                playedThisRound,
                finalRoundActive,
                finalStarterUid,
                lastTurnSummary
            },
            chat
        };
    }

    // Celé kolečko je dokončeno
    if (finalRoundActive) {
        const reached = players.filter(p => (updatedScores[p.uid] || 0) >= target);
        if (reached.length >= 2) {
            const reachedUids = reached.map(p => p.uid);
            chat.push({
                sender: 'Systém',
                text: `⚔️ ${reached.length} hráči překonali ${target} bodů (${reached.map(p => getPlayerNick(players, p.uid)).join(', ')})! Začíná rozhoz jedním hodem.`,
                time: Date.now(),
                system: true
            });
            return {
                action: 'tiebreak',
                nextGameState: {
                    ...gs,
                    ...createCleanTurnFields(reachedUids[0]),
                    phase: 'tiebreak',
                    scores: updatedScores,
                    playedThisRound,
                    finalRoundActive: true,
                    finalStarterUid,
                    lastTurnSummary,
                    tiebreakParticipants: reachedUids,
                    tiebreakReachedUids: reachedUids,
                    tiebreakGroupsPending: [],
                    tiebreakLevel: 1,
                    tiebreakGroupRound: 1,
                    tiebreakRolls: {},
                    tiebreakScoresSeq: {},
                    tiebreakSumSeq: {},
                    tiebreakHistory: []
                },
                chat
            };
        }

        return {
            action: 'finalize',
            nextGameState: {
                ...gs,
                scores: updatedScores,
                playedThisRound,
                finalRoundActive: true,
                finalStarterUid,
                lastTurnSummary
            },
            chat
        };
    }

    // Začíná další normální kolečko
    const nextRound = (gs.roundNumber || 1) + 1;
    return {
        action: 'continue',
        nextGameState: {
            ...gs,
            ...createCleanTurnFields(players[0].uid),
            roundNumber: nextRound,
            scores: updatedScores,
            playedThisRound: [],
            finalRoundActive: false,
            finalStarterUid: null,
            lastTurnSummary
        },
        chat
    };
}

// ---------- Vykreslení herního stolu Farkle ----------

function renderSidePotsStrip(pots, players) {
    if (!Array.isArray(pots) || pots.length === 0) return '';
    return `
        <div class="flex flex-wrap items-center justify-center gap-1.5 max-w-2xl w-full">
            ${pots.map(pt => {
                const names = (pt.eligibleUids || []).map(uid => escapeHtml(getPlayerNick(players, uid))).join(', ');
                return `
                    <div class="px-2.5 py-1 rounded-xl bg-black/40 border border-amber-500/30 text-[11px] text-amber-200 flex items-center gap-1.5">
                        <span class="font-bold text-amber-300">${escapeHtml(pt.label)}:</span>
                        <span class="font-black">${pt.amount} 🪙</span>
                        <span class="text-slate-300">(${names})</span>
                    </div>
                `;
            }).join('')}
        </div>
    `;
}

function renderOnTableStandings(room, gs, isMyTurn = false) {
    const players = room.players || [];
    const scores = gs.scores || {};
    const bets = gs.bets || {};
    const target = gs.targetScore || FARKLE_TARGET;
    const playedSet = new Set(gs.playedThisRound || []);
    const { ranks } = getPlayerScoreRanks(players, scores);
    const ordered = [...players].sort((a, b) => (scores[b.uid] || 0) - (scores[a.uid] || 0));

    const currentSelPts = (() => {
        if (gs.phase !== 'select' || gs.isBust) return 0;
        const displayedIds = getDisplayedSelectedIds(gs, isMyTurn);
        if (displayedIds.size === 0) return 0;
        const vals = (gs.dice || []).filter(d => displayedIds.has(d.id)).map(d => d.value);
        const ev = evaluateFarkleSelection(vals);
        return ev.valid ? ev.score : 0;
    })();

    return `
        <div class="w-full max-w-3xl">
            <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5 px-1">
                <span class="text-[11px] font-bold uppercase tracking-wider text-emerald-200/80">
                    Kolo ${gs.roundNumber || 1} • Cíl: ${target} b.
                </span>
                ${gs.finalRoundActive ? `
                    <span class="px-2 py-0.5 rounded-full bg-amber-500/25 border border-amber-400/60 text-amber-200 text-[10px] font-extrabold uppercase tracking-wider">
                        🔥 Poslední kolo — dohrává se kolečko
                    </span>
                ` : ''}
            </div>

            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
                ${ordered.map(p => {
                    const pScore = scores[p.uid] || 0;
                    const isActive = gs.activePlayerUid === p.uid;
                    const hasPlayed = playedSet.has(p.uid);
                    const reached = pScore >= target;
                    const liveBonus = isActive && gs.phase !== 'tiebreak' && !gs.isBust
                        ? (gs.turnTempScore || 0) + (gs.phase === 'select' ? currentSelPts : 0)
                        : 0;

                    let cardCls = 'bg-black/35 border-white/10';
                    let badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-800/90 text-slate-300 font-semibold">⏳ Čeká</span>`;

                    if (gs.phase === 'tiebreak') {
                        const inTb = (gs.tiebreakParticipants || []).includes(p.uid);
                        const tbRoll = gs.tiebreakRolls?.[p.uid];
                        if (isActive) {
                            cardCls = 'bg-amber-950/60 border-amber-400 shadow-lg';
                            badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 font-extrabold">⚔️ Hází rozhoz</span>`;
                        } else if (tbRoll) {
                            cardCls = 'bg-emerald-950/50 border-emerald-500/60';
                            badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600/80 text-white font-bold">✓ ${tbRoll.score} b.</span>`;
                        } else if (inTb) {
                            cardCls = 'bg-violet-950/50 border-violet-400/50';
                            badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-violet-700/70 text-violet-100 font-semibold">⚔️ Rozhoz</span>`;
                        } else {
                            cardCls = 'bg-black/25 border-white/5 opacity-75';
                            badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-900 text-slate-400 font-semibold">Mimo rozhoz</span>`;
                        }
                    } else if (isActive) {
                        cardCls = 'bg-amber-950/55 border-amber-400 shadow-lg';
                        badgeHtml = gs.isBust
                            ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-rose-600 text-white font-extrabold">💥 Nic</span>`
                            : `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 font-extrabold">🎲 Hází</span>`;
                    } else if (hasPlayed) {
                        cardCls = 'bg-emerald-950/45 border-emerald-500/50';
                        badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600/80 text-white font-bold">✓ Odehrál</span>`;
                    }

                    const liveUser = state.allUsersMap[p.uid] || p;
                    const np = getNameplateStyles(resolveUserCustomization(liveUser));
                    const activeRingCls = isActive
                        ? 'ring-2 ring-amber-400 shadow-lg'
                        : reached
                            ? 'ring-1 ring-amber-300/60'
                            : '';

                    return `
                        <div class="rounded-xl border px-2.5 py-2 transition ${cardCls} ${activeRingCls}" style="${np.bgStyle}">
                            <div class="flex items-center justify-between gap-1">
                                <span class="text-xs font-extrabold truncate">
                                    <span class="text-amber-300/90 mr-0.5">#${ranks[p.uid]}</span>
                                    <span>${escapeHtml(getPlayerAvatar(players, p.uid))}</span>
                                    <span style="${np.textStyle}">${escapeHtml(getPlayerNick(players, p.uid))}</span>
                                </span>
                                <span class="text-[10px] text-amber-300/85 font-bold shrink-0">${bets[p.uid] || 0} 🪙</span>
                            </div>
                            <div class="flex items-baseline justify-between gap-1 mt-1">
                                <div class="flex items-baseline gap-1 min-w-0">
                                    <span class="text-base sm:text-lg font-black ${reached ? 'text-amber-300' : 'text-white'} leading-none">${pScore}</span>
                                    ${liveBonus > 0 ? `<span class="text-[11px] font-bold text-emerald-300 leading-none">+${liveBonus}</span>` : ''}
                                </div>
                                ${badgeHtml}
                            </div>
                            ${liveBonus > 0 ? `<p class="text-[10px] text-emerald-200/75 mt-0.5 leading-none">Po zápisu: <strong>${pScore + liveBonus}</strong></p>` : ''}
                        </div>
                    `;
                }).join('')}
            </div>
        </div>
    `;
}

export function renderKostkyTable(room, isPlayer, isHost) {
    lastRenderCtx = { room, isPlayer, isHost };
    const statusText = document.getElementById('table-status-text');
    const center = document.getElementById('table-center-content');
    const actions = document.getElementById('table-actions-area');
    const gs = room.gameState || {};
    const players = room.players || [];

    if (room.status !== 'round_end') {
        if (roundEndCountdownTimer) {
            clearInterval(roundEndCountdownTimer);
            roundEndCountdownTimer = null;
        }
        activeRoundEndKey = null;
        activeRoundEndDeadlineMs = 0;
        roundEndResetInFlightKey = null;
    }

    if (room.status !== 'playing' || !gs.isBust) {
        clearBustAutoAdvanceTimer();
        bustAdvanceInFlightKey = null;
    }

    if (room.status !== 'playing') {
        cancelSelectionSync();
        lastAnimatedRollKey = '';
        localSelectionKey = '';
        localSelectedIds = new Set();
    }

    if (room.status !== 'playing' || gs.phase !== 'tiebreak') {
        lastTiebreakAnimLevel = null;
        animatedTiebreakRollKeys.clear();
    }

    // --- FÁZE ČEKÁNÍ ---
    if (room.status === 'waiting') {
        statusText.textContent = players.length < 2
            ? 'Čekání na alespoň 2 hráče ke stolu Farkle...'
            : 'Zvolte si každý svou sázku (2–20 🪙) a klikněte na Připraven!';
        center.innerHTML = `
            <div class="text-center space-y-4 max-w-xl">
                <div class="flex items-center justify-center gap-2 flex-wrap">
                    ${[1, 2, 3, 4, 5, 6].map(d => renderDiceSVG(d, false, 'w-11 h-11 sm:w-12 sm:h-12')).join('')}
                </div>
                <div class="bg-black/35 border border-white/10 rounded-2xl p-4 text-left text-xs text-emerald-100/90 space-y-2">
                    <p class="font-extrabold text-amber-300 text-sm text-center">Pravidla hry Farkle (cíl ${FARKLE_TARGET} bodů)</p>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
                        <span>• Jednotlivá <strong>1</strong> = <strong>100</strong> b.</span>
                        <span>• Jednotlivá <strong>5</strong> = <strong>50</strong> b.</span>
                        <span>• Trojice <strong>1,1,1</strong> = <strong>1000</strong> b.</span>
                        <span>• Trojice <strong>2–6</strong> = <strong>hodnota × 100</strong></span>
                        <span>• <strong>4 / 5 / 6 stejných</strong> = ×2 za každou navíc</span>
                        <span>• <strong>Postupky:</strong> 1–5 (500), 2–6 (750), 1–6 (1500)</span>
                    </div>
                    <p class="text-emerald-200/75 text-center pt-1">
                        Všech 6 použitých = <strong>horké kostky</strong> (hážeš znovu se 6). Při <strong>4000+</strong> se dohrává celé kolečko; pokud jich má víc, rozhoduje <strong>rozhoz</strong>. Každý sází za své (boční banky).
                    </p>
                </div>
            </div>
        `;
        actions.innerHTML = renderHostPreGameControls(room, isHost, '');
        return;
    }

    // --- FÁZE KONCE HRY (10s odpočet před návratem na sázky a pravidla) ---
    if (room.status === 'round_end') {
        cancelSelectionSync();
        ensureRoundEndCountdown(room, gs);

        const ranking = gs.finalRanking || [];
        const potResults = gs.potResults || [];
        statusText.textContent = gs.summaryText || 'Hra skončila!';

        const rankingHtml = ranking.map(r => {
            const net = (r.won || 0) - (r.bet || 0);
            const medal = r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : r.rank === 3 ? '🥉' : `#${r.rank}`;
            const liveUser = state.allUsersMap[r.uid] || r;
            const np = getNameplateStyles(resolveUserCustomization(liveUser));
            return `
                <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border ${r.rank === 1
                    ? 'ring-2 ring-amber-400 shadow-lg'
                    : r.reachedTarget
                        ? 'ring-1 ring-emerald-500/50'
                        : ''}" style="${np.bgStyle}">
                    <div class="flex items-center gap-2 min-w-0">
                        <span class="font-black text-base shrink-0 w-7 text-center">${medal}</span>
                        <div class="min-w-0">
                            <p class="text-sm font-extrabold truncate">
                                <span>${escapeHtml(getEquippedAvatarEmoji(liveUser))}</span>
                                <span style="${np.textStyle}">${escapeHtml(r.nickname)}</span>
                                ${r.reachedTarget ? '<span class="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/30 text-amber-200 font-bold">4000+</span>' : ''}
                            </p>
                            <p class="text-[11px] text-slate-300">
                                Skóre: <strong>${r.score} b.</strong>
                                ${r.tiebreakScore !== null && r.tiebreakScore !== undefined ? ` • Rozhoz: <strong class="text-amber-300">${r.tiebreakScore} b.</strong>` : ''}
                                • Sázka: ${r.bet} 🪙
                            </p>
                        </div>
                    </div>
                    <div class="text-right shrink-0">
                        <p class="text-sm font-black text-amber-300">+${r.won} 🪙</p>
                        <p class="text-[11px] font-bold ${net > 0 ? 'text-emerald-300' : net < 0 ? 'text-rose-300' : 'text-slate-400'}">
                            ${net > 0 ? `čistý +${net}` : net < 0 ? `${net}` : 'na nule'}
                        </p>
                    </div>
                </div>
            `;
        }).join('');

        const potResultsHtml = potResults.length > 0 ? `
            <div class="w-full max-w-2xl bg-black/35 border border-white/10 rounded-2xl p-3 space-y-1.5">
                <p class="text-[11px] uppercase tracking-wider font-bold text-amber-300 text-center">Vyplacení banků</p>
                ${potResults.map(pr => {
                    const shareText = (pr.shares || [])
                        .map(s => `${escapeHtml(getPlayerNick(players, s.uid))} (+${s.amount} 🪙)`)
                        .join(' & ');
                    const eligNames = (pr.eligibleUids || []).map(u => escapeHtml(getPlayerNick(players, u))).join(', ');
                    return `
                        <div class="flex flex-wrap items-center justify-between gap-2 text-xs bg-slate-950/60 rounded-xl px-3 py-1.5">
                            <span class="text-slate-300"><strong class="text-amber-200">${escapeHtml(pr.label)}</strong> (${pr.amount} 🪙 — ${eligNames})</span>
                            <span class="font-bold text-emerald-300">→ ${shareText}</span>
                        </div>
                    `;
                }).join('')}
            </div>
        ` : '';

        center.innerHTML = `
            <div class="w-full max-w-2xl space-y-3">
                ${gs.lastTurnSummary ? `<p class="text-center text-xs text-emerald-100/80">${escapeHtml(gs.lastTurnSummary)}</p>` : ''}
                <div class="space-y-2">${rankingHtml}</div>
                ${potResultsHtml}
            </div>
        `;

        const remMs = Math.max(0, activeRoundEndDeadlineMs - Date.now());
        const remSec = Math.ceil(remMs / 1000);
        const pct = Math.max(0, Math.min(100, (remMs / (FARKLE_ROUND_END_SECONDS * 1000)) * 100));

        actions.innerHTML = `
            <div class="w-full max-w-md bg-black/40 border border-amber-400/40 rounded-2xl px-4 py-3 flex flex-col items-center gap-2">
                <p id="farkle-return-countdown-text" class="text-xs sm:text-sm font-bold text-amber-200 text-center">
                    ${remMs > 0
                        ? `⏳ Návrat k sázkám a pravidlům za <span id="farkle-return-countdown" class="text-amber-300 font-black tabular-nums">${remSec}</span> s`
                        : 'Vracím na sázky a pravidla...'}
                </p>
                <div class="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                    <div id="farkle-return-progress" class="h-full bg-gradient-to-r from-amber-500 to-yellow-300 transition-all duration-200" style="width:${pct}%"></div>
                </div>
            </div>
        `;
        return;
    }

    // --- FÁZE ROZHOZU (TIEBREAK) ---
    if (gs.phase === 'tiebreak') {
        cancelSelectionSync();
        const activeUid = gs.activePlayerUid;
        const activeName = getPlayerNick(players, activeUid);
        const isMyTurn = isPlayer && activeUid === state.currentUser.uid;
        const tbPlayers = gs.tiebreakParticipants || [];
        const tbRolls = gs.tiebreakRolls || {};
        const tbLevel = gs.tiebreakLevel || 1;
        const pendingGroups = (gs.tiebreakGroupsPending || [])
            .map(g => (Array.isArray(g?.uids) ? g.uids : []).filter(uid => players.some(p => p.uid === uid)))
            .filter(uids => uids.length >= 2);

        if (lastTiebreakAnimLevel !== tbLevel) {
            lastTiebreakAnimLevel = tbLevel;
            animatedTiebreakRollKeys.clear();
        }

        statusText.textContent = isMyTurn
            ? `⚔️ Rozhoz (kolo ${tbLevel}) — jsi na tahu! Hoď 6 kostkami.`
            : `⚔️ Rozhoz (kolo ${tbLevel}) — na tahu je ${activeName}...`;

        const rollsHtml = tbPlayers.map(uid => {
            const r = tbRolls[uid];
            const isActive = uid === activeUid;
            const rollAnimKey = `${tbLevel}_${uid}_${(r?.dice || []).join('')}`;
            const isJustRolled = Boolean(r) && !animatedTiebreakRollKeys.has(rollAnimKey);
            if (r) animatedTiebreakRollKeys.add(rollAnimKey);
            return `
                <div class="rounded-2xl p-3 border transition ${isActive
                    ? 'bg-amber-950/60 border-amber-400 shadow-lg'
                    : r
                        ? 'bg-black/40 border-emerald-500/40'
                        : 'bg-black/30 border-white/10'}">
                    <div class="flex items-center justify-between gap-2 mb-2">
                        <span class="font-bold text-sm text-white truncate">${escapeHtml(getPlayerAvatar(players, uid))} ${escapeHtml(getPlayerNick(players, uid))}</span>
                        ${r
                            ? `<span class="px-2 py-0.5 rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-300 font-black text-xs">${r.score} b.</span>`
                            : `<span class="text-xs text-slate-400">${isActive ? 'Hází...' : 'Čeká'}</span>`}
                    </div>
                    <div class="flex items-center justify-center gap-1.5 flex-wrap min-h-[46px]">
                        ${r
                            ? r.dice.map(d => diceSvgForUid(uid, d, isJustRolled, 'w-10 h-10 sm:w-11 sm:h-11')).join('')
                            : `<span class="text-xs text-emerald-200/50 italic">Zatím nehodil rozhoz</span>`}
                    </div>
                    ${r ? `<p class="text-[11px] text-emerald-200/80 text-center mt-1.5">${escapeHtml(r.label)}</p>` : ''}
                </div>
            `;
        }).join('');

        const pendingHtml = pendingGroups.length > 0
            ? `<p class="text-center text-[11px] text-violet-200/80">
                Čekající skupiny rozhozu: ${pendingGroups.map(g => g.map(u => escapeHtml(getPlayerNick(players, u))).join(' & ')).join(' • ')}
               </p>`
            : '';

        center.innerHTML = `
            <div class="w-full flex flex-col items-center gap-3">
                ${renderOnTableStandings(room, gs, false)}
                ${renderSidePotsStrip(gs.pots, players)}
                <div class="w-full max-w-2xl bg-violet-950/40 border border-violet-400/40 rounded-2xl p-3.5 space-y-3">
                    <p class="text-center text-xs text-violet-200 font-semibold">
                        Rozhoz 1 hodem (6 kostek) — počítá se nejlepší možná Farkle kombinace. Nejvyšší vyhrává lepší místo!
                    </p>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">${rollsHtml}</div>
                    ${pendingHtml}
                </div>
            </div>
        `;

        if (isMyTurn) {
            actions.innerHTML = `
                <button onclick="rollFarkleTiebreak()"
                    class="px-7 py-3.5 rounded-2xl bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-slate-950 font-black text-base shadow-2xl transition active:scale-95">
                    🎲 Hodit rozhoz (6 kostek)
                </button>
            `;
        } else {
            actions.innerHTML = `<p class="text-xs text-emerald-100/75">${isPlayer ? 'Čeká se na hod soupeřů v rozhozu...' : 'Sleduješ rozhoz živě jako divák.'}</p>`;
        }
        return;
    }

    // --- HLAVNÍ HRACÍ FÁZE (roll / select / bust) ---
    syncLocalSelectionContext(room);

    const activeUid = gs.activePlayerUid;
    const activeName = getPlayerNick(players, activeUid);
    const isMyTurn = isPlayer && activeUid === state.currentUser.uid;
    const dice = gs.dice || [];
    const keptDice = gs.keptDice || [];
    const remainingPoolCount = Math.max(1, 6 - keptDice.length);

    if (!isMyTurn || gs.phase !== 'select' || gs.isBust) {
        cancelSelectionSync();
    }

    const rollKey = `${gs.roundNumber || 1}_${activeUid}_${gs.rollNumber || 0}_${dice[0]?.id || ''}`;
    const shouldAnimateDice = dice.length > 0 && rollKey !== lastAnimatedRollKey;
    if (dice.length > 0) lastAnimatedRollKey = rollKey;

    const displayedSelectedIds = getDisplayedSelectedIds(gs, isMyTurn);
    const selectedDiceObjs = dice.filter(d => displayedSelectedIds.has(d.id));
    const selEval = evaluateFarkleSelection(selectedDiceObjs.map(d => d.value));
    const hasValidSelection = selectedDiceObjs.length > 0 && selEval.valid;
    const remainingAfterSel = dice.length - selectedDiceObjs.length;
    const isHotNext = hasValidSelection && remainingAfterSel === 0;
    const activeTotalScore = gs.scores?.[activeUid] || 0;
    const bankTotal = (gs.turnTempScore || 0) + (hasValidSelection ? selEval.score : 0);

    if (gs.isBust) {
        statusText.textContent = isMyTurn
            ? `💥 Nic nepadlo! Ztrácíš ${gs.turnTempScore || 0} odložených bodů.`
            : `💥 ${activeName} hodil nic a ztrácí ${gs.turnTempScore || 0} bodů.`;
    } else if (gs.phase === 'roll') {
        statusText.textContent = isMyTurn
            ? (gs.hotDiceBanner ? '🔥 Horké kostky! Hoď znovu všemi 6 kostkami nebo zapiš.' : '🎯 Jsi na tahu! Klikni na Hodit.')
            : `⏳ Na tahu je ${activeName}...`;
    } else {
        statusText.textContent = isMyTurn
            ? 'Označ kostky na body a zvol Házet dál nebo Zapsat.'
            : `👀 ${activeName} vybírá kostky (bokem +${gs.turnTempScore || 0} b.)...`;
    }

    // Vykreslení rozházených kostek na stole (označené kostky vidí aktivní hráč i všichni ostatní)
    let trayInnerHtml = '';
    if (dice.length === 0) {
        trayInnerHtml = `
            <div class="w-full h-full flex flex-col items-center justify-center text-center px-4 gap-2">
                ${gs.hotDiceBanner ? `
                    <span class="px-3 py-1 rounded-full bg-amber-500/25 border border-amber-400 text-amber-200 text-xs font-extrabold">
                        🔥 Horké kostky! Všech 6 kostek bodovalo — máš +${gs.turnTempScore || 0} b.
                    </span>
                ` : ''}
                <p class="text-sm font-bold text-emerald-100/85">
                    ${isMyTurn ? `Připraven hodit ${remainingPoolCount} kostek` : `${escapeHtml(activeName)} se chystá hodit ${remainingPoolCount} kostek`}
                </p>
                ${gs.lastTurnSummary ? `<p class="text-xs text-emerald-200/65 max-w-md">${escapeHtml(gs.lastTurnSummary)}</p>` : ''}
            </div>
        `;
    } else {
        trayInnerHtml = dice.map(d => {
            const isSelected = !gs.isBust && displayedSelectedIds.has(d.id);
            const canClick = isMyTurn && gs.phase === 'select' && !gs.isBust;

            let ringCls = 'ring-0';
            if (isSelected) {
                ringCls = 'ring-4 ring-amber-400 shadow-[0_0_22px_rgba(251,191,36,0.9)]';
            } else if (gs.isBust) {
                ringCls = 'opacity-75 grayscale-[25%]';
            } else if (canClick) {
                ringCls = 'hover:ring-2 hover:ring-emerald-300/90 hover:scale-105 cursor-pointer';
            }

            const safeX = Number.isFinite(Number(d.x)) ? Math.max(0, Math.min(100, Number(d.x))) : 50;
            const safeY = Number.isFinite(Number(d.y)) ? Math.max(0, Math.min(100, Number(d.y))) : 50;
            const safeRot = Number.isFinite(Number(d.rot)) ? Number(d.rot) : 0;
            const transformStyle = `left:${safeX}%; top:${safeY}%; transform:translate(-50%, -50%) rotate(${safeRot}deg)${isSelected ? ' scale(1.1)' : ''};`;
            return `
                <button type="button"
                    ${canClick ? `onclick="toggleFarkleDie('${escapeJsAttr(d.id)}')"` : 'disabled'}
                    style="${transformStyle}"
                    class="absolute rounded-xl transition-all duration-150 focus:outline-none ${ringCls}"
                    title="${canClick ? 'Kliknutím vybrat / odebrat kostku' : isSelected ? 'Označená kostka' : ''}">
                    ${diceSvgForUid(gs.activePlayerUid, d.value, shouldAnimateDice, 'w-11 h-11 sm:w-14 sm:h-14')}
                    ${isSelected ? `<span class="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-amber-400 text-slate-950 font-black text-[11px] flex items-center justify-center shadow">✓</span>` : ''}
                </button>
            `;
        }).join('');
    }

    // Panel s odloženými kostkami a živým součtem výběru
    const keptRowHtml = keptDice.length > 0 || (gs.turnTempScore || 0) > 0 ? `
        <div class="flex flex-wrap items-center justify-between gap-2 bg-black/35 border border-white/10 rounded-xl px-3 py-2 text-xs w-full max-w-2xl">
            <div class="flex items-center gap-1.5 flex-wrap">
                <span class="text-slate-300 font-semibold">Bokem:</span>
                ${keptDice.length > 0
                    ? keptDice.map(kd => diceSvgForUid(gs.activePlayerUid, kd.value, false, 'w-6 h-6 sm:w-7 sm:h-7')).join('')
                    : `<span class="text-amber-200/80 italic">🔥 Horké kostky (reset na 6)</span>`}
            </div>
            <span class="font-black text-emerald-300 shrink-0">Mezisoučet: +${gs.turnTempScore || 0}</span>
        </div>
    ` : '';

    let selectionBarHtml = '';
    if (dice.length > 0 && !gs.isBust) {
        if (isMyTurn) {
            selectionBarHtml = `
                <div class="flex flex-wrap items-center justify-between gap-2 bg-slate-950/60 border ${selectedDiceObjs.length === 0 ? 'border-white/10' : selEval.valid ? 'border-amber-400/60' : 'border-rose-500/70'} rounded-xl px-3 py-2 text-xs w-full max-w-2xl">
                    <div class="min-w-0">
                        ${selectedDiceObjs.length === 0
                            ? `<span class="text-slate-300">Označ minimálně 1 bodovanou kostku (např. 1 nebo 5).</span>`
                            : selEval.valid
                                ? `<span class="text-amber-300 font-bold">Vybráno: +${selEval.score} b. <span class="text-emerald-200/85 font-medium">(${escapeHtml(selEval.label)})</span></span>`
                                : `<span class="text-rose-300 font-bold">⚠️ Neplatný výběr: ${escapeHtml(selEval.label)}</span>`}
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                        <button type="button" onclick="selectAllScoringFarkleDice()"
                            class="px-2 py-1 rounded-lg bg-emerald-700/80 hover:bg-emerald-600 text-white font-bold text-[11px] transition">
                            Vybrat bodované
                        </button>
                        ${selectedDiceObjs.length > 0 ? `
                            <button type="button" onclick="clearFarkleSelection()"
                                class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-[11px] transition">
                                Zrušit
                            </button>
                        ` : ''}
                    </div>
                </div>
            `;
        } else if (selectedDiceObjs.length > 0) {
            selectionBarHtml = `
                <div class="flex flex-wrap items-center justify-center gap-2 bg-slate-950/60 border ${selEval.valid ? 'border-amber-400/50' : 'border-white/15'} rounded-xl px-3 py-2 text-xs w-full max-w-2xl text-center">
                    ${selEval.valid
                        ? `<span class="text-amber-300 font-bold">👀 ${escapeHtml(activeName)} vybral: +${selEval.score} b. <span class="text-emerald-200/85 font-medium">(${escapeHtml(selEval.label)})</span></span>
                           <span class="text-slate-300">• při zápisu celkem <strong class="text-emerald-300">+${bankTotal} b.</strong></span>`
                        : `<span class="text-slate-200">👀 ${escapeHtml(activeName)} právě označuje (${selectedDiceObjs.length} kostky)... • bokem <strong class="text-emerald-300">+${gs.turnTempScore || 0} b.</strong></span>`}
                </div>
            `;
        } else {
            selectionBarHtml = `
                <p class="text-xs text-emerald-200/75 text-center">
                    ${escapeHtml(activeName)} má zatím bokem <strong>+${gs.turnTempScore || 0} b.</strong> (celkem ${activeTotalScore + (gs.turnTempScore || 0)} b. při zápisu)
                </p>
            `;
        }
    }

    center.innerHTML = `
        <div class="w-full flex flex-col items-center gap-3">
            ${renderOnTableStandings(room, gs, isMyTurn)}
            ${renderSidePotsStrip(gs.pots, players)}

            <!-- Stůl pro rozházené kostky -->
            <div class="relative w-full max-w-2xl h-[245px] sm:h-[285px] rounded-2xl border-2 ${gs.isBust
                ? 'border-rose-500/70 bg-rose-950/25'
                : 'border-emerald-400/25 bg-black/25'} shadow-inner overflow-hidden">
                ${trayInnerHtml}
            </div>

            ${keptRowHtml}
            ${selectionBarHtml}
        </div>
    `;

    // --- TLAČÍTKA AKCÍ ---
    if (gs.isBust) {
        ensureBustAutoAdvance(room, gs, isPlayer, isMyTurn);
        const remMs = Math.max(0, activeBustDeadlineMs - Date.now());
        const remSec = Math.ceil(remMs / 1000);
        const pct = Math.max(0, Math.min(100, (remMs / FARKLE_BUST_AUTO_ADVANCE_MS) * 100));

        actions.innerHTML = `
            <div class="w-full max-w-md bg-rose-950/55 border border-rose-500/50 rounded-2xl px-4 py-3 flex flex-col items-center gap-2">
                <p id="farkle-bust-countdown-text" class="text-xs sm:text-sm font-bold text-rose-200 text-center">
                    ${remMs > 0
                        ? `💥 Nic nepadlo — další hráč za <span id="farkle-bust-countdown" class="text-amber-300 font-black tabular-nums">${remSec}</span> s`
                        : 'Předávám tah dalšímu hráči...'}
                </p>
                <div class="w-full h-1.5 rounded-full bg-slate-900/90 overflow-hidden">
                    <div id="farkle-bust-progress" class="h-full bg-gradient-to-r from-rose-500 to-amber-400 transition-all duration-100" style="width:${pct}%"></div>
                </div>
            </div>
        `;
        return;
    }

    if (!isMyTurn) {
        actions.innerHTML = `<p class="text-xs text-emerald-100/75">${isPlayer ? 'Počkej na svůj tah...' : 'Sleduješ hru živě jako divák.'}</p>`;
        return;
    }

    if (gs.phase === 'roll') {
        const canBankHot = (gs.turnTempScore || 0) > 0;
        actions.innerHTML = `
            <button onclick="rollFarkleDice()"
                class="px-8 py-3.5 rounded-2xl bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-slate-950 font-black text-base shadow-2xl transition active:scale-95">
                🎲 Hodit (${remainingPoolCount} ${remainingPoolCount === 1 ? 'kostka' : remainingPoolCount < 5 ? 'kostky' : 'kostek'})
            </button>
            ${canBankHot ? `
                <button onclick="bankFarkleScore()"
                    class="px-6 py-3.5 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-base shadow-xl transition active:scale-95">
                    💾 Zapsat (+${gs.turnTempScore})
                </button>
            ` : ''}
        `;
        return;
    }

    // phase === 'select'
    const rollAgainLabel = isHotNext
        ? '🎲 Házet dál (🔥 znovu 6!)'
        : hasValidSelection
            ? `🎲 Házet dál (${remainingAfterSel} ${remainingAfterSel === 1 ? 'kostka' : remainingAfterSel < 5 ? 'kostky' : 'kostek'})`
            : '🎲 Házet dál';

    const bankLabel = hasValidSelection
        ? `💾 Zapsat (+${bankTotal})`
        : '💾 Zapsat';

    actions.innerHTML = `
        <button onclick="rollAgainFarkle()" ${!hasValidSelection ? 'disabled' : ''}
            class="px-6 py-3.5 rounded-2xl font-black text-sm sm:text-base shadow-xl transition ${hasValidSelection
                ? 'bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-slate-950 active:scale-95'
                : 'bg-slate-700/80 text-slate-400 cursor-not-allowed'}">
            ${rollAgainLabel}
        </button>
        <button onclick="bankFarkleScore()" ${!hasValidSelection ? 'disabled' : ''}
            class="px-6 py-3.5 rounded-2xl font-black text-sm sm:text-base shadow-xl transition ${hasValidSelection
                ? 'bg-emerald-600 hover:bg-emerald-500 text-white active:scale-95'
                : 'bg-slate-700/80 text-slate-400 cursor-not-allowed'}">
            ${bankLabel}
        </button>
    `;
}

// ---------- Lokální výběr kostek + živá synchronizace ostatním ----------

export function toggleFarkleDie(dieId) {
    if (!lastRenderCtx || state.userProfile?.banned) return;
    const { room, isPlayer, isHost } = lastRenderCtx;
    const gs = room.gameState || {};
    const myUid = state.currentUser?.uid;
    if (
        room.status !== 'playing'
        || !isPlayer
        || !(Array.isArray(room.players) ? room.players : []).some(p => p?.uid === myUid)
        || gs.activePlayerUid !== myUid
    ) return;
    if (gs.phase !== 'select' || gs.isBust) return;

    syncLocalSelectionContext(room);
    const dice = gs.dice || [];
    const dieObj = dice.find(d => d.id === dieId);
    if (!dieObj) return;

    if (localSelectedIds.has(dieId)) {
        localSelectedIds.delete(dieId);
    } else {
        const scorableIds = getScorableDieIds(dice);
        if (!scorableIds.has(dieId)) {
            showToast(`Kostka ${dieObj.value} sama o sobě neboduje.`, 'info');
            return;
        }
        localSelectedIds.add(dieId);
    }

    renderKostkyTable(room, isPlayer, isHost);
    scheduleSelectionSync(room);
}
window.toggleFarkleDie = toggleFarkleDie;

export function selectAllScoringFarkleDice() {
    if (!lastRenderCtx || state.userProfile?.banned) return;
    const { room, isPlayer, isHost } = lastRenderCtx;
    const gs = room.gameState || {};
    const myUid = state.currentUser?.uid;
    if (
        room.status !== 'playing'
        || !isPlayer
        || !(Array.isArray(room.players) ? room.players : []).some(p => p?.uid === myUid)
        || gs.activePlayerUid !== myUid
    ) return;
    if (gs.phase !== 'select' || gs.isBust) return;

    syncLocalSelectionContext(room);
    const best = findBestScoringSubset(gs.dice || []);
    localSelectedIds = new Set(best.ids);
    renderKostkyTable(room, isPlayer, isHost);
    scheduleSelectionSync(room);
}
window.selectAllScoringFarkleDice = selectAllScoringFarkleDice;

export function clearFarkleSelection() {
    if (!lastRenderCtx || state.userProfile?.banned) return;
    const { room, isPlayer, isHost } = lastRenderCtx;
    const gs = room.gameState || {};
    const myUid = state.currentUser?.uid;
    if (
        room.status !== 'playing'
        || !isPlayer
        || !(Array.isArray(room.players) ? room.players : []).some(p => p?.uid === myUid)
        || gs.activePlayerUid !== myUid
    ) return;
    if (gs.phase !== 'select' || gs.isBust) return;

    syncLocalSelectionContext(room);
    localSelectedIds = new Set();
    renderKostkyTable(room, isPlayer, isHost);
    scheduleSelectionSync(room);
}
window.clearFarkleSelection = clearFarkleSelection;

// ---------- Herní akce (atomické transakce do Firestore) ----------

export async function rollFarkleDice() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.userProfile?.banned || state.isActionLocked) return;
    const tableId = state.currentRoomId;
    const myUid = state.currentUser.uid;
    cancelSelectionSync();
    state.isActionLocked = true;

    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const uRef = userDoc(myUid);
            const [snap, mySnap] = await Promise.all([tx.get(ref), tx.get(uRef)]);
            if (!snap.exists() || !mySnap.exists()) return { status: 'missing' };

            const myData = mySnap.data();
            if (myData?.banned) return { status: 'banned' };

            const latest = snap.data();
            const players = Array.isArray(latest.players) ? latest.players : [];
            const gs = latest.gameState || {};
            if (latest.status !== 'playing' || latest.gameType !== 'kostky') return { status: 'invalid' };
            if (!players.some(p => p?.uid === myUid)) return { status: 'not_player' };
            if (gs.phase !== 'roll' || gs.activePlayerUid !== myUid) return { status: 'invalid' };

            const keptDice = gs.keptDice || [];
            const diceCount = Math.max(1, 6 - keptDice.length);
            const nextRollNum = (gs.rollNumber || 0) + 1;
            const newDice = generateScatteredDice(diceCount, nextRollNum);
            const isBust = !hasAnyScoringRoll(newDice);
            const myNick = getPlayerNick(players, myUid);

            const chat = [...(Array.isArray(latest.chat) ? latest.chat : []).slice(-38)];
            if (isBust) {
                chat.push({
                    sender: 'Systém',
                    text: `💥 ${myNick} hodil [${newDice.map(d => d.value).join(', ')}] — nic nepadlo (ztrácí ${gs.turnTempScore || 0} b.)!`,
                    time: Date.now(),
                    system: true
                });
            }

            const bustMeta = isBust
                ? createFarkleBustMeta()
                : { bustId: null, bustAdvanceAt: null };

            tx.update(ref, {
                gameState: {
                    ...gs,
                    phase: isBust ? 'bust' : 'select',
                    dice: newDice,
                    rollNumber: nextRollNum,
                    selectedDiceIds: [],
                    isBust,
                    hotDiceBanner: false,
                    bustMessage: isBust ? `Nic nepadlo! Ztrácíš ${gs.turnTempScore || 0} odložených bodů.` : '',
                    ...bustMeta
                },
                chat
            });
            return { status: 'ok' };
        });

        if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba hodu Farkle:', err);
        showToast('Nepodařilo se hodit kostkami.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.rollFarkleDice = rollFarkleDice;

export async function rollAgainFarkle() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.userProfile?.banned || state.isActionLocked) return;
    const room = state.currentRoomData;
    const gsNow = room.gameState || {};
    syncLocalSelectionContext(room);

    const selectedIdsSnapshot = [...localSelectedIds];
    const selectedObjs = (gsNow.dice || []).filter(d => selectedIdsSnapshot.includes(d.id));
    const selEval = evaluateFarkleSelection(selectedObjs.map(d => d.value));

    if (!selEval.valid || selectedObjs.length === 0) {
        showToast('Vyber platnou bodovanou kombinaci (minimálně 1 kostku).', 'error');
        return;
    }

    const tableId = state.currentRoomId;
    const myUid = state.currentUser.uid;
    cancelSelectionSync();
    state.isActionLocked = true;

    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const uRef = userDoc(myUid);
            const [snap, mySnap] = await Promise.all([tx.get(ref), tx.get(uRef)]);
            if (!snap.exists() || !mySnap.exists()) return { status: 'missing' };

            const myData = mySnap.data();
            if (myData?.banned) return { status: 'banned' };

            const latest = snap.data();
            const players = Array.isArray(latest.players) ? latest.players : [];
            const gs = latest.gameState || {};
            if (latest.status !== 'playing' || latest.gameType !== 'kostky') return { status: 'invalid' };
            if (!players.some(p => p?.uid === myUid)) return { status: 'not_player' };
            if (gs.phase !== 'select' || gs.isBust || gs.activePlayerUid !== myUid) return { status: 'invalid' };

            const selSet = new Set(selectedIdsSnapshot);
            const currentDice = gs.dice || [];
            const chosen = currentDice.filter(d => selSet.has(d.id));
            if (chosen.length === 0) return { status: 'invalid' };

            const ev = evaluateFarkleSelection(chosen.map(d => d.value));
            if (!ev.valid) return { status: 'invalid' };

            const nextTemp = (gs.turnTempScore || 0) + ev.score;
            const remainingCount = currentDice.length - chosen.length;
            const isHot = remainingCount === 0;
            const nextRollNum = (gs.rollNumber || 0) + 1;
            const nextKept = isHot ? [] : [...(gs.keptDice || []), ...chosen];
            const nextDice = generateScatteredDice(isHot ? 6 : remainingCount, nextRollNum);
            const isBust = !hasAnyScoringRoll(nextDice);

            const myNick = getPlayerNick(players, myUid);
            const chat = [...(Array.isArray(latest.chat) ? latest.chat : []).slice(-38)];

            if (isHot) {
                chat.push({
                    sender: 'Systém',
                    text: `🔥 ${myNick} využil všech 6 kostek (mezisoučet +${nextTemp} b.) a hází znovu se 6!`,
                    time: Date.now(),
                    system: true
                });
            }
            if (isBust) {
                chat.push({
                    sender: 'Systém',
                    text: `💥 ${myNick} hodil [${nextDice.map(d => d.value).join(', ')}] — nic nepadlo (ztrácí ${nextTemp} b.)!`,
                    time: Date.now(),
                    system: true
                });
            }

            const bustMeta = isBust
                ? createFarkleBustMeta()
                : { bustId: null, bustAdvanceAt: null };

            tx.update(ref, {
                gameState: {
                    ...gs,
                    phase: isBust ? 'bust' : 'select',
                    turnTempScore: nextTemp,
                    keptDice: nextKept,
                    dice: nextDice,
                    selectedDiceIds: [],
                    rollNumber: nextRollNum,
                    isBust,
                    hotDiceBanner: isHot,
                    bustMessage: isBust ? `Nic nepadlo! Ztrácíš ${nextTemp} odložených bodů.` : '',
                    ...bustMeta
                },
                chat
            });
            return { status: 'ok', isHot, isBust };
        });

        if (result?.status === 'ok') {
            localSelectedIds = new Set();
            if (result.isHot) {
                recordChallengeEvent(myUid, 'farkle_hot_dice', 1).catch(() => {});
            }
            if (!result.isBust) {
                recordChallengeEvent(myUid, 'farkle_score_kept', 1).catch(() => {});
            }
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba dalšího hodu Farkle:', err);
        showToast('Nepodařilo se hodit znovu.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.rollAgainFarkle = rollAgainFarkle;

export async function bankFarkleScore() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.userProfile?.banned || state.isActionLocked) return;
    const room = state.currentRoomData;
    const gsNow = room.gameState || {};
    syncLocalSelectionContext(room);

    const selectedIdsSnapshot = [...localSelectedIds];
    if (gsNow.phase === 'select') {
        const chosen = (gsNow.dice || []).filter(d => selectedIdsSnapshot.includes(d.id));
        const ev = evaluateFarkleSelection(chosen.map(d => d.value));
        if (!ev.valid || chosen.length === 0) {
            showToast('Pro zápis označ alespoň 1 bodovanou kostku.', 'error');
            return;
        }
    } else if (!(gsNow.phase === 'roll' && (gsNow.turnTempScore || 0) > 0)) {
        return;
    }

    const tableId = state.currentRoomId;
    const myUid = state.currentUser.uid;
    cancelSelectionSync();
    state.isActionLocked = true;

    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const uRef = userDoc(myUid);
            const [snap, mySnap] = await Promise.all([tx.get(ref), tx.get(uRef)]);
            if (!snap.exists() || !mySnap.exists()) return { status: 'missing' };

            const myData = mySnap.data();
            if (myData?.banned) return { status: 'banned' };

            const latest = snap.data();
            const players = Array.isArray(latest.players) ? latest.players : [];
            const gs = latest.gameState || {};
            if (latest.status !== 'playing' || latest.gameType !== 'kostky') return { status: 'invalid' };
            if (!players.some(p => p?.uid === myUid)) return { status: 'not_player' };
            if (gs.activePlayerUid !== myUid || gs.isBust) return { status: 'invalid' };

            let gained = gs.turnTempScore || 0;
            if (gs.phase === 'select') {
                const selSet = new Set(selectedIdsSnapshot);
                const chosen = (gs.dice || []).filter(d => selSet.has(d.id));
                const ev = evaluateFarkleSelection(chosen.map(d => d.value));
                if (!ev.valid || chosen.length === 0) return { status: 'invalid' };
                gained += ev.score;
            } else if (!(gs.phase === 'roll' && gained > 0)) {
                return { status: 'invalid' };
            }

            const myNick = getPlayerNick(players, myUid);
            const updatedScores = { ...(gs.scores || {}), [myUid]: (gs.scores?.[myUid] || 0) + gained };
            const lastTurnSummary = `✅ ${myNick} zapsal +${gained} bodů (celkem ${updatedScores[myUid]}).`;
            const chat = [...(Array.isArray(latest.chat) ? latest.chat : []).slice(-38), {
                sender: 'Systém',
                text: lastTurnSummary,
                time: Date.now(),
                system: true
            }];

            const transition = computePostTurnTransition(players, gs, myUid, updatedScores, lastTurnSummary, chat);

            if (transition.action === 'finalize') {
                const fin = buildFinalRankingAndPots(players, transition.nextGameState, false);
                const payoutUids = Object.keys(fin.winningsByUid).filter(uid => (Number(fin.winningsByUid[uid]) || 0) > 0);
                const winRank1Set = new Set(fin.winnerUids);
                const readUids = [...new Set([...payoutUids, ...fin.winnerUids, myUid])];
                const uSnaps = await Promise.all(
                    readUids.map(uid => uid === myUid ? Promise.resolve(mySnap) : tx.get(userDoc(uid)))
                );

                readUids.forEach((uid, idx) => {
                    const uSnap = uSnaps[idx];
                    if (!uSnap.exists()) return;
                    const uData = uSnap.data();
                    const won = Math.max(0, Number(fin.winningsByUid[uid]) || 0);
                    let cs = applyChallengeEventToUserData(uData, 'play_game', 1);
                    if (uid === myUid) {
                        cs = applyChallengeEventToUserData({ ...uData, challengeState: cs }, 'farkle_score_kept', 1);
                    }
                    if (winRank1Set.has(uid)) {
                        cs = applyChallengeEventToUserData({ ...uData, challengeState: cs }, 'farkle_win', 1);
                    }
                    tx.update(userDoc(uid), {
                        credits: Math.max(0, Number(uData.credits) || 0) + won,
                        wins: (Number(uData.wins) || 0) + (winRank1Set.has(uid) ? 1 : 0),
                        challengeState: cs
                    });
                });

                transition.chat.push({
                    sender: 'Systém',
                    text: `${fin.summaryText} ${fin.potText}`,
                    time: Date.now(),
                    system: true
                });

                tx.update(ref, {
                    status: 'round_end',
                    gameState: {
                        ...transition.nextGameState,
                        ...createFarkleRoundEndMeta(),
                        phase: 'round_end',
                        activePlayerUid: null,
                        bustId: null,
                        bustAdvanceAt: null,
                        finalRanking: fin.finalRanking,
                        potResults: fin.potResults,
                        winnerUids: fin.winnerUids,
                        summaryText: fin.summaryText
                    },
                    chat: transition.chat
                });
                return {
                    status: 'ok',
                    finalized: true,
                    duelRoom: latest.isDuel ? { ...latest, id: tableId } : null,
                    winnerUids: fin.winnerUids,
                    summaryText: fin.summaryText
                };
            } else {
                const nextCs = applyChallengeEventToUserData(myData, 'farkle_score_kept', 1);
                tx.update(uRef, { challengeState: nextCs });
                tx.update(ref, {
                    gameState: transition.nextGameState,
                    chat: transition.chat
                });
            }
            return { status: 'ok', finalized: false };
        });

        if (result?.status === 'ok') {
            localSelectedIds = new Set();
            if (result.duelRoom) {
                finalizeDuelMatch(result.duelRoom, {
                    winnerUids: result.winnerUids || [],
                    summaryText: result.summaryText || 'Duel Farkle skončil.'
                });
            }
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba zápisu bodů Farkle:', err);
        showToast('Nepodařilo se zapsat body.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.bankFarkleScore = bankFarkleScore;

function resolveTiebreakStep(players, gs, tiebreakRolls, tiebreakScoresSeq, tiebreakSumSeq, tiebreakHistory, chat) {
    const reachedUids = (gs.tiebreakReachedUids || gs.tiebreakParticipants || [])
        .filter(uid => players.some(p => p.uid === uid));
    const activeSet = new Set(reachedUids);
    const participants = (gs.tiebreakParticipants || []).filter(uid => activeSet.has(uid));
    const curLevel = gs.tiebreakLevel || 1;
    const curGroupRound = gs.tiebreakGroupRound || 1;

    const cleanPending = (gs.tiebreakGroupsPending || [])
        .map(g => (Array.isArray(g?.uids) ? g.uids : []).filter(uid => activeSet.has(uid)))
        .filter(uids => uids.length >= 2);

    const activeTied = findTiedGroups(participants, tiebreakScoresSeq);

    if (activeTied.length > 0 && curGroupRound < MAX_TIEBREAK_ROUNDS) {
        const nextGroup = activeTied[0];
        const nextPending = [...activeTied.slice(1), ...cleanPending].map(uids => ({ uids }));
        const sameGroup = nextGroup.length === participants.length
            && nextGroup.every(u => participants.includes(u));
        const nextGroupRound = sameGroup ? curGroupRound + 1 : 1;

        chat.push({
            sender: 'Systém',
            text: `⚔️ Další shoda (${nextGroup.map(u => getPlayerNick(players, u)).join(' & ')})! Pokračuje rozhoz kolem ${curLevel + 1}.`,
            time: Date.now(),
            system: true
        });
        return {
            finalize: false,
            nextGameState: {
                ...gs,
                tiebreakReachedUids: reachedUids,
                tiebreakParticipants: nextGroup,
                tiebreakGroupsPending: nextPending,
                tiebreakLevel: curLevel + 1,
                tiebreakGroupRound: nextGroupRound,
                tiebreakRolls: {},
                tiebreakScoresSeq,
                tiebreakSumSeq,
                tiebreakHistory,
                activePlayerUid: nextGroup[0]
            }
        };
    }

    if (cleanPending.length > 0) {
        const nextGroup = cleanPending[0];
        const restPending = cleanPending.slice(1).map(uids => ({ uids }));

        chat.push({
            sender: 'Systém',
            text: `⚔️ Rozhoz pokračuje pro další nerozhodnou skupinu: ${nextGroup.map(u => getPlayerNick(players, u)).join(' & ')}!`,
            time: Date.now(),
            system: true
        });
        return {
            finalize: false,
            nextGameState: {
                ...gs,
                tiebreakReachedUids: reachedUids,
                tiebreakParticipants: nextGroup,
                tiebreakGroupsPending: restPending,
                tiebreakLevel: curLevel + 1,
                tiebreakGroupRound: 1,
                tiebreakRolls: {},
                tiebreakScoresSeq,
                tiebreakSumSeq,
                tiebreakHistory,
                activePlayerUid: nextGroup[0]
            }
        };
    }

    const stillTied = findTiedGroups(reachedUids, tiebreakScoresSeq);
    return {
        finalize: true,
        useSumTiebreak: stillTied.length > 0,
        nextGameState: {
            ...gs,
            tiebreakReachedUids: reachedUids,
            tiebreakParticipants: participants,
            tiebreakGroupsPending: [],
            tiebreakRolls,
            tiebreakScoresSeq,
            tiebreakSumSeq,
            tiebreakHistory
        }
    };
}

export async function rollFarkleTiebreak() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.userProfile?.banned || state.isActionLocked) return;
    const tableId = state.currentRoomId;
    const myUid = state.currentUser.uid;
    state.isActionLocked = true;

    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const uRef = userDoc(myUid);
            const [snap, mySnap] = await Promise.all([tx.get(ref), tx.get(uRef)]);
            if (!snap.exists() || !mySnap.exists()) return { status: 'missing' };

            const myData = mySnap.data();
            if (myData?.banned) return { status: 'banned' };

            const latest = snap.data();
            const players = Array.isArray(latest.players) ? latest.players : [];
            const gs = latest.gameState || {};
            const participants = Array.isArray(gs.tiebreakParticipants) ? gs.tiebreakParticipants : [];
            if (latest.status !== 'playing' || latest.gameType !== 'kostky') return { status: 'invalid' };
            if (!players.some(p => p?.uid === myUid)) return { status: 'not_player' };
            if (gs.phase !== 'tiebreak' || gs.activePlayerUid !== myUid || !participants.includes(myUid)) {
                return { status: 'invalid' };
            }
            if (gs.tiebreakRolls?.[myUid]) return { status: 'invalid' };

            const myNick = getPlayerNick(players, myUid);
            const diceObjs = generateScatteredDice(6, (gs.tiebreakLevel || 1) * 100);
            const diceVals = diceObjs.map(d => d.value);
            const best = findBestScoringSubset(diceObjs);
            const sum = diceVals.reduce((a, b) => a + b, 0);

            const tiebreakRolls = {
                ...(gs.tiebreakRolls || {}),
                [myUid]: { dice: diceVals, score: best.score, label: best.label, sum }
            };
            const tiebreakScoresSeq = {
                ...(gs.tiebreakScoresSeq || {}),
                [myUid]: [...(gs.tiebreakScoresSeq?.[myUid] || []), best.score]
            };
            const tiebreakSumSeq = {
                ...(gs.tiebreakSumSeq || {}),
                [myUid]: [...(gs.tiebreakSumSeq?.[myUid] || []), sum]
            };

            const chat = [...(Array.isArray(latest.chat) ? latest.chat : []).slice(-38), {
                sender: 'Systém',
                text: `⚔️ ${myNick} hodil v rozhozu [${diceVals.join(', ')}] = ${best.score} b. (${best.label}).`,
                time: Date.now(),
                system: true
            }];

            const nextUnrolled = participants.find(uid => !tiebreakRolls[uid]);

            if (nextUnrolled) {
                tx.update(ref, {
                    gameState: {
                        ...gs,
                        tiebreakRolls,
                        tiebreakScoresSeq,
                        tiebreakSumSeq,
                        activePlayerUid: nextUnrolled
                    },
                    chat
                });
                return { status: 'ok' };
            }

            // Všichni v aktuální skupině rozhozu už hodili
            const historyEntry = {
                level: gs.tiebreakLevel || 1,
                rolls: participants.map(uid => ({
                    uid,
                    nickname: getPlayerNick(players, uid),
                    dice: tiebreakRolls[uid]?.dice || [],
                    score: tiebreakRolls[uid]?.score || 0,
                    label: tiebreakRolls[uid]?.label || 'Nic (0 b.)',
                    sum: tiebreakRolls[uid]?.sum || 0
                }))
            };
            const tiebreakHistory = [...(gs.tiebreakHistory || []), historyEntry];

            const step = resolveTiebreakStep(
                players,
                gs,
                tiebreakRolls,
                tiebreakScoresSeq,
                tiebreakSumSeq,
                tiebreakHistory,
                chat
            );

            if (!step.finalize) {
                tx.update(ref, {
                    gameState: step.nextGameState,
                    chat
                });
                return { status: 'ok' };
            }

            // Rozhoz je dokončen (při vyčerpání MAX_TIEBREAK_ROUNDS rozhodne součet ok)
            const fin = buildFinalRankingAndPots(players, step.nextGameState, step.useSumTiebreak);
            const payoutUids = Object.keys(fin.winningsByUid).filter(uid => (Number(fin.winningsByUid[uid]) || 0) > 0);
            const winRank1Set = new Set(fin.winnerUids);
            const readUids = [...new Set([...payoutUids, ...fin.winnerUids])];
            const uSnaps = await Promise.all(
                readUids.map(uid => uid === myUid ? Promise.resolve(mySnap) : tx.get(userDoc(uid)))
            );

            readUids.forEach((uid, idx) => {
                const uSnap = uSnaps[idx];
                if (!uSnap.exists()) return;
                const uData = uSnap.data();
                const won = Math.max(0, Number(fin.winningsByUid[uid]) || 0);
                tx.update(userDoc(uid), {
                        credits: Math.max(0, Number(uData.credits) || 0) + won,
                        wins: (Number(uData.wins) || 0) + (winRank1Set.has(uid) ? 1 : 0),
                        challengeState: (() => {
                            let cs = applyChallengeEventToUserData(uData, 'play_game', 1);
                            if (winRank1Set.has(uid)) {
                                cs = applyChallengeEventToUserData({ ...uData, challengeState: cs }, 'farkle_win', 1);
                            }
                            return cs;
                        })()
                    });
            });

            chat.push({
                sender: 'Systém',
                text: `${fin.summaryText} ${fin.potText}`,
                time: Date.now(),
                system: true
            });

            tx.update(ref, {
                status: 'round_end',
                gameState: {
                    ...step.nextGameState,
                    ...createFarkleRoundEndMeta(),
                    phase: 'round_end',
                    activePlayerUid: null,
                    bustId: null,
                    bustAdvanceAt: null,
                    finalRanking: fin.finalRanking,
                    potResults: fin.potResults,
                    winnerUids: fin.winnerUids,
                    summaryText: fin.summaryText,
                    lastTurnSummary: 'Rozhoz dokončen — pořadí na prvních místech určeno.'
                },
                chat
            });
            return {
                status: 'ok',
                duelRoom: latest.isDuel ? { ...latest, id: tableId } : null,
                winnerUids: fin.winnerUids,
                summaryText: fin.summaryText
            };
        });

        if (result?.status === 'ok' && result.duelRoom) {
            finalizeDuelMatch(result.duelRoom, {
                winnerUids: result.winnerUids || [],
                summaryText: result.summaryText || 'Duel Farkle skončil.'
            });
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba rozhozu Farkle:', err);
        showToast('Nepodařilo se hodit rozhoz.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.rollFarkleTiebreak = rollFarkleTiebreak;

// Synchronní přechod při odchodu hráče uprostřed rozehraného Farkle (voláno uvnitř transakce v js/room.js)
export function buildFarkleLeaveTransition(room, targetUid, remainingPlayers, chat) {
    const gs = room.gameState || {};
    const origPlayers = room.players || [];
    const remainingSet = new Set(remainingPlayers.map(p => p.uid));

    const updatedScores = { ...(gs.scores || {}) };
    const updatedPots = (gs.pots || []).map(pt => ({
        ...pt,
        eligibleUids: (pt.eligibleUids || []).filter(uid => remainingSet.has(uid))
    }));
    const updatedPlayed = (gs.playedThisRound || []).filter(uid => remainingSet.has(uid));

    const baseGs = {
        ...gs,
        scores: updatedScores,
        pots: updatedPots,
        playedThisRound: updatedPlayed
    };

    const makeFinalizeResult = (finalGs, useSumTiebreak = false) => {
        const fin = buildFinalRankingAndPots(remainingPlayers, finalGs, useSumTiebreak);
        const nextChat = [...chat, {
            sender: 'Systém',
            text: `${fin.summaryText} ${fin.potText}`,
            time: Date.now(),
            system: true
        }];
        return {
            status: 'round_end',
            gameState: {
                ...finalGs,
                ...createFarkleRoundEndMeta(),
                phase: 'round_end',
                activePlayerUid: null,
                bustId: null,
                bustAdvanceAt: null,
                finalRanking: fin.finalRanking,
                potResults: fin.potResults,
                winnerUids: fin.winnerUids,
                summaryText: fin.summaryText
            },
            chat: nextChat,
            winningsByUid: fin.winningsByUid,
            winnerUids: fin.winnerUids
        };
    };

    // Odchod během rozhozu
    if (gs.phase === 'tiebreak') {
        const tiebreakReachedUids = (gs.tiebreakReachedUids || []).filter(uid => remainingSet.has(uid));
        const tiebreakParticipants = (gs.tiebreakParticipants || []).filter(uid => remainingSet.has(uid));
        const tiebreakGroupsPending = (gs.tiebreakGroupsPending || [])
            .map(g => ({ uids: (Array.isArray(g?.uids) ? g.uids : []).filter(uid => remainingSet.has(uid)) }))
            .filter(g => g.uids.length >= 2);
        const tiebreakRolls = { ...(gs.tiebreakRolls || {}) };
        delete tiebreakRolls[targetUid];

        const nextGs = {
            ...baseGs,
            tiebreakReachedUids,
            tiebreakParticipants,
            tiebreakGroupsPending,
            tiebreakRolls
        };

        if (tiebreakReachedUids.length <= 1) {
            return makeFinalizeResult(nextGs, false);
        }

        if (tiebreakParticipants.length >= 2) {
            const nextUnrolled = tiebreakParticipants.find(uid => !tiebreakRolls[uid]);
            if (nextUnrolled) {
                return {
                    status: 'playing',
                    gameState: {
                        ...nextGs,
                        activePlayerUid: gs.activePlayerUid === targetUid ? nextUnrolled : gs.activePlayerUid
                    },
                    chat,
                    winningsByUid: null,
                    winnerUids: []
                };
            }
        }

        // Všichni zbývající v aktivní skupině dohodili nebo v ní zůstal nejvýše 1 hráč
        const tiebreakHistory = [...(gs.tiebreakHistory || [])];
        const recordedRolls = tiebreakParticipants
            .filter(uid => Boolean(tiebreakRolls[uid]))
            .map(uid => ({
                uid,
                nickname: getPlayerNick(remainingPlayers, uid),
                dice: tiebreakRolls[uid].dice || [],
                score: tiebreakRolls[uid].score || 0,
                label: tiebreakRolls[uid].label || 'Nic (0 b.)',
                sum: tiebreakRolls[uid].sum || 0
            }));
        if (recordedRolls.length > 0) {
            tiebreakHistory.push({
                level: gs.tiebreakLevel || 1,
                rolls: recordedRolls
            });
        }

        const step = resolveTiebreakStep(
            remainingPlayers,
            nextGs,
            tiebreakRolls,
            { ...(gs.tiebreakScoresSeq || {}) },
            { ...(gs.tiebreakSumSeq || {}) },
            tiebreakHistory,
            chat
        );

        if (step.finalize) {
            return makeFinalizeResult(step.nextGameState, step.useSumTiebreak);
        }

        return {
            status: 'playing',
            gameState: step.nextGameState,
            chat,
            winningsByUid: null,
            winnerUids: []
        };
    }

    // Odchod během normální hry (zachováme pořadí tahů podle původního seznamu hráčů)
    const playedSet = new Set(updatedPlayed);
    const unavailableSet = new Set([
        ...playedSet,
        ...origPlayers.filter(p => !remainingSet.has(p.uid)).map(p => p.uid)
    ]);
    const nextFromOrig = pickNextUnplayedUid(origPlayers, targetUid, unavailableSet);
    const nextUnplayedUid = nextFromOrig || remainingPlayers.find(p => !playedSet.has(p.uid))?.uid || null;

    if (!nextUnplayedUid) {
        if (gs.finalRoundActive) {
            const reached = remainingPlayers.filter(p => (updatedScores[p.uid] || 0) >= (gs.targetScore || FARKLE_TARGET));
            if (reached.length >= 2) {
                const reachedUids = reached.map(p => p.uid);
                return {
                    status: 'playing',
                    gameState: {
                        ...baseGs,
                        ...createCleanTurnFields(reachedUids[0]),
                        phase: 'tiebreak',
                        tiebreakParticipants: reachedUids,
                        tiebreakReachedUids: reachedUids,
                        tiebreakGroupsPending: [],
                        tiebreakLevel: 1,
                        tiebreakGroupRound: 1,
                        tiebreakRolls: {},
                        tiebreakScoresSeq: {},
                        tiebreakSumSeq: {},
                        tiebreakHistory: []
                    },
                    chat,
                    winningsByUid: null,
                    winnerUids: []
                };
            }
            return makeFinalizeResult(baseGs, false);
        }

        return {
            status: 'playing',
            gameState: {
                ...baseGs,
                ...createCleanTurnFields(remainingPlayers[0].uid),
                roundNumber: (gs.roundNumber || 1) + 1,
                playedThisRound: []
            },
            chat,
            winningsByUid: null,
            winnerUids: []
        };
    }

    if (gs.activePlayerUid === targetUid) {
        return {
            status: 'playing',
            gameState: {
                ...baseGs,
                ...createCleanTurnFields(nextUnplayedUid),
                lastTurnSummary: 'Hráč na tahu opustil stůl — pokračuje další hráč.'
            },
            chat,
            winningsByUid: null,
            winnerUids: []
        };
    }

    return {
        status: 'playing',
        gameState: baseGs,
        chat,
        winningsByUid: null,
        winnerUids: []
    };
}