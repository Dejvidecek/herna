import { readUser, writeRoomUpdate, writeUserUpdate } from '../firebase.js';
import { state } from '../state.js';
import { escapeHtml, renderDiceSVG, showToast } from '../utils.js';
import { renderHostPreGameControls } from '../room.js';

export function renderKostkyTable(room, isPlayer, isHost) {
    const statusText = document.getElementById('table-status-text');
    const center = document.getElementById('table-center-content');
    const actions = document.getElementById('table-actions-area');
    const gs = room.gameState || {};
    const players = room.players || [];

    if (room.status === 'waiting') {
        statusText.textContent = players.length < 2
            ? 'Čekání na alespoň 2 hráče ke stolu...'
            : 'Všichni připraveni! Správce stolu může spustit Souboj kostek.';
        center.innerHTML = `
            <div class="text-center space-y-3 max-w-md">
                <div class="flex items-center justify-center gap-3">
                    ${renderDiceSVG(4)} ${renderDiceSVG(6)} ${renderDiceSVG(5)}
                </div>
                <p class="text-sm text-emerald-100/90">
                    Každý hráč hodí <strong>3 kostkami</strong>. Kdo nahází nejvyšší součet, bere celý bank! Při remíze se bank dělí.
                </p>
            </div>
        `;
        actions.innerHTML = renderHostPreGameControls(room, isHost, '🎲 Zahájit Souboj kostek');
        return;
    }

    if (room.status === 'playing') {
        const activePlayer = players.find(p => p.uid === gs.activePlayerUid);
        const activeName = state.allUsersMap[gs.activePlayerUid]?.nickname || activePlayer?.nickname || 'Hráč';
        const isMyTurn = isPlayer && gs.activePlayerUid === state.currentUser.uid;
        statusText.textContent = isMyTurn
            ? '🎯 Jsi na tahu! Hoď svými 3 kostkami.'
            : `⏳ Na tahu je ${activeName}...`;

        const rolls = gs.rolls || {};
        center.innerHTML = `
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 w-full max-w-2xl">
                ${players.map(p => {
                    const r = rolls[p.uid];
                    const pName = state.allUsersMap[p.uid]?.nickname || p.nickname;
                    const pAvatar = state.allUsersMap[p.uid]?.avatar || p.avatar || '😎';
                    const isActive = gs.activePlayerUid === p.uid;
                    const isLast = gs.lastRollUid === p.uid;
                    return `
                        <div class="rounded-2xl p-3.5 border backdrop-blur-sm transition ${isActive
                            ? 'bg-amber-950/50 border-amber-400 shadow-lg'
                            : 'bg-black/35 border-white/10'}">
                            <div class="flex items-center justify-between gap-2 mb-2.5">
                                <span class="font-bold text-sm text-white truncate">${pAvatar} ${escapeHtml(pName)}</span>
                                ${r
                                    ? `<span class="px-2.5 py-0.5 rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-300 font-black text-xs">Součet: ${r.sum}</span>`
                                    : `<span class="text-xs text-slate-400">${isActive ? 'Hází...' : 'Čeká'}</span>`}
                            </div>
                            <div class="flex items-center justify-center gap-2 min-h-[56px]">
                                ${r
                                    ? r.dice.map(d => renderDiceSVG(d, isLast, 'w-12 h-12 sm:w-14 sm:h-14')).join('')
                                    : `<span class="text-xs text-emerald-200/50 italic">Zatím nehodil</span>`}
                            </div>
                        </div>
                    `;
                }).join('')}
            </div>
        `;

        if (isMyTurn) {
            actions.innerHTML = `
                <button onclick="rollKostkyDice()"
                    class="px-7 py-3.5 rounded-2xl bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-slate-950 font-black text-base shadow-2xl transition active:scale-95">
                    🎲 Hodit 3 kostkami!
                </button>
            `;
        } else {
            actions.innerHTML = `<p class="text-xs text-emerald-100/75">${isPlayer ? 'Počkej na svůj tah...' : 'Sleduješ hru živě jako divák.'}</p>`;
        }
        return;
    }

    // Konec kola (round_end)
    const winnerSet = new Set(gs.winnerUids || []);
    const rolls = gs.rolls || {};
    statusText.textContent = gs.summaryText || 'Kolo skončilo!';
    center.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 w-full max-w-2xl">
            ${players.map(p => {
                const r = rolls[p.uid];
                const pName = state.allUsersMap[p.uid]?.nickname || p.nickname;
                const pAvatar = state.allUsersMap[p.uid]?.avatar || p.avatar || '😎';
                const isWinner = winnerSet.has(p.uid);
                return `
                    <div class="rounded-2xl p-3.5 border backdrop-blur-sm ${isWinner
                        ? 'bg-amber-500/20 border-amber-400 shadow-xl'
                        : 'bg-black/35 border-white/10 opacity-80'}">
                        <div class="flex items-center justify-between gap-2 mb-2">
                            <span class="font-bold text-sm text-white truncate">${isWinner ? '🏆 ' : ''}${pAvatar} ${escapeHtml(pName)}</span>
                            <span class="px-2.5 py-0.5 rounded-lg bg-slate-950/70 text-amber-300 font-black text-xs">
                                ${r ? `Součet: ${r.sum}` : '—'}
                            </span>
                        </div>
                        <div class="flex items-center justify-center gap-2">
                            ${r ? r.dice.map(d => renderDiceSVG(d, false, 'w-12 h-12')).join('') : ''}
                        </div>
                    </div>
                `;
            }).join('')}
        </div>
    `;
    actions.innerHTML = renderHostPreGameControls(room, isHost, '🔄 Další kolo kostek');
}

export async function rollKostkyDice() {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.isActionLocked) return;
    const room = state.currentRoomData;
    const gs = room.gameState || {};
    if (room.status !== 'playing' || room.gameType !== 'kostky' || gs.activePlayerUid !== state.currentUser.uid) return;

    state.isActionLocked = true;
    try {
        const dice = [
            Math.floor(Math.random() * 6) + 1,
            Math.floor(Math.random() * 6) + 1,
            Math.floor(Math.random() * 6) + 1
        ];
        const sum = dice[0] + dice[1] + dice[2];
        const rolls = { ...(gs.rolls || {}), [state.currentUser.uid]: { dice, sum } };
        const players = room.players || [];
        const nextPlayer = players.find(p => !rolls[p.uid]);

        const chat = [...(room.chat || []).slice(-38), {
            sender: 'Systém',
            text: `🎲 ${state.userProfile.nickname} hodil [${dice.join(', ')}] = ${sum}.`,
            time: Date.now(),
            system: true
        }];

        if (nextPlayer) {
            await writeRoomUpdate(state.currentRoomId, {
                gameState: {
                    ...gs,
                    rolls,
                    lastRollUid: state.currentUser.uid,
                    activePlayerUid: nextPlayer.uid
                },
                chat
            });
        } else {
            let maxSum = -1;
            let winnerUids = [];
            for (const p of players) {
                const s = rolls[p.uid]?.sum ?? -1;
                if (s > maxSum) {
                    maxSum = s;
                    winnerUids = [p.uid];
                } else if (s === maxSum) {
                    winnerUids.push(p.uid);
                }
            }

            const pot = room.pot || 0;
            const baseShare = Math.floor(pot / winnerUids.length);
            const remainder = pot % winnerUids.length;

            await Promise.all(winnerUids.map(async (wUid, idx) => {
                const uData = await readUser(wUid);
                if (uData) {
                    await writeUserUpdate(wUid, {
                        credits: (uData.credits || 0) + baseShare + (idx === 0 ? remainder : 0),
                        wins: (uData.wins || 0) + 1
                    });
                }
            }));

            const winnerNames = winnerUids
                .map(uid => state.allUsersMap[uid]?.nickname || players.find(p => p.uid === uid)?.nickname || 'Hráč')
                .join(' & ');
            const summaryText = winnerUids.length > 1
                ? `🏆 Remíza! ${winnerNames} si dělí bank ${pot} 🪙 se součtem ${maxSum}!`
                : `🏆 ${winnerNames} vyhrává celý bank ${pot} 🪙 se součtem ${maxSum}!`;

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
                    rolls,
                    lastRollUid: state.currentUser.uid,
                    activePlayerUid: null,
                    winnerUids,
                    summaryText
                },
                chat
            });
        }
    } catch (err) {
        console.error("Chyba hodu kostkami:", err);
        showToast("Nepodařilo se hodit kostkami.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.rollKostkyDice = rollKostkyDice;
