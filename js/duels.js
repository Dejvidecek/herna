// Privátní 1v1 duely — pozvánka, přijetí, privátní stůl mimo lobby, historie po dohrání

import {
    db,
    runTransaction,
    addDoc,
    getDocs,
    onSnapshot,
    query,
    where,
    orderBy,
    limit,
    duelsCol,
    duelDoc,
    roomDoc,
    userDoc,
    matchHistoryCol,
    deleteDoc
} from './firebase.js';
import { state, createDefaultTableData, FIXED_TABLES_CONFIG, normalizeFarkleBet } from './state.js';
import { escapeHtml, showToast } from './utils.js';
import { recordChallengeEvent } from './challenges.js';

const DUEL_INVITE_TTL_MS = 90_000;
let unsubscribeIncomingDuels = null;
let unsubscribeOutgoingDuels = null;

function gameConfigForType(gameType) {
    return FIXED_TABLES_CONFIG.find(t => t.gameType === gameType) || FIXED_TABLES_CONFIG[0];
}

function makePrivateRoomId(duelId) {
    return `duel_${duelId}`;
}

function buildPrivateRoomPayload(duel, cfg) {
    const base = createDefaultTableData(cfg);
    return {
        ...base,
        name: `⚔️ Duel: ${duel.player1Nick || 'Hráč'} vs ${duel.player2Nick || 'Hráč'}`,
        isPrivate: true,
        isDuel: true,
        duelId: duel.id,
        bet: duel.bet || base.bet,
        hostUid: duel.player1Uid,
        status: 'waiting',
        players: [
            {
                uid: duel.player1Uid,
                nickname: duel.player1Nick || 'Hráč',
                avatar: duel.player1Avatar || '😊',
                ready: false
            },
            {
                uid: duel.player2Uid,
                nickname: duel.player2Nick || 'Hráč',
                avatar: duel.player2Avatar || '😊',
                ready: false
            }
        ],
        spectators: [],
        seatHeartbeats: {
            [duel.player1Uid]: Date.now(),
            [duel.player2Uid]: Date.now()
        },
        chat: [{
            sender: 'Systém',
            text: `Soukromý duel 1v1 — ${cfg.name}. Po dohrání se oba vrátíte do lobby a výsledek se uloží do historie.`,
            time: Date.now(),
            system: true
        }],
        createdAt: Date.now()
    };
}

/** Otevře modal pro výzvu hráče na duel */
export function openDuelChallengeModal(targetUid) {
    if (!state.currentUser || !targetUid || targetUid === state.currentUser.uid) return;
    const target = state.allUsersMap?.[targetUid];
    if (!target) {
        showToast('Hráč nebyl nalezen.', 'error');
        return;
    }
    if (target.banned) {
        showToast('Tento hráč je zabanovaný.', 'error');
        return;
    }

    const nameEl = document.getElementById('duel-target-name');
    if (nameEl) nameEl.textContent = target.nickname || 'Hráč';

    const uidEl = document.getElementById('duel-target-uid');
    if (uidEl) uidEl.value = targetUid;

    const gameSelect = document.getElementById('duel-game-type');
    if (gameSelect) gameSelect.value = 'kostky';

    const betSelect = document.getElementById('duel-bet');
    if (betSelect) betSelect.value = '2';

    document.getElementById('duel-challenge-modal')?.classList.remove('hidden');
}
window.openDuelChallengeModal = openDuelChallengeModal;

export function closeDuelChallengeModal() {
    document.getElementById('duel-challenge-modal')?.classList.add('hidden');
}
window.closeDuelChallengeModal = closeDuelChallengeModal;

/** Odešle pozvánku do kolekce duels */
export async function sendDuelChallenge() {
    const myUid = state.currentUser?.uid;
    if (!myUid) return;

    const targetUid = document.getElementById('duel-target-uid')?.value;
    if (!targetUid || targetUid === myUid) {
        showToast('Neplatný soupeř.', 'error');
        return;
    }

    const gameType = document.getElementById('duel-game-type')?.value || 'kostky';
    if (gameType === 'automat') {
        showToast('Duel u automatu není podporován — zvol Farkle nebo Macháčka.', 'error');
        return;
    }

    const bet = normalizeFarkleBet(document.getElementById('duel-bet')?.value || 2);
    const myCredits = Math.max(0, Number(state.userProfile?.credits) || 0);
    if (myCredits < bet) {
        showToast('Nemáš dost kreditů na zvolenou sázku.', 'error');
        return;
    }

    const target = state.allUsersMap?.[targetUid];
    if (!target) {
        showToast('Soupeř už není online v seznamu hráčů.', 'error');
        return;
    }

    try {
        await addDoc(duelsCol(), {
            status: 'pending',
            gameType,
            bet,
            player1Uid: myUid,
            player1Nick: state.userProfile?.nickname || 'Hráč',
            player1Avatar: state.userProfile?.avatar || '😊',
            player2Uid: targetUid,
            player2Nick: target.nickname || 'Hráč',
            player2Avatar: target.avatar || '😊',
            roomId: null,
            createdAt: Date.now(),
            expiresAt: Date.now() + DUEL_INVITE_TTL_MS
        });
        closeDuelChallengeModal();
        showToast(`Výzva odeslána hráči ${target.nickname || 'Hráč'}.`, 'success');
    } catch (err) {
        console.error('Chyba odeslání duelu:', err);
        showToast('Nepodařilo se odeslat výzvu.', 'error');
    }
}
window.sendDuelChallenge = sendDuelChallenge;

/** Přijetí pozvánky — vytvoří privátní room a oba hráče tam posadí */
export async function acceptDuel(duelId) {
    const myUid = state.currentUser?.uid;
    if (!myUid || !duelId) return;

    try {
        let roomId = null;
        await runTransaction(db, async (tx) => {
            const dRef = duelDoc(duelId);
            const dSnap = await tx.get(dRef);
            if (!dSnap.exists()) throw new Error('Pozvánka už neexistuje');
            const duel = { id: dSnap.id, ...dSnap.data() };

            if (duel.status !== 'pending') throw new Error('Pozvánka už není platná');
            if (duel.player2Uid !== myUid) throw new Error('Tato výzva není pro tebe');
            if (duel.expiresAt && Date.now() > Number(duel.expiresAt)) {
                tx.update(dRef, { status: 'expired' });
                throw new Error('Pozvánka vypršela');
            }

            const [p1Snap, p2Snap] = await Promise.all([
                tx.get(userDoc(duel.player1Uid)),
                tx.get(userDoc(duel.player2Uid))
            ]);
            const p1Data = p1Snap.exists() ? p1Snap.data() : null;
            const p2Data = p2Snap.exists() ? p2Snap.data() : null;
            if (!p1Data || p1Data.banned) throw new Error('Vyzyvatel není dostupný');
            if (!p2Data || p2Data.banned) throw new Error('Tvůj účet není dostupný');

            const bet = Number(duel.bet) || 2;
            if ((Number(p2Data.credits) || 0) < bet) {
                throw new Error(`Nemáš dost kreditů na sázku ${bet} 🪙`);
            }
            if ((Number(p1Data.credits) || 0) < bet) {
                tx.update(dRef, { status: 'cancelled' });
                throw new Error('Soupeř už nemá dost kreditů na tuto sázku');
            }

            const cfg = gameConfigForType(duel.gameType);
            roomId = makePrivateRoomId(duelId);
            const roomPayload = buildPrivateRoomPayload(duel, cfg);

            // Sázky pro Farkle (každý má svou)
            if (duel.gameType === 'kostky') {
                roomPayload.playerBets = {
                    [duel.player1Uid]: duel.bet,
                    [duel.player2Uid]: duel.bet
                };
                roomPayload.readyUids = [];
            }

            tx.set(roomDoc(roomId), roomPayload);
            tx.update(dRef, {
                status: 'active',
                roomId,
                acceptedAt: Date.now()
            });
        });

        if (roomId) {
            showToast('Duel přijat! Přesměrovávám ke stolu…', 'success');
            const { openRoomView } = await import('./room.js');
            openRoomView(roomId);
        }
    } catch (err) {
        console.error('Chyba přijetí duelu:', err);
        showToast(err?.message || 'Nepodařilo se přijmout duel.', 'error');
    }
}
window.acceptDuel = acceptDuel;

export async function declineDuel(duelId) {
    const myUid = state.currentUser?.uid;
    if (!myUid || !duelId) return;
    try {
        await runTransaction(db, async (tx) => {
            const dRef = duelDoc(duelId);
            const dSnap = await tx.get(dRef);
            if (!dSnap.exists()) return;
            const duel = dSnap.data();
            if (duel.player2Uid !== myUid && duel.player1Uid !== myUid) return;
            if (duel.status !== 'pending') return;
            tx.update(dRef, { status: 'declined', declinedAt: Date.now() });
        });
        showToast('Výzva odmítnuta.', 'info');
    } catch (err) {
        console.error(err);
        showToast('Nepodařilo se odmítnout výzvu.', 'error');
    }
}
window.declineDuel = declineDuel;

export async function cancelDuel(duelId) {
    const myUid = state.currentUser?.uid;
    if (!myUid || !duelId) return;
    try {
        await runTransaction(db, async (tx) => {
            const dRef = duelDoc(duelId);
            const dSnap = await tx.get(dRef);
            if (!dSnap.exists()) return;
            const duel = dSnap.data();
            if (duel.player1Uid !== myUid) return;
            if (duel.status !== 'pending') return;
            tx.delete(dRef);
        });
        showToast('Výzva zrušena.', 'info');
    } catch (err) {
        console.error(err);
    }
}
window.cancelDuel = cancelDuel;

/**
 * Po skončení duelové hry (volá se z kostky/machacek při finalize).
 * Uloží historii, označí duel jako finished, oba hráče vrátí do lobby.
 */
export async function finalizeDuelMatch(room, result = {}) {
    if (!room?.isDuel || !room.duelId) return;

    const duelId = room.duelId;
    const roomId = room.id;
    const playerUids = (room.players || []).map(p => p.uid).filter(Boolean);
    const winnerUids = Array.isArray(result.winnerUids) ? result.winnerUids : [];
    const summaryText = result.summaryText || 'Duel skončil.';

    try {
        // Atomicky označíme duel jako finished — zabrání duplicitní historii a dvojím výzvám
        let didMarkFinished = false;
        await runTransaction(db, async (tx) => {
            const dRef = duelDoc(duelId);
            const dSnap = await tx.get(dRef);
            if (!dSnap.exists()) return;
            if (dSnap.data()?.status === 'finished') return;
            tx.update(dRef, {
                status: 'finished',
                winnerUids,
                summaryText,
                finishedAt: Date.now()
            });
            didMarkFinished = true;
        });
        if (!didMarkFinished) return;

        // Historie
        await addDoc(matchHistoryCol(), {
            type: 'duel',
            gameType: room.gameType,
            duelId,
            roomId,
            playerUids,
            players: (room.players || []).map(p => ({
                uid: p.uid,
                nickname: p.nickname || 'Hráč',
                avatar: p.avatar || '😊'
            })),
            winnerUids,
            summaryText,
            bet: room.bet || 0,
            finishedAt: Date.now()
        });

        // Challenge: duel_win pro vítěze (play_game už počítá samotná hra)
        for (const wUid of winnerUids) {
            recordChallengeEvent(wUid, 'duel_win', 1).catch(() => {});
        }

        // Po krátké pauze vyčisti room a vrať hráče do lobby
        setTimeout(async () => {
            try {
                // Odstraň oba hráče / smaž privátní room
                const { removePlayerFromTableById, leaveRoomLocal } = await import('./room.js');
                for (const uid of playerUids) {
                    try {
                        await removePlayerFromTableById(roomId, uid, null);
                    } catch (_) { /* ignore */ }
                }
                try {
                    await deleteDoc(roomDoc(roomId));
                } catch (_) { /* ignore */ }

                if (state.currentRoomId === roomId) {
                    leaveRoomLocal();
                    showToast(`Duel skončil: ${summaryText}`, 'gold');
                }
            } catch (err) {
                console.error('Úklid duel roomu:', err);
            }
        }, 4500);
    } catch (err) {
        console.error('finalizeDuelMatch:', err);
    }
}

/** Listener na příchozí / odchozí pozvánky */
export function startDuelListeners() {
    stopDuelListeners();
    const myUid = state.currentUser?.uid;
    if (!myUid) return;

    const incomingQ = query(
        duelsCol(),
        where('player2Uid', '==', myUid),
        where('status', '==', 'pending'),
        limit(10)
    );
    unsubscribeIncomingDuels = onSnapshot(incomingQ, (snap) => {
        const list = [];
        snap.forEach(docSnap => {
            const d = { id: docSnap.id, ...docSnap.data() };
            if (d.expiresAt && Date.now() > Number(d.expiresAt)) return;
            list.push(d);
        });
        renderIncomingDuels(list);

        // Auto-join pokud duel právě přešel na active a máme roomId
    }, err => console.error('incoming duels:', err));

    const outgoingQ = query(
        duelsCol(),
        where('player1Uid', '==', myUid),
        where('status', 'in', ['pending', 'active']),
        limit(10)
    );
    unsubscribeOutgoingDuels = onSnapshot(outgoingQ, (snap) => {
        snap.forEach(docSnap => {
            const d = { id: docSnap.id, ...docSnap.data() };
            // Když soupeř přijal — přesměruj challengera ke stolu (nebo upozorni, pokud už je v jiné místnosti)
            if (d.status === 'active' && d.roomId && state.currentRoomId !== d.roomId) {
                if (!state.currentRoomId) {
                    showToast('Soupeř přijal duel! Připojuji…', 'success');
                    import('./room.js').then(({ openRoomView }) => openRoomView(d.roomId));
                } else {
                    showToast(`⚔️ ${d.player2Nick || 'Soupeř'} přijal tvůj duel! Opusť aktuální stůl pro připojení.`, 'gold');
                }
            }
        });
        renderOutgoingDuels(snap.docs.map(s => ({ id: s.id, ...s.data() })));
    }, err => console.error('outgoing duels:', err));
}

export function stopDuelListeners() {
    if (unsubscribeIncomingDuels) {
        unsubscribeIncomingDuels();
        unsubscribeIncomingDuels = null;
    }
    if (unsubscribeOutgoingDuels) {
        unsubscribeOutgoingDuels();
        unsubscribeOutgoingDuels = null;
    }
}

function renderIncomingDuels(list) {
    const box = document.getElementById('duel-incoming-list');
    if (!box) return;

    if (!list.length) {
        box.innerHTML = '';
        box.classList.add('hidden');
        return;
    }
    box.classList.remove('hidden');
    box.innerHTML = list.map(d => {
        const gameLabel = d.gameType === 'machacek' ? 'Macháček' : 'Farkle';
        return `
            <div class="rounded-xl border border-amber-500/40 bg-amber-950/40 p-3 flex flex-wrap items-center justify-between gap-2">
                <div class="min-w-0">
                    <p class="text-sm font-extrabold text-amber-100">
                        ⚔️ ${escapeHtml(d.player1Nick || 'Hráč')} tě vyzývá
                    </p>
                    <p class="text-[11px] text-amber-200/80">${gameLabel} • sázka ${Number(d.bet) || 2} 💰</p>
                </div>
                <div class="flex gap-1.5">
                    <button type="button" onclick="acceptDuel('${escapeHtml(d.id)}')"
                        class="px-3 py-1.5 rounded-lg text-xs font-extrabold bg-emerald-600 hover:bg-emerald-500 text-white">
                        Přijmout
                    </button>
                    <button type="button" onclick="declineDuel('${escapeHtml(d.id)}')"
                        class="px-3 py-1.5 rounded-lg text-xs font-extrabold bg-slate-700 hover:bg-slate-600 text-slate-200">
                        Odmítnout
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

function renderOutgoingDuels(list) {
    const box = document.getElementById('duel-outgoing-list');
    if (!box) return;
    const pending = list.filter(d => d.status === 'pending');
    if (!pending.length) {
        box.innerHTML = '';
        box.classList.add('hidden');
        return;
    }
    box.classList.remove('hidden');
    box.innerHTML = pending.map(d => {
        const gameLabel = d.gameType === 'machacek' ? 'Macháček' : 'Farkle';
        return `
            <div class="rounded-xl border border-slate-700 bg-slate-900/70 p-2.5 flex items-center justify-between gap-2">
                <p class="text-xs text-slate-300">
                    Čeká se na <strong class="text-white">${escapeHtml(d.player2Nick || 'Hráč')}</strong>
                    (${gameLabel}, ${Number(d.bet) || 2} 💰)
                </p>
                <button type="button" onclick="cancelDuel('${escapeHtml(d.id)}')"
                    class="px-2 py-1 rounded-lg text-[11px] font-bold bg-rose-900/50 text-rose-200 hover:bg-rose-800">
                    Zrušit
                </button>
            </div>
        `;
    }).join('');
}

/** Načte historii duelů pro profil */
export async function loadMatchHistoryForUser(uid, max = 20) {
    if (!uid) return [];
    try {
        // Jednoduchý query — bez composite indexu filtrujeme client-side
        const q = query(matchHistoryCol(), orderBy('finishedAt', 'desc'), limit(80));
        const snap = await getDocs(q);
        const out = [];
        snap.forEach(docSnap => {
            const d = { id: docSnap.id, ...docSnap.data() };
            if (Array.isArray(d.playerUids) && d.playerUids.includes(uid)) {
                out.push(d);
            }
        });
        return out.slice(0, max);
    } catch (err) {
        console.error('loadMatchHistoryForUser:', err);
        return [];
    }
}

export async function renderProfileMatchHistory() {
    const box = document.getElementById('profile-match-history');
    if (!box || !state.currentUser) return;
    box.innerHTML = '<p class="text-xs text-slate-500">Načítám historii…</p>';
    const items = await loadMatchHistoryForUser(state.currentUser.uid);
    if (!items.length) {
        box.innerHTML = '<p class="text-xs text-slate-500">Zatím žádné odehrané duely.</p>';
        return;
    }
    box.innerHTML = items.map(h => {
        const names = (h.players || []).map(p => escapeHtml(p.nickname || 'Hráč')).join(' vs ');
        const won = (h.winnerUids || []).includes(state.currentUser.uid);
        const gameLabel = h.gameType === 'machacek' ? 'Macháček' : 'Farkle';
        const when = h.finishedAt
            ? new Date(h.finishedAt).toLocaleString('cs-CZ', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
            : '';
        return `
            <div class="rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2 flex items-center justify-between gap-2">
                <div class="min-w-0">
                    <p class="text-xs font-bold text-white truncate">${names}</p>
                    <p class="text-[10px] text-slate-400">${gameLabel} • ${when}</p>
                </div>
                <span class="text-[11px] font-extrabold ${won ? 'text-emerald-400' : 'text-slate-400'}">${won ? 'Výhra' : 'Prohra'}</span>
            </div>
        `;
    }).join('');
}
window.renderProfileMatchHistory = renderProfileMatchHistory;
