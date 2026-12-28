import { db, runTransaction, roomDoc, userDoc } from '../firebase.js';
import { state, MACHACEK_ORDER } from '../state.js';
import {
    escapeHtml,
    renderDiceSVG,
    getPlayerDiceSkin,
    formatMachacekValue,
    getMachacekRank,
    getMachacekLabel,
    showToast
} from '../utils.js';
import { renderHostPreGameControls } from '../room.js';
import { applyChallengeEventToUserData } from '../challenges.js';
import { finalizeDuelMatch } from '../duels.js';

function diceSvgForUid(uid, value, animate = false, sizeClass) {
    const skin = getPlayerDiceSkin(uid, 'machacek');
    return renderDiceSVG(value, animate, sizeClass, skin);
}


function isValidDiceRoll(roll) {
    return Array.isArray(roll)
        && roll.length === 2
        && roll.every(n => Number.isInteger(n) && n >= 1 && n <= 6);
}

function parseValidMachacekValue(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    const num = Number(raw);
    return Number.isFinite(num) && MACHACEK_ORDER.includes(num) ? num : null;
}

function getSafeAliveUids(raw) {
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw.filter(uid => typeof uid === 'string' && uid.length > 0))];
}

function getPlayerDisplayName(players, uid, fallback = 'Hráč') {
    return state.allUsersMap?.[uid]?.nickname
        || players.find(p => p?.uid === uid)?.nickname
        || fallback;
}

function isValidMachacekDeclaration(val, prevVal) {
    if (val === null) return false;
    if (prevVal === null) return true;
    if (prevVal === 21) return val === 21;
    const nextRank = getMachacekRank(val);
    const prevRank = getMachacekRank(prevVal);
    return nextRank >= 0 && prevRank >= 0 && nextRank > prevRank;
}

function bindMachacekEvents() {
    const actions = document.getElementById('table-actions-area');
    if (!actions || actions.dataset.machacekBound === '1') return;
    actions.dataset.machacekBound = '1';
    actions.addEventListener('click', (e) => {
        if (state.currentRoomData?.gameType !== 'machacek') return;
        const btn = e.target.closest('button[data-machacek-action]');
        if (!btn || btn.disabled || !actions.contains(btn)) return;
        const action = btn.dataset.machacekAction;
        if (action === 'roll') rollMachacekSecret();
        else if (action === 'believe') believeMachacek();
        else if (action === 'doubt') doubtMachacek();
        else if (action === 'declare') declareMachacekRoll(Number(btn.dataset.value));
    });
}

export function renderMachacekTable(room, isPlayer, isHost) {
    const statusText = document.getElementById('table-status-text');
    const center = document.getElementById('table-center-content');
    const actions = document.getElementById('table-actions-area');
    if (!statusText || !center || !actions || !room || !state.currentUser) return;

    bindMachacekEvents();

    const gs = room.gameState && typeof room.gameState === 'object' ? room.gameState : {};
    const players = Array.isArray(room.players) ? room.players : [];

    if (room.status === 'waiting') {
        statusText.textContent = players.length < 2
            ? 'Čekání na alespoň 2 hráče ke stolu...'
            : 'Všichni připraveni! Správce stolu může spustit Macháčka.';
        center.innerHTML = `
            <div class="text-center space-y-3 max-w-md">
                <div class="flex items-center justify-center gap-4">
                    ${diceSvgForUid(state.currentUser?.uid, 2)} ${diceSvgForUid(state.currentUser?.uid, 1)}
                </div>
                <p class="text-sm text-emerald-100/90">
                    Hoď tajně 2 kostkami, nahlas vyšší hodnotu (nebo blafuj!). Další hráč buď <strong>věří</strong> a hází výš, nebo <strong>nevěří</strong> a odhalí kostky. Poslední ve hře bere celý bank!
                </p>
            </div>
        `;
        actions.innerHTML = renderHostPreGameControls(room, isHost, '🃏 Zahájit Macháčka');
        return;
    }

    if (room.status === 'round_end') {
        statusText.textContent = gs.summaryText || 'Hra skončila!';
        center.innerHTML = `
            <div class="text-center space-y-3 bg-black/40 border border-amber-400/40 rounded-2xl p-5 max-w-lg w-full">
                <div class="text-4xl">🏆</div>
                <p class="text-lg font-extrabold text-amber-300">${escapeHtml(gs.summaryText || 'Konec kola!')}</p>
                ${gs.lastRevealMessage ? `<p class="text-xs text-slate-300">${escapeHtml(gs.lastRevealMessage)}</p>` : ''}
            </div>
        `;
        actions.innerHTML = renderHostPreGameControls(room, isHost, '🔄 Další hra Macháčka');
        return;
    }

    // Probíhající hra (playing)
    const activeName = getPlayerDisplayName(players, gs.activePlayerUid);
    const declarerName = getPlayerDisplayName(players, gs.lastDeclarerUid);
    const isMyTurn = Boolean(isPlayer && gs.activePlayerUid === state.currentUser.uid);
    const phase = gs.phase || 'roll';
    const prevVal = parseValidMachacekValue(gs.declaredValue);
    const hasDeclared = prevVal !== null;
    const declaredLabel = hasDeclared ? getMachacekLabel(prevVal) : '';

    if (phase === 'roll') {
        statusText.textContent = isMyTurn
            ? '🎲 Jsi na tahu — hoď tajně kostkami pod kelímkem!'
            : `⏳ ${activeName} se chystá hodit kostkami...`;
    } else if (phase === 'declare') {
        statusText.textContent = isMyTurn
            ? '🗣️ Vidíš svůj tajný hod — nahlas hodnotu (pravdu nebo blaf)!'
            : `🤫 ${activeName} se dívá pod kelímek a vymýšlí hlášku...`;
    } else if (hasDeclared) {
        statusText.textContent = isMyTurn
            ? `🤔 ${declarerName} nahlásil ${declaredLabel}. Věříš mu, nebo ne?`
            : `⏳ ${activeName} se rozhoduje, zda věří hlášce ${declaredLabel}...`;
    } else {
        statusText.textContent = '⚠️ Čekání na platnou hlášku předchozího hráče...';
    }

    const revealBanner = gs.lastRevealMessage
        ? `<div class="px-4 py-2 rounded-xl bg-black/45 border border-white/15 text-xs text-amber-200 text-center max-w-lg">${escapeHtml(gs.lastRevealMessage)}</div>`
        : '';

    const hasValidPendingRoll = isValidDiceRoll(gs.pendingRoll);
    let tableVisual = '';
    if (phase === 'declare' && isMyTurn) {
        if (hasValidPendingRoll) {
            const realVal = parseValidMachacekValue(formatMachacekValue(gs.pendingRoll[0], gs.pendingRoll[1]));
            const realLabel = realVal !== null ? getMachacekLabel(realVal) : '—';
            tableVisual = `
                <div class="bg-black/50 border border-amber-400/50 rounded-2xl p-5 text-center space-y-3 max-w-md w-full">
                    <p class="text-xs uppercase tracking-wider text-amber-300 font-bold">🤫 Tvůj tajný hod (ostatní ho nevidí)</p>
                    <div class="flex items-center justify-center gap-4">
                        ${diceSvgForUid(gs.activePlayerUid, gs.pendingRoll[0], true)}
                        ${diceSvgForUid(gs.activePlayerUid, gs.pendingRoll[1], true)}
                    </div>
                    <p class="text-base font-extrabold text-white">Padlo ti: <span class="text-amber-300">${escapeHtml(realLabel)}</span></p>
                </div>
            `;
        } else {
            tableVisual = `
                <div class="bg-black/50 border border-rose-500/40 rounded-2xl p-5 text-center space-y-2 max-w-md w-full">
                    <p class="text-sm font-bold text-rose-300">Nepodařilo se načíst tvůj tajný hod.</p>
                </div>
            `;
        }
    } else {
        tableVisual = `
            <div class="bg-black/40 border border-white/10 rounded-2xl p-5 text-center space-y-2.5 max-w-md w-full">
                <div class="text-5xl">🥤</div>
                ${hasDeclared
                    ? `<p class="text-xs text-slate-300">${escapeHtml(declarerName)} nahlásil:</p>
                       <p class="text-2xl font-black text-amber-300">${escapeHtml(declaredLabel)}</p>`
                    : `<p class="text-sm text-emerald-100/80">Nový rozhoz — pod kelímkem zatím nic není.</p>`}
            </div>
        `;
    }

    center.innerHTML = `${revealBanner}${tableVisual}`;

    if (!isMyTurn) {
        actions.innerHTML = `<p class="text-xs text-emerald-100/75">${isPlayer ? 'Sleduj soupeře a čekej na svůj tah...' : 'Sleduješ Macháčka jako divák.'}</p>`;
        return;
    }

    if (phase === 'roll') {
        actions.innerHTML = `
            <button type="button" data-machacek-action="roll"
                class="px-7 py-3.5 rounded-2xl bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-slate-950 font-black text-base shadow-2xl transition active:scale-95">
                🎲 Hodit tajně pod kelímkem
            </button>
        `;
    } else if (phase === 'decide') {
        if (!hasDeclared) {
            actions.innerHTML = '<p class="text-xs text-rose-300">Chybí platná hláška k vyhodnocení — zkus obnovit stránku.</p>';
            return;
        }
        actions.innerHTML = `
            <button type="button" data-machacek-action="believe"
                class="px-6 py-3.5 rounded-2xl bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 text-white font-black text-sm sm:text-base shadow-xl transition active:scale-95">
                ✅ Věřím (hodím výš)
            </button>
            <button type="button" data-machacek-action="doubt"
                class="px-6 py-3.5 rounded-2xl bg-gradient-to-r from-rose-600 to-rose-500 hover:from-rose-500 hover:to-rose-400 text-white font-black text-sm sm:text-base shadow-xl transition active:scale-95">
                🚨 Nevěřím! (Odhalit)
            </button>
        `;
    } else if (phase === 'declare') {
        const allowedValues = MACHACEK_ORDER.filter(v => isValidMachacekDeclaration(v, prevVal));
        if (!hasValidPendingRoll || allowedValues.length === 0) {
            actions.innerHTML = '<p class="text-xs text-rose-300">Neplatný stav hodu — zkus obnovit stránku.</p>';
            return;
        }

        const realVal = parseValidMachacekValue(formatMachacekValue(gs.pendingRoll[0], gs.pendingRoll[1]));
        const canDeclareReal = realVal !== null && allowedValues.includes(realVal);
        const bluffHint = prevVal === 21
            ? 'Tvůj hod nestačí — musíš zablafovat Macháčka (21)!'
            : 'Tvůj hod nestačí — musíš zablafovat vyšší hodnotu!';

        actions.innerHTML = `
            <div class="w-full max-w-xl bg-black/45 border border-white/15 rounded-2xl p-3.5 space-y-2.5">
                <p class="text-xs font-bold text-center text-emerald-200">Vyber hodnotu, kterou nahlásíš soupeřům:</p>
                ${canDeclareReal ? `
                    <div class="text-center">
                        <button type="button" data-machacek-action="declare" data-value="${escapeHtml(realVal)}"
                            class="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-sm shadow transition active:scale-95">
                            ✅ Říct pravdu: ${escapeHtml(getMachacekLabel(realVal))}
                        </button>
                    </div>
                ` : `<p class="text-[11px] text-rose-300 text-center font-semibold">${escapeHtml(bluffHint)}</p>`}
                <div class="flex flex-wrap items-center justify-center gap-1.5 pt-1">
                    ${allowedValues.map(v => `
                        <button type="button" data-machacek-action="declare" data-value="${escapeHtml(v)}"
                            class="px-2.5 py-1.5 rounded-lg text-xs font-bold border transition ${v === realVal
                                ? 'bg-emerald-600/40 border-emerald-400 text-emerald-200'
                                : v === 21
                                    ? 'bg-amber-500/25 border-amber-400 text-amber-200 hover:bg-amber-500/40'
                                    : 'bg-slate-900/90 border-slate-700 text-slate-200 hover:border-amber-400'}">
                            ${v === 21 ? '21 🔥' : escapeHtml(v)}
                        </button>
                    `).join('')}
                </div>
            </div>
        `;
    }
}

export async function rollMachacekSecret() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.userProfile?.banned || state.isActionLocked) return;

    const roomId = state.currentRoomId;
    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const rRef = roomDoc(roomId);
            const uRef = userDoc(myUid);
            const [snap, uSnap] = await Promise.all([tx.get(rRef), tx.get(uRef)]);
            if (!snap.exists() || !uSnap.exists()) return { status: 'missing' };

            const room = snap.data();
            const uData = uSnap.data();
            if (uData.banned) return { status: 'banned' };

            const gs = room.gameState && typeof room.gameState === 'object' ? room.gameState : {};
            const players = Array.isArray(room.players) ? room.players : [];
            const alive = getSafeAliveUids(gs.aliveUids);
            if (
                room.status !== 'playing'
                || room.gameType !== 'machacek'
                || gs.activePlayerUid !== myUid
                || (gs.phase || 'roll') !== 'roll'
                || !players.some(p => p?.uid === myUid)
                || !alive.includes(myUid)
            ) {
                return { status: 'invalid_state' };
            }

            const d1 = Math.floor(Math.random() * 6) + 1;
            const d2 = Math.floor(Math.random() * 6) + 1;
            tx.update(rRef, {
                gameState: {
                    ...gs,
                    phase: 'declare',
                    pendingRoll: [d1, d2]
                }
            });
            return { status: 'ok' };
        });

        if (result?.status === 'round_end' && result.duelRoom) {
            finalizeDuelMatch(result.duelRoom, {
                winnerUids: result.winnerUids || [],
                summaryText: result.summaryText || 'Duel Macháček skončil.'
            });
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba hodu v Macháčkovi:', err);
        showToast('Nepodařilo se hodit kostkami.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.rollMachacekSecret = rollMachacekSecret;

export async function believeMachacek() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.userProfile?.banned || state.isActionLocked) return;

    const roomId = state.currentRoomId;
    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const rRef = roomDoc(roomId);
            const uRef = userDoc(myUid);
            const [snap, uSnap] = await Promise.all([tx.get(rRef), tx.get(uRef)]);
            if (!snap.exists() || !uSnap.exists()) return { status: 'missing' };

            const room = snap.data();
            const uData = uSnap.data();
            if (uData.banned) return { status: 'banned' };

            const gs = room.gameState && typeof room.gameState === 'object' ? room.gameState : {};
            const players = Array.isArray(room.players) ? room.players : [];
            const alive = getSafeAliveUids(gs.aliveUids);
            if (
                room.status !== 'playing'
                || room.gameType !== 'machacek'
                || gs.activePlayerUid !== myUid
                || gs.phase !== 'decide'
                || !players.some(p => p?.uid === myUid)
                || !alive.includes(myUid)
                || alive.length < 2
                || parseValidMachacekValue(gs.declaredValue) === null
            ) {
                return { status: 'invalid_state' };
            }

            const d1 = Math.floor(Math.random() * 6) + 1;
            const d2 = Math.floor(Math.random() * 6) + 1;
            const nick = uData.nickname || state.userProfile?.nickname || 'Hráč';
            const baseChat = Array.isArray(room.chat) ? room.chat : [];
            const chat = [...baseChat.slice(-38), {
                sender: 'Systém',
                text: `✅ ${nick} věří a hází pod kelímkem...`,
                time: Date.now(),
                system: true
            }];

            tx.update(rRef, {
                gameState: {
                    ...gs,
                    phase: 'declare',
                    pendingRoll: [d1, d2]
                },
                chat
            });
            return { status: 'ok' };
        });

        if (result?.status === 'round_end' && result.duelRoom) {
            finalizeDuelMatch(result.duelRoom, {
                winnerUids: result.winnerUids || [],
                summaryText: result.summaryText || 'Duel Macháček skončil.'
            });
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba Věřím v Macháčkovi:', err);
        showToast('Nepodařilo se provést tah.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.believeMachacek = believeMachacek;

export async function declareMachacekRoll(declaredVal) {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.userProfile?.banned || state.isActionLocked) return;

    const val = parseValidMachacekValue(declaredVal);
    if (val === null) {
        showToast('Neplatná hodnota hlášky.', 'error');
        return;
    }

    const roomId = state.currentRoomId;
    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const rRef = roomDoc(roomId);
            const uRef = userDoc(myUid);
            const [snap, uSnap] = await Promise.all([tx.get(rRef), tx.get(uRef)]);
            if (!snap.exists() || !uSnap.exists()) return { status: 'missing' };

            const room = snap.data();
            const uData = uSnap.data();
            if (uData.banned) return { status: 'banned' };

            const gs = room.gameState && typeof room.gameState === 'object' ? room.gameState : {};
            const players = Array.isArray(room.players) ? room.players : [];
            const alive = getSafeAliveUids(gs.aliveUids);
            if (
                room.status !== 'playing'
                || room.gameType !== 'machacek'
                || gs.activePlayerUid !== myUid
                || gs.phase !== 'declare'
                || !isValidDiceRoll(gs.pendingRoll)
                || !players.some(p => p?.uid === myUid)
                || !alive.includes(myUid)
                || alive.length < 2
            ) {
                return { status: 'invalid_state' };
            }

            const hasRawPrev = gs.declaredValue !== null && gs.declaredValue !== undefined && gs.declaredValue !== '';
            const prevVal = parseValidMachacekValue(gs.declaredValue);
            if (hasRawPrev && prevVal === null) {
                return { status: 'invalid_state' };
            }
            if (!isValidMachacekDeclaration(val, prevVal)) {
                return { status: 'too_low', prevVal };
            }

            const actualRoll = [gs.pendingRoll[0], gs.pendingRoll[1]];
            const actualValue = parseValidMachacekValue(formatMachacekValue(actualRoll[0], actualRoll[1]));
            if (actualValue === null) {
                return { status: 'invalid_state' };
            }

            const myIdx = alive.indexOf(myUid);
            const nextUid = alive[(myIdx + 1) % alive.length];
            const nick = uData.nickname || state.userProfile?.nickname || 'Hráč';
            const baseChat = Array.isArray(room.chat) ? room.chat : [];
            const chat = [...baseChat.slice(-38), {
                sender: 'Systém',
                text: `🗣️ ${nick} hlásí: ${getMachacekLabel(val)}!`,
                time: Date.now(),
                system: true
            }];

            tx.update(rRef, {
                gameState: {
                    ...gs,
                    actualRoll,
                    actualValue,
                    pendingRoll: null,
                    declaredValue: val,
                    lastDeclarerUid: myUid,
                    activePlayerUid: nextUid,
                    phase: 'decide',
                    lastRevealMessage: ''
                },
                chat
            });
            return { status: 'ok' };
        });

        if (result?.status === 'too_low') {
            showToast(
                result.prevVal === 21
                    ? 'Po Macháčkovi (21) můžeš nahlásit jen 21!'
                    : 'Musíš nahlásit vyšší hodnotu než předchozí hráč!',
                'error'
            );
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        } else if (result?.status === 'invalid_state') {
            showToast('Hlášku nelze provést v aktuálním stavu hry.', 'error');
        }
    } catch (err) {
        console.error('Chyba hlášení v Macháčkovi:', err);
        showToast('Nepodařilo se nahlásit hodnotu.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.declareMachacekRoll = declareMachacekRoll;

export async function doubtMachacek() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.userProfile?.banned || state.isActionLocked) return;

    const roomId = state.currentRoomId;
    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const rRef = roomDoc(roomId);
            const uRef = userDoc(myUid);
            const [snap, uSnap] = await Promise.all([tx.get(rRef), tx.get(uRef)]);
            if (!snap.exists() || !uSnap.exists()) return { status: 'missing' };

            const room = snap.data();
            const uData = uSnap.data();
            if (uData.banned) return { status: 'banned' };

            const gs = room.gameState && typeof room.gameState === 'object' ? room.gameState : {};
            const players = Array.isArray(room.players) ? room.players : [];
            const alive = getSafeAliveUids(gs.aliveUids);
            const declarerUid = gs.lastDeclarerUid;
            const declaredVal = parseValidMachacekValue(gs.declaredValue);
            const actualVal = parseValidMachacekValue(gs.actualValue)
                ?? (isValidDiceRoll(gs.actualRoll)
                    ? parseValidMachacekValue(formatMachacekValue(gs.actualRoll[0], gs.actualRoll[1]))
                    : null);

            if (
                room.status !== 'playing'
                || room.gameType !== 'machacek'
                || gs.activePlayerUid !== myUid
                || gs.phase !== 'decide'
                || !players.some(p => p?.uid === myUid)
                || !alive.includes(myUid)
                || !declarerUid
                || declarerUid === myUid
                || !alive.includes(declarerUid)
                || declaredVal === null
                || actualVal === null
            ) {
                return { status: 'invalid_state' };
            }

            const declarerName = getPlayerDisplayName(players, declarerUid);
            const doubterName = uData.nickname || state.userProfile?.nickname || 'Hráč';
            const declarerToldTruth = getMachacekRank(actualVal) >= getMachacekRank(declaredVal);

            const loserUid = declarerToldTruth ? myUid : declarerUid;
            const loserName = declarerToldTruth ? doubterName : declarerName;
            const revealMsg = declarerToldTruth
                ? `🚨 ${doubterName} nevěřil, ale ${declarerName} opravdu měl ${getMachacekLabel(actualVal)} (hlásil ${getMachacekLabel(declaredVal)})! Vypadává ${loserName}.`
                : `🚨 ${doubterName} odhalil blaf! ${declarerName} hlásil ${getMachacekLabel(declaredVal)}, ale hodil jen ${getMachacekLabel(actualVal)}. Vypadává ${loserName}!`;

            const now = Date.now();
            const nextAlive = alive.filter(id => id !== loserUid);
            const baseChat = Array.isArray(room.chat) ? room.chat : [];
            const chat = [...baseChat.slice(-37), {
                sender: 'Systém',
                text: revealMsg,
                time: now,
                system: true
            }];

            if (nextAlive.length <= 1) {
                const winnerUid = nextAlive[0] || null;
                const pot = Math.max(0, Number(room.pot) || 0);
                const allPlayerUids = [...new Set(players.map(p => p?.uid).filter(Boolean))];
                const readUids = [...new Set([...allPlayerUids, ...(winnerUid ? [winnerUid] : [])])];
                const uSnaps = await Promise.all(
                    readUids.map(uid => uid === myUid ? Promise.resolve(uSnap) : tx.get(userDoc(uid)))
                );
                const snapByUid = new Map(readUids.map((uid, idx) => [uid, uSnaps[idx]]));

                const winnerData = winnerUid && snapByUid.get(winnerUid)?.exists()
                    ? snapByUid.get(winnerUid).data()
                    : null;
                const winnerName = winnerData?.nickname || getPlayerDisplayName(players, winnerUid);
                const wonByReveal = Boolean(winnerUid && winnerUid === myUid && !declarerToldTruth);

                readUids.forEach((uid) => {
                    const snapItem = snapByUid.get(uid);
                    if (!snapItem?.exists()) return;
                    const pData = snapItem.data();
                    let cs = applyChallengeEventToUserData(pData, 'play_game', 1);
                    if (uid === winnerUid) {
                        cs = applyChallengeEventToUserData({ ...pData, challengeState: cs }, 'machacek_win', 1);
                        if (wonByReveal) {
                            cs = applyChallengeEventToUserData({ ...pData, challengeState: cs }, 'machacek_reveal_win', 1);
                        }
                        tx.update(userDoc(uid), {
                            credits: (Number(pData.credits) || 0) + pot,
                            wins: (Number(pData.wins) || 0) + 1,
                            challengeState: cs
                        });
                    } else {
                        tx.update(userDoc(uid), { challengeState: cs });
                    }
                });

                const summaryText = `🏆 ${winnerName} vyhrál Macháčka a bere celý bank ${pot} 🪙!`;
                chat.push({
                    sender: 'Systém',
                    text: summaryText,
                    time: now + 1,
                    system: true
                });

                tx.update(rRef, {
                    status: 'round_end',
                    gameState: {
                        ...gs,
                        aliveUids: nextAlive,
                        activePlayerUid: null,
                        pendingRoll: null,
                        actualRoll: null,
                        actualValue: null,
                        declaredValue: null,
                        lastDeclarerUid: null,
                        lastRevealMessage: revealMsg,
                        summaryText,
                        winnerUid,
                        winnerUids: winnerUid ? [winnerUid] : []
                    },
                    pot: 0,
                    chat
                });
                return {
                    status: 'round_end',
                    duelRoom: room.isDuel ? { ...room, id: roomId } : null,
                    winnerUids: winnerUid ? [winnerUid] : [],
                    summaryText
                };
            }

            const starterUid = declarerToldTruth
                ? (nextAlive.includes(declarerUid) ? declarerUid : nextAlive[0])
                : (nextAlive.includes(myUid) ? myUid : nextAlive[0]);

            tx.update(rRef, {
                gameState: {
                    ...gs,
                    aliveUids: nextAlive,
                    activePlayerUid: starterUid,
                    phase: 'roll',
                    pendingRoll: null,
                    actualRoll: null,
                    actualValue: null,
                    declaredValue: null,
                    lastDeclarerUid: null,
                    lastRevealMessage: revealMsg
                },
                chat
            });
            return { status: 'ok' };
        });

        if (result?.status === 'round_end' && result.duelRoom) {
            finalizeDuelMatch(result.duelRoom, {
                winnerUids: result.winnerUids || [],
                summaryText: result.summaryText || 'Duel Macháček skončil.'
            });
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        } else if (result?.status === 'invalid_state') {
            showToast('Kostky nelze odhalit v aktuálním stavu hry.', 'error');
        }
    } catch (err) {
        console.error('Chyba Nevěřím v Macháčkovi:', err);
        showToast('Nepodařilo se odhalit kostky.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.doubtMachacek = doubtMachacek;