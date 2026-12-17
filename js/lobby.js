import { getDoc, setDoc, roomDoc, writeUserUpdate } from './firebase.js';
import { state, FIXED_TABLES_CONFIG, createDefaultTableData } from './state.js';
import { escapeHtml, getTodayStr, updateDailyRewardButton, showToast } from './utils.js';
import { renderSlotRoomUI } from './games/automat.js';

export async function ensureFixedTablesExist() {
    await Promise.all(FIXED_TABLES_CONFIG.map(async (cfg) => {
        try {
            const snap = await getDoc(roomDoc(cfg.id));
            if (!snap.exists()) {
                await setDoc(roomDoc(cfg.id), createDefaultTableData(cfg), { merge: true });
            } else if (cfg.id === 'table_kostky' && snap.data()?.name !== cfg.name) {
                await setDoc(roomDoc(cfg.id), { name: cfg.name }, { merge: true });
            }
        } catch (err) {
            console.error(`Chyba inicializace stolu ${cfg.id}:`, err);
        }
    }));
}

export function updateHeaderUI() {
    if (!state.userProfile) return;
    const credits = state.userProfile.credits || 0;
    document.getElementById('header-credits').textContent = credits;
    document.getElementById('header-avatar').textContent = state.userProfile.avatar || '😎';
    document.getElementById('header-nickname').textContent = state.userProfile.nickname || 'Hráč';

    const adminBtn = document.getElementById('open-admin-btn');
    if (state.isAdmin) {
        adminBtn.classList.remove('hidden');
    } else {
        adminBtn.classList.add('hidden');
    }

    const zeroBanner = document.getElementById('zero-credits-banner');
    if (credits <= 0) {
        zeroBanner.classList.remove('hidden');
    } else {
        zeroBanner.classList.add('hidden');
    }

    updateDailyRewardButton();
    if (state.currentRoomId === 'table_automat' && state.currentRoomData) {
        renderSlotRoomUI();
    }
}

export function startMidnightCountdown() {
    if (state.countdownInterval) clearInterval(state.countdownInterval);
    state.countdownInterval = setInterval(() => {
        if (state.userProfile) updateDailyRewardButton();
    }, 1000);
}

export async function claimDailyReward() {
    if (!state.currentUser || !state.userProfile || state.isActionLocked) return;
    const today = getTodayStr();
    if (state.userProfile.lastDailyClaim === today) {
        showToast("Dnešní odměnu už jsi vyzvedl. Počkej do půlnoci.", "info");
        return;
    }
    state.isActionLocked = true;
    try {
        const newCredits = (state.userProfile.credits || 0) + 10;
        await writeUserUpdate(state.currentUser.uid, {
            credits: newCredits,
            lastDailyClaim: today
        });
        showToast("🎁 Získal jsi +10 denních kreditů!", "gold");
    } catch (err) {
        console.error("Chyba denní odměny:", err);
        showToast("Nepodařilo se vyzvednout denní odměnu.", "error");
    } finally {
        state.isActionLocked = false;
    }
}

export function renderLeaderboard(users) {
    const list = document.getElementById('leaderboard-list');
    if (!list) return;
    const activeUsers = users.filter(u => !u.banned);
    const sorted = [...activeUsers].sort((a, b) => (b.credits || 0) - (a.credits || 0) || (b.wins || 0) - (a.wins || 0));

    if (sorted.length === 0) {
        list.innerHTML = '<p class="p-4 text-sm text-slate-500 text-center">Zatím zde nejsou žádní hráči.</p>';
        return;
    }

    list.innerHTML = sorted.map((u, idx) => {
        const isMe = state.currentUser && u.uid === state.currentUser.uid;
        const isUserAdmin = state.adminUids.has(u.uid);
        const medal = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `<span class="text-slate-500 font-bold w-5 text-center">${idx + 1}.</span>`;
        return `
            <div class="px-4 py-3 flex items-center justify-between gap-2 ${isMe ? 'bg-emerald-950/40' : ''}">
                <div class="flex items-center gap-2.5 min-w-0">
                    <span class="text-base shrink-0">${medal}</span>
                    <span class="text-lg shrink-0">${u.avatar || '😎'}</span>
                    <div class="min-w-0">
                        <p class="text-sm font-bold text-white truncate flex items-center gap-1">
                            <span class="truncate">${escapeHtml(u.nickname || 'Hráč')}</span>
                            ${isUserAdmin ? '<span title="Správce Doupěte" class="text-[11px] text-violet-400">🛡️</span>' : ''}
                            ${isMe ? '<span class="text-[10px] text-emerald-400">(ty)</span>' : ''}
                        </p>
                        <p class="text-[11px] text-slate-400">Výher: ${u.wins || 0} • Her: ${u.gamesPlayed || 0}</p>
                    </div>
                </div>
                <div class="shrink-0 px-2.5 py-1 rounded-lg bg-slate-950 border border-amber-500/30 text-amber-300 font-extrabold text-xs">
                    🪙 ${u.credits || 0}
                </div>
            </div>
        `;
    }).join('');
}

export function renderFixedTables() {
    const container = document.getElementById('fixed-tables-grid');
    if (!container) return;

    container.innerHTML = FIXED_TABLES_CONFIG.map(cfg => {
        const room = state.fixedTablesMap[cfg.id];
        const players = room?.players || [];
        const playersCount = players.length;
        const specsCount = (room?.spectators || []).length;
        const bet = room?.bet ?? cfg.defaultBet;

        // Široká karta pro sdílený Výherní automat (1 hráč + živé publikum)
        if (cfg.gameType === 'automat') {
            const activePlayer = players[0] || null;
            const isOccupied = Boolean(activePlayer);
            const isMePlaying = activePlayer && state.currentUser && activePlayer.uid === state.currentUser.uid;
            const canAfford = (state.userProfile?.credits || 0) >= 2;
            const activeLiveName = activePlayer ? (state.allUsersMap[activePlayer.uid]?.nickname || activePlayer.nickname) : '';

            const statusBadge = isOccupied
                ? `<span class="px-2.5 py-0.5 text-[11px] font-bold uppercase rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40">Hraje: ${escapeHtml(activeLiveName)}</span>`
                : `<span class="px-2.5 py-0.5 text-[11px] font-bold uppercase rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Volný automat</span>`;

            let btnText = '🎰 Vstoupit k automatu';
            let btnClass = 'bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 text-white shadow-lg shadow-emerald-950/50';
            if (isMePlaying) {
                btnText = '🎰 Pokračovat ve hře';
            } else if (isOccupied) {
                btnText = '👀 Sledovat živě';
                btnClass = 'bg-amber-600 hover:bg-amber-500 text-white shadow-lg';
            } else if (!canAfford) {
                btnText = '👀 Sledovat automat';
                btnClass = 'bg-slate-800 hover:bg-slate-700 text-slate-200';
            }

            return `
                <div class="sm:col-span-2 bg-gradient-to-br from-violet-950/80 via-slate-900 to-amber-950/50 border border-amber-500/40 hover:border-amber-400 rounded-2xl p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 transition shadow-xl">
                    <div class="space-y-2">
                        <div class="flex items-center gap-2.5 flex-wrap">
                            <span class="text-3xl">${cfg.icon}</span>
                            <h3 class="font-extrabold text-white text-lg">${cfg.name}</h3>
                            ${statusBadge}
                        </div>
                        <p class="text-xs text-slate-300 max-w-xl">${cfg.desc}</p>
                        <div class="flex flex-wrap items-center gap-3 text-xs text-slate-400">
                            <span>👤 U automatu: <strong class="text-white">${playersCount}/1</strong></span>
                            <span>👀 Publikum: <strong class="text-white">${specsCount}</strong></span>
                            <span>🪙 Min. sázka: <strong class="text-amber-400">2 kredity</strong></span>
                            <span>⭐ Jackpot: <strong class="text-amber-300">až 500×</strong></span>
                        </div>
                        ${!canAfford && !isOccupied ? `<p class="text-[11px] text-rose-300">Nemáš alespoň 2 kredity — vstoupíš jako divák do publika.</p>` : ''}
                    </div>

                    <button onclick="joinFixedTable('${cfg.id}')"
                        class="w-full sm:w-auto shrink-0 py-3 px-6 rounded-xl text-sm font-black transition active:scale-95 ${btnClass}">
                        ${btnText}
                    </button>
                </div>
            `;
        }

        // Standardní multiplayerové stoly (Farkle, Macháček)
        const isFarkle = cfg.gameType === 'kostky';
        const isPlaying = room?.status === 'playing';
        const isFull = playersCount >= 6;
        const minBet = isFarkle ? 2 : bet;
        const canAfford = (state.userProfile?.credits || 0) >= minBet;

        const statusBadge = isPlaying
            ? `<span class="px-2.5 py-0.5 text-[11px] font-bold uppercase rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40">Probíhá hra</span>`
            : `<span class="px-2.5 py-0.5 text-[11px] font-bold uppercase rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Čeká na hráče</span>`;

        let btnText = 'Připojit se ke stolu';
        let btnClass = 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg shadow-emerald-950/50';
        if (isPlaying) {
            btnText = '👀 Sledovat hru (probíhá)';
            btnClass = 'bg-amber-600 hover:bg-amber-500 text-white shadow-lg';
        } else if (!canAfford || isFull) {
            btnText = '👀 Sledovat jako divák';
            btnClass = 'bg-slate-800 hover:bg-slate-700 text-slate-200';
        }

        const borderAccent = cfg.accent === 'emerald'
            ? 'from-emerald-950/90 to-slate-900 border-emerald-700/50 hover:border-emerald-400'
            : 'from-amber-950/60 to-slate-900 border-amber-700/50 hover:border-amber-400';

        return `
            <div class="bg-gradient-to-br ${borderAccent} border rounded-2xl p-5 flex flex-col justify-between gap-4 transition shadow-xl">
                <div class="space-y-2.5">
                    <div class="flex items-center justify-between gap-2">
                        <span class="text-3xl">${cfg.icon}</span>
                        ${statusBadge}
                    </div>
                    <div>
                        <h3 class="font-extrabold text-white text-lg">${cfg.name}</h3>
                        <p class="text-xs text-slate-400 mt-1">${cfg.desc}</p>
                    </div>
                    <div class="flex flex-wrap items-center gap-3 pt-1 text-xs text-slate-300">
                        <span>👥 Hráči: <strong class="text-white">${playersCount}/6</strong></span>
                        <span>👀 Diváci: <strong class="text-white">${specsCount}</strong></span>
                        <span>🪙 Sázka: <strong class="text-amber-400">${isFarkle ? '2–20 (vlastní)' : bet}</strong></span>
                    </div>
                    ${!canAfford && !isPlaying ? `<p class="text-[11px] text-rose-300">Nemáš dost kreditů (${minBet} 🪙) — vstoupíš jako divák.</p>` : ''}
                </div>

                <button onclick="joinFixedTable('${cfg.id}')"
                    class="w-full py-2.5 px-4 rounded-xl text-sm font-bold transition active:scale-95 ${btnClass}">
                    ${btnText}
                </button>
            </div>
        `;
    }).join('');
}
