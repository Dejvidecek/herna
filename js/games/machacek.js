import { readUser, writeRoomUpdate, writeUserUpdate } from '../firebase.js';
import { state, MACHACEK_ORDER } from '../state.js';
import {
    escapeHtml,
    renderDiceSVG,
    formatMachacekValue,
    getMachacekRank,
    getMachacekLabel,
    showToast
} from '../utils.js';
import { renderHostPreGameControls } from '../room.js';

export function renderMachacekTable(room, isPlayer, isHost) {
    const statusText = document.getElementById('table-status-text');
    const center = document.getElementById('table-center-content');
    const actions = document.getElementById('table-actions-area');
    const gs = room.gameState || {};
    const players = room.players || [];

    if (room.status === 'waiting') {
        statusText.textContent = players.length < 2
            ? 'Čekání na alespoň 2 hráče ke stolu...'
            : 'Všichni připraveni! Správce stolu může spustit Macháčka.';
        center.innerHTML = `
            <div class="text-center space-y-3 max-w-md">
                <div class="flex items-center justify-center gap-4">
                    ${renderDiceSVG(2)} ${renderDiceSVG(1)}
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
    const activePlayer = players.find(p => p.uid === gs.activePlayerUid);
    const activeName = state.allUsersMap[gs.activePlayerUid]?.nickname || activePlayer?.nickname || 'Hráč';
    const declarerPlayer = players.find(p => p.uid === gs.lastDeclarerUid);
    const declarerName = state.allUsersMap[gs.lastDeclarerUid]?.nickname || declarerPlayer?.nickname || 'Hráč';
    const isMyTurn = isPlayer && gs.activePlayerUid === state.currentUser.uid;
    const phase = gs.phase || 'roll';

    if (phase === 'roll') {
        statusText.textContent = isMyTurn
            ? '🎲 Jsi na tahu — hoď tajně kostkami pod kelímkem!'
            : `⏳ ${activeName} se chystá hodit kostkami...`;
    } else if (phase === 'declare') {
        statusText.textContent = isMyTurn
            ? '🗣️ Vidíš svůj tajný hod — nahlas hodnotu (pravdu nebo blaf)!'
            : `🤫 ${activeName} se dívá pod kelímek a vymýšlí hlášku...`;
    } else {
        statusText.textContent = isMyTurn
            ? `🤔 ${declarerName} nahlásil ${getMachacekLabel(gs.declaredValue)}. Věříš mu, nebo ne?`
            : `⏳ ${activeName} se rozhoduje, zda věří hlášce ${getMachacekLabel(gs.declaredValue)}...`;
    }

    const revealBanner = gs.lastRevealMessage
        ? `<div class="px-4 py-2 rounded-xl bg-black/45 border border-white/15 text-xs text-amber-200 text-center max-w-lg">${escapeHtml(gs.lastRevealMessage)}</div>`
        : '';

    let tableVisual = '';
    if (phase === 'declare' && isMyTurn && Array.isArray(gs.pendingRoll)) {
        const realVal = formatMachacekValue(gs.pendingRoll[0], gs.pendingRoll[1]);
        tableVisual = `
            <div class="bg-black/50 border border-amber-400/50 rounded-2xl p-5 text-center space-y-3 max-w-md w-full">
                <p class="text-xs uppercase tracking-wider text-amber-300 font-bold">🤫 Tvůj tajný hod (ostatní ho nevidí)</p>
                <div class="flex items-center justify-center gap-4">
                    ${renderDiceSVG(gs.pendingRoll[0], true)}
                    ${renderDiceSVG(gs.pendingRoll[1], true)}
                </div>
                <p class="text-base font-extrabold text-white">Padlo ti: <span class="text-amber-300">${getMachacekLabel(realVal)}</span></p>
            </div>
        `;
    } else {
        tableVisual = `
            <div class="bg-black/40 border border-white/10 rounded-2xl p-5 text-center space-y-2.5 max-w-md w-full">
                <div class="text-5xl">🥤</div>
                ${gs.declaredValue
                    ? `<p class="text-xs text-slate-300">${escapeHtml(declarerName)} nahlásil:</p>
                       <p class="text-2xl font-black text-amber-300">${getMachacekLabel(gs.declaredValue)}</p>`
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
            <button onclick="rollMachacekSecret()"
                class="px-7 py-3.5 rounded-2xl bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-slate-950 font-black text-base shadow-2xl transition active:scale-95">
                🎲 Hodit tajně pod kelímkem
            </button>
        `;
    } else if (phase === 'decide') {
        actions.innerHTML = `
            <button onclick="believeMachacek()"
                class="px-6 py-3.5 rounded-2xl bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 text-white font-black text-sm sm:text-base shadow-xl transition active:scale-95">
                ✅ Věřím (hodím výš)
            </button>
            <button onclick="doubtMachacek()"
                class="px-6 py-3.5 rounded-2xl bg-gradient-to-r from-rose-600 to-rose-500 hover:from-rose-500 hover:to-rose-400 text-white font-black text-sm sm:text-base shadow-xl transition active:scale-95">
                🚨 Nevěřím! (Odhalit)
            </button>
        `;
    } else if (phase === 'declare') {
        const prevVal = gs.declaredValue;
        const prevRank = prevVal ? getMachacekRank(prevVal) : -1;
        const allowedValues = MACHACEK_ORDER.filter(v => {
            const r = getMachacekRank(v);
            if (prevVal === 21) return v === 21;
            return r > prevRank;
        });
        const realVal = Array.isArray(gs.pendingRoll) ? formatMachacekValue(gs.pendingRoll[0], gs.pendingRoll[1]) : null;
        const canDeclareReal = realVal && allowedValues.includes(realVal);

        actions.innerHTML = `
            <div class="w-full max-w-xl bg-black/45 border border-white/15 rounded-2xl p-3.5 space-y-2.5">
                <p class="text-xs font-bold text-center text-emerald-200">Vyber hodnotu, kterou nahlásíš soupeřům:</p>
                ${canDeclareReal ? `
                    <div class="text-center">
                        <button onclick="declareMachacekRoll(${realVal})"
                            class="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-sm shadow transition active:scale-95">
                            ✅ Říct pravdu: ${getMachacekLabel(realVal)}
                        </button>
                    </div>
                ` : '<p class="text-[11px] text-rose-300 text-center font-semibold">Tvůj hod nestačí — musíš zablafovat vyšší hodnotu!</p>'}
                <div class="flex flex-wrap items-center justify-center gap-1.5 pt-1">
                    ${allowedValues.map(v => `
                        <button onclick="declareMachacekRoll(${v})"
                            class="px-2.5 py-1.5 rounded-lg text-xs font-bold border transition ${v === realVal
                                ? 'bg-emerald-600/40 border-emerald-400 text-emerald-200'
                                : v === 21
                                    ? 'bg-amber-500/25 border-amber-400 text-amber-200 hover:bg-amber-500/40'
                                    : 'bg-slate-900/90 border-slate-700 text-slate-200 hover:border-amber-400'}">
                            ${v === 21 ? '21 🔥' : v}
                        </button>
                    `).join('')}
                </div>
            </div>
        `;
    }
}

export async function rollMachacekSecret() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.isActionLocked) return;
    const room = state.currentRoomData;
    const gs = room.gameState || {};
    if (room.status !== 'playing' || room.gameType !== 'machacek' || gs.activePlayerUid !== state.currentUser.uid || gs.phase !== 'roll') return;

    state.isActionLocked = true;
    try {
        const d1 = Math.floor(Math.random() * 6) + 1;
        const d2 = Math.floor(Math.random() * 6) + 1;
        await writeRoomUpdate(state.currentRoomId, {
            gameState: {
                ...gs,
                phase: 'declare',
                pendingRoll: [d1, d2]
            }
        });
    } catch (err) {
        console.error("Chyba hodu v Macháčkovi:", err);
        showToast("Nepodařilo se hodit kostkami.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.rollMachacekSecret = rollMachacekSecret;

export async function believeMachacek() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.isActionLocked) return;
    const room = state.currentRoomData;
    const gs = room.gameState || {};
    if (room.status !== 'playing' || room.gameType !== 'machacek' || gs.activePlayerUid !== state.currentUser.uid || gs.phase !== 'decide') return;

    state.isActionLocked = true;
    try {
        const d1 = Math.floor(Math.random() * 6) + 1;
        const d2 = Math.floor(Math.random() * 6) + 1;
        const chat = [...(room.chat || []).slice(-38), {
            sender: 'Systém',
            text: `✅ ${state.userProfile.nickname} věří a hází pod kelímkem...`,
            time: Date.now(),
            system: true
        }];
        await writeRoomUpdate(state.currentRoomId, {
            gameState: {
                ...gs,
                phase: 'declare',
                pendingRoll: [d1, d2]
            },
            chat
        });
    } catch (err) {
        console.error("Chyba Věřím v Macháčkovi:", err);
        showToast("Nepodařilo se provést tah.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.believeMachacek = believeMachacek;

export async function declareMachacekRoll(declaredVal) {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.isActionLocked) return;
    const room = state.currentRoomData;
    const gs = room.gameState || {};
    if (room.status !== 'playing' || room.gameType !== 'machacek' || gs.activePlayerUid !== state.currentUser.uid || gs.phase !== 'declare') return;
    if (!Array.isArray(gs.pendingRoll)) return;

    const val = Number(declaredVal);
    const prevVal = gs.declaredValue;
    if (prevVal && prevVal !== 21 && getMachacekRank(val) <= getMachacekRank(prevVal)) {
        showToast("Musíš nahlásit vyšší hodnotu než předchozí hráč!", "error");
        return;
    }

    state.isActionLocked = true;
    try {
        const alive = gs.aliveUids || [];
        const myIdx = alive.indexOf(state.currentUser.uid);
        const nextUid = alive[(myIdx + 1) % alive.length];
        const actualValue = formatMachacekValue(gs.pendingRoll[0], gs.pendingRoll[1]);

        const chat = [...(room.chat || []).slice(-38), {
            sender: 'Systém',
            text: `🗣️ ${state.userProfile.nickname} hlásí: ${getMachacekLabel(val)}!`,
            time: Date.now(),
            system: true
        }];

        await writeRoomUpdate(state.currentRoomId, {
            gameState: {
                ...gs,
                actualRoll: gs.pendingRoll,
                actualValue,
                pendingRoll: null,
                declaredValue: val,
                lastDeclarerUid: state.currentUser.uid,
                activePlayerUid: nextUid,
                phase: 'decide',
                lastRevealMessage: ''
            },
            chat
        });
    } catch (err) {
        console.error("Chyba hlášení v Macháčkovi:", err);
        showToast("Nepodařilo se nahlásit hodnotu.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.declareMachacekRoll = declareMachacekRoll;

export async function doubtMachacek() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.isActionLocked) return;
    const room = state.currentRoomData;
    const gs = room.gameState || {};
    if (room.status !== 'playing' || room.gameType !== 'machacek' || gs.activePlayerUid !== state.currentUser.uid || gs.phase !== 'decide') return;

    state.isActionLocked = true;
    try {
        const players = room.players || [];
        const declarerUid = gs.lastDeclarerUid;
        const declarerName = state.allUsersMap[declarerUid]?.nickname || players.find(p => p.uid === declarerUid)?.nickname || 'Hráč';
        const doubterName = state.userProfile.nickname;

        const actualVal = gs.actualValue;
        const declaredVal = gs.declaredValue;
        const declarerToldTruth = getMachacekRank(actualVal) >= getMachacekRank(declaredVal);

        const loserUid = declarerToldTruth ? state.currentUser.uid : declarerUid;
        const loserName = declarerToldTruth ? doubterName : declarerName;
        const revealMsg = declarerToldTruth
            ? `🚨 ${doubterName} nevěřil, ale ${declarerName} opravdu měl ${getMachacekLabel(actualVal)} (hlásil ${getMachacekLabel(declaredVal)})! Vypadává ${loserName}.`
            : `🚨 ${doubterName} odhalil blaf! ${declarerName} hlásil ${getMachacekLabel(declaredVal)}, ale hodil jen ${getMachacekLabel(actualVal)}. Vypadává ${loserName}!`;

        const nextAlive = (gs.aliveUids || []).filter(id => id !== loserUid);
        const chat = [...(room.chat || []).slice(-37), {
            sender: 'Systém',
            text: revealMsg,
            time: Date.now(),
            system: true
        }];

        if (nextAlive.length <= 1) {
            const winnerUid = nextAlive[0];
            const winnerName = state.allUsersMap[winnerUid]?.nickname || players.find(p => p.uid === winnerUid)?.nickname || 'Hráč';
            const pot = room.pot || 0;

            if (winnerUid) {
                const uData = await readUser(winnerUid);
                if (uData) {
                    await writeUserUpdate(winnerUid, {
                        credits: (uData.credits || 0) + pot,
                        wins: (uData.wins || 0) + 1
                    });
                }
            }

            const summaryText = `🏆 ${winnerName} vyhrál Macháčka a bere celý bank ${pot} 🪙!`;
            chat.push({
                sender: 'Systém',
                text: summaryText,
                time: Date.now(),
                system: true
            });

            await writeRoomUpdate(state.currentRoomId, {
                status: 'round_end',
                gameState: {
                    ...gs,
                    aliveUids: nextAlive,
                    activePlayerUid: null,
                    pendingRoll: null,
                    lastRevealMessage: revealMsg,
                    summaryText
                },
                chat
            });
        } else {
            const starterUid = declarerToldTruth
                ? (nextAlive.includes(declarerUid) ? declarerUid : nextAlive[0])
                : (nextAlive.includes(state.currentUser.uid) ? state.currentUser.uid : nextAlive[0]);

            await writeRoomUpdate(state.currentRoomId, {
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
        }
    } catch (err) {
        console.error("Chyba Nevěřím v Macháčkovi:", err);
        showToast("Nepodařilo se odhalit kostky.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.doubtMachacek = doubtMachacek;
