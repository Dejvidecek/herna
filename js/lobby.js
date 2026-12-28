import { db, runTransaction, roomDoc, userDoc } from './firebase.js';
import { state, FIXED_TABLES_CONFIG, createDefaultTableData } from './state.js';
import { escapeHtml, getTodayStr, updateDailyRewardButton, showToast } from './utils.js';
import { getNameplateStyles, getEquippedAvatarEmoji, resolveUserCustomization } from './catalog.js';
import { renderSlotRoomUI } from './games/automat.js';
import { applyChallengeEventToUserData } from './challenges.js';

export async function ensureFixedTablesExist() {
    await Promise.all(FIXED_TABLES_CONFIG.map(async (cfg) => {
        try {
            await runTransaction(db, async (tx) => {
                const ref = roomDoc(cfg.id);
                const snap = await tx.get(ref);
                if (!snap.exists()) {
                    tx.set(ref, createDefaultTableData(cfg));
                } else if (cfg.id === 'table_kostky' && snap.data()?.name !== cfg.name) {
                    tx.update(ref, { name: cfg.name });
                }
            });
        } catch (err) {
            console.error(`Chyba inicializace stolu ${cfg.id}:`, err);
        }
    }));
}

export function updateHeaderUI() {
    if (!state.userProfile) return;
    const credits = Number(state.userProfile.credits) || 0;

    const creditsEl = document.getElementById('header-credits');
    const avatarEl = document.getElementById('header-avatar');
    const nickEl = document.getElementById('header-nickname');
    const profileBtn = document.getElementById('open-profile-btn');
    const np = getNameplateStyles(resolveUserCustomization(state.userProfile));
    if (creditsEl) creditsEl.textContent = String(credits);
    if (avatarEl) avatarEl.textContent = getEquippedAvatarEmoji(state.userProfile);
    if (nickEl) {
        nickEl.textContent = state.userProfile.nickname || 'Hráč';
        nickEl.setAttribute('style', np.textStyle || '');
    }
    if (profileBtn) profileBtn.setAttribute('style', np.bgStyle || '');

    const adminBtn = document.getElementById('open-admin-btn');
    if (adminBtn) adminBtn.classList.toggle('hidden', !state.isAdmin);

    const zeroBanner = document.getElementById('zero-credits-banner');
    if (zeroBanner) zeroBanner.classList.toggle('hidden', credits > 0);

    updateDailyRewardButton();
    if (state.currentRoomId === 'table_automat' && state.currentRoomData) {
        renderSlotRoomUI();
    }
}

window.updateHeaderUI = updateHeaderUI;

export function startMidnightCountdown() {
    if (state.countdownInterval) clearInterval(state.countdownInterval);
    if (state.userProfile) updateDailyRewardButton();
    state.countdownInterval = setInterval(() => {
        if (state.userProfile) updateDailyRewardButton();
    }, 1000);
}

export async function claimDailyReward() {
    if (!state.currentUser || !state.userProfile || state.userProfile.banned || state.isActionLocked) return;
    const today = getTodayStr();
    if (state.userProfile.lastDailyClaim === today) {
        showToast('Dnešní odměnu už jsi vyzvedl. Počkej do půlnoci.', 'info');
        return;
    }

    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = userDoc(myUid);
            const snap = await tx.get(ref);
            if (!snap.exists()) return { status: 'missing' };

            const data = snap.data();
            if (data.banned) return { status: 'banned' };
            if (data.lastDailyClaim === today) return { status: 'already' };

            const newCredits = (Number(data.credits) || 0) + 10;
            const cs = applyChallengeEventToUserData(data, 'daily_claim', 1);
            tx.update(ref, {
                credits: newCredits,
                lastDailyClaim: today,
                challengeState: cs
            });
            return { status: 'claimed' };
        });

        if (result?.status === 'claimed') {
            showToast('🎁 Získal jsi +10 denních kreditů!', 'gold');
        } else if (result?.status === 'already') {
            showToast('Dnešní odměnu už jsi vyzvedl. Počkej do půlnoci.', 'info');
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        } else if (result?.status === 'missing') {
            showToast('Profil hráče nebyl nalezen.', 'error');
        }
    } catch (err) {
        console.error('Chyba denní odměny:', err);
        showToast('Nepodařilo se vyzvednout denní odměnu.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}

export function renderLeaderboard(users) {
    const list = document.getElementById('leaderboard-list');
    if (!list) return;

    const safeUsers = Array.isArray(users) ? users : [];
    const activeUsers = safeUsers.filter(u => u && !u.banned);
    const sorted = [...activeUsers].sort((a, b) =>
        ((Number(b.credits) || 0) - (Number(a.credits) || 0)) ||
        ((Number(b.wins) || 0) - (Number(a.wins) || 0)) ||
        String(a.nickname || '').localeCompare(String(b.nickname || ''), 'cs')
    );

    if (sorted.length === 0) {
        list.innerHTML = '<p class="p-4 text-sm text-slate-500 text-center">Zatím zde nejsou žádní hráči.</p>';
        return;
    }

    list.innerHTML = sorted.map((u, idx) => {
        const isMe = Boolean(state.currentUser && u.uid === state.currentUser.uid);
        const isUserAdmin = Boolean(state.adminUids?.has(u.uid));
        const credits = Number(u.credits) || 0;
        const wins = Number(u.wins) || 0;
        const gamesPlayed = Number(u.gamesPlayed) || 0;
        const medal = idx === 0
            ? '🥇'
            : idx === 1
                ? '🥈'
                : idx === 2
                    ? '🥉'
                    : `<span class="text-slate-500 font-bold w-5 text-center">${idx + 1}.</span>`;

        const duelBtn = (!isMe && state.currentUser)
            ? `<button type="button" onclick="openDuelChallengeModal('${escapeHtml(u.uid)}')"
                    class="shrink-0 px-2 py-1 rounded-lg text-[10px] font-bold bg-rose-900/40 border border-rose-600/40 text-rose-200 hover:bg-rose-800/60 transition"
                    title="Vyzvat na duel">⚔️</button>`
            : '';

        const np = getNameplateStyles(resolveUserCustomization(u));
        const avatarEmoji = getEquippedAvatarEmoji(u);

        return `
            <div class="px-3 py-1.5 flex items-center gap-2">
                <span class="text-base shrink-0 w-7 flex items-center justify-center">${medal}</span>
                <div class="flex-1 min-w-0 rounded-xl border px-3 py-2 flex items-center justify-between gap-2 ${isMe ? 'ring-1 ring-emerald-400/70' : ''}" style="${np.bgStyle}">
                    <div class="flex items-center gap-2 min-w-0">
                        <span class="text-lg shrink-0">${escapeHtml(avatarEmoji)}</span>
                        <div class="min-w-0">
                            <p class="text-sm font-bold truncate flex items-center gap-1">
                                <span class="truncate" style="${np.textStyle}">${escapeHtml(u.nickname || 'Hráč')}</span>
                                ${isUserAdmin ? '<span title="Správce Doupěte" class="text-[11px] text-violet-400">🛡️</span>' : ''}
                                ${isMe ? '<span class="text-[10px] text-emerald-300">(ty)</span>' : ''}
                            </p>
                            <p class="text-[11px] text-slate-300/80">Výher: ${wins} • Her: ${gamesPlayed}</p>
                        </div>
                    </div>
                    <div class="px-2.5 py-1 rounded-lg bg-slate-950/80 border border-amber-500/30 text-amber-300 font-extrabold text-xs shrink-0">
                        🪙 ${credits}
                    </div>
                </div>
                ${duelBtn}
            </div>
        `;
    }).join('');
}

export function renderFixedTables() {
    const container = document.getElementById('fixed-tables-grid');
    if (!container) return;

    if (!container.dataset.joinListenerBound) {
        container.dataset.joinListenerBound = '1';
        container.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-join-table]');
            if (!btn || !container.contains(btn)) return;
            const tableId = btn.dataset.joinTable;
            if (tableId && typeof window.joinFixedTable === 'function') {
                window.joinFixedTable(tableId);
            }
        });
    }

    const userCredits = Number(state.userProfile?.credits) || 0;

    container.innerHTML = FIXED_TABLES_CONFIG.map(cfg => {
        const room = state.fixedTablesMap?.[cfg.id];
        const players = Array.isArray(room?.players) ? room.players : [];
        const spectators = Array.isArray(room?.spectators) ? room.spectators : [];
        const playersCount = players.length;
        const specsCount = spectators.length;
        const bet = Number(room?.bet ?? cfg.defaultBet) || 0;
        const safeId = escapeHtml(cfg.id);
        const safeIcon = escapeHtml(cfg.icon);
        const safeName = escapeHtml(cfg.name);
        const safeDesc = escapeHtml(cfg.desc);

        // Široká karta pro sdílený Výherní automat (1 hráč + živé publikum)
        if (cfg.gameType === 'automat') {
            const activePlayer = players[0] || null;
            const isOccupied = Boolean(activePlayer);
            const isMePlaying = Boolean(activePlayer && state.currentUser && activePlayer.uid === state.currentUser.uid);
            const canAfford = userCredits >= 2;
            const activeLiveName = activePlayer
                ? (state.allUsersMap?.[activePlayer.uid]?.nickname || activePlayer.nickname || 'Hráč')
                : '';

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
                            <span class="text-3xl">${safeIcon}</span>
                            <h3 class="font-extrabold text-white text-lg">${safeName}</h3>
                            ${statusBadge}
                        </div>
                        <p class="text-xs text-slate-300 max-w-xl">${safeDesc}</p>
                        <div class="flex flex-wrap items-center gap-3 text-xs text-slate-400">
                            <span>👤 U automatu: <strong class="text-white">${playersCount}/1</strong></span>
                            <span>👀 Publikum: <strong class="text-white">${specsCount}</strong></span>
                            <span>🪙 Min. sázka: <strong class="text-amber-400">2 kredity</strong></span>
                            <span>⭐ Jackpot: <strong class="text-amber-300">až 500×</strong></span>
                        </div>
                        ${!canAfford && !isOccupied ? `<p class="text-[11px] text-rose-300">Nemáš alespoň 2 kredity — vstoupíš jako divák do publika.</p>` : ''}
                    </div>

                    <button type="button" data-join-table="${safeId}"
                        class="w-full sm:w-auto shrink-0 py-3 px-6 rounded-xl text-sm font-black transition active:scale-95 ${btnClass}">
                        ${btnText}
                    </button>
                </div>
            `;
        }

        // Standardní multiplayerové stoly (Farkle, Macháček)
        const isFarkle = cfg.gameType === 'kostky';
        const isPlaying = room?.status === 'playing';
        const isRoundEnd = room?.status === 'round_end';
        const isActiveGame = isPlaying || isRoundEnd;
        const isFull = playersCount >= 6;
        const isMeSeated = Boolean(state.currentUser && players.some(p => p?.uid === state.currentUser.uid));
        const minBet = isFarkle ? 2 : bet;
        const canAfford = userCredits >= minBet;

        const statusBadge = isPlaying
            ? `<span class="px-2.5 py-0.5 text-[11px] font-bold uppercase rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40">Probíhá hra</span>`
            : isRoundEnd
                ? `<span class="px-2.5 py-0.5 text-[11px] font-bold uppercase rounded-full bg-violet-500/20 text-violet-200 border border-violet-500/40">Vyhodnocení kola</span>`
                : `<span class="px-2.5 py-0.5 text-[11px] font-bold uppercase rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Čeká na hráče</span>`;

        let btnText = 'Připojit se ke stolu';
        let btnClass = 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg shadow-emerald-950/50';
        if (isMeSeated) {
            btnText = '↩️ Vrátit se ke stolu';
        } else if (isPlaying) {
            btnText = '👀 Sledovat hru (probíhá)';
            btnClass = 'bg-amber-600 hover:bg-amber-500 text-white shadow-lg';
        } else if (isRoundEnd) {
            btnText = '👀 Sledovat výsledky';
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
                        <span class="text-3xl">${safeIcon}</span>
                        ${statusBadge}
                    </div>
                    <div>
                        <h3 class="font-extrabold text-white text-lg">${safeName}</h3>
                        <p class="text-xs text-slate-400 mt-1">${safeDesc}</p>
                    </div>
                    <div class="flex flex-wrap items-center gap-3 pt-1 text-xs text-slate-300">
                        <span>👥 Hráči: <strong class="text-white">${playersCount}/6</strong></span>
                        <span>👀 Diváci: <strong class="text-white">${specsCount}</strong></span>
                        <span>🪙 Sázka: <strong class="text-amber-400">${isFarkle ? '2–20 (vlastní)' : bet}</strong></span>
                    </div>
                    ${!canAfford && !isActiveGame && !isMeSeated ? `<p class="text-[11px] text-rose-300">Nemáš dost kreditů (${minBet} 🪙) — vstoupíš jako divák.</p>` : ''}
                </div>

                <button type="button" data-join-table="${safeId}"
                    class="w-full py-2.5 px-4 rounded-xl text-sm font-bold transition active:scale-95 ${btnClass}">
                    ${btnText}
                </button>
            </div>
        `;
    }).join('');
}