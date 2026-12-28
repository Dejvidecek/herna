import { db, runTransaction, userDoc } from './firebase.js';
import { state } from './state.js';
import { escapeHtml, showToast } from './utils.js';
import {
    getLocalDateKey,
    getPreviousDateKey,
    getWeekKey,
    CHALLENGES_DAILY,
    CHALLENGES_WEEKLY,
    CHALLENGE_MAP
} from './catalog.js';

let activeChallengesTab = 'daily';
let notifiedForUid = null;
let notifiedReadyChallengeKeys = new Set();

export function resetChallengeNotifications() {
    notifiedForUid = null;
    notifiedReadyChallengeKeys = new Set();
}

export function checkAndNotifyNewChallenges(userProfile) {
    const uid = userProfile?.uid || state.currentUser?.uid;
    if (!uid || !userProfile) return;

    const todayKey = getLocalDateKey();
    const weekKey = getWeekKey();
    const cs = ensureChallengeBuckets(userProfile.challengeState, todayKey, weekKey);
    const all = [...CHALLENGES_DAILY, ...CHALLENGES_WEEKLY];

    if (notifiedForUid !== uid) {
        notifiedForUid = uid;
        notifiedReadyChallengeKeys = new Set();
        for (const ch of all) {
            const periodKey = ch.period === 'daily' ? todayKey : weekKey;
            if (isChallengeReady(cs, ch) || isChallengeClaimed(cs, ch)) {
                notifiedReadyChallengeKeys.add(`${periodKey}:${ch.id}`);
            }
        }
        return;
    }

    for (const ch of all) {
        const periodKey = ch.period === 'daily' ? todayKey : weekKey;
        const key = `${periodKey}:${ch.id}`;
        if (isChallengeReady(cs, ch) && !notifiedReadyChallengeKeys.has(key)) {
            notifiedReadyChallengeKeys.add(key);
            showChallengeCompletePopup(ch.title);
        }
    }
}

export function ensureChallengeBuckets(rawState, todayKey = getLocalDateKey(), weekKey = getWeekKey()) {
    const src = (rawState && typeof rawState === 'object') ? rawState : {};
    const sameDay = src.dailyKey === todayKey;
    const sameWeek = src.weeklyKey === weekKey;

    const yesterdayKey = getPreviousDateKey(todayKey);
    const rawLastClaim = String(src.lastStreakClaimDate || '');
    const streakAlive = rawLastClaim === todayKey || rawLastClaim === yesterdayKey;

    return {
        dailyKey: todayKey,
        weeklyKey: weekKey,
        dailyProgress: sameDay && src.dailyProgress && typeof src.dailyProgress === 'object'
            ? { ...src.dailyProgress }
            : {},
        dailyClaimed: sameDay && src.dailyClaimed && typeof src.dailyClaimed === 'object'
            ? { ...src.dailyClaimed }
            : {},
        weeklyProgress: sameWeek && src.weeklyProgress && typeof src.weeklyProgress === 'object'
            ? { ...src.weeklyProgress }
            : {},
        weeklyClaimed: sameWeek && src.weeklyClaimed && typeof src.weeklyClaimed === 'object'
            ? { ...src.weeklyClaimed }
            : {},
        dailyClaimStreak: streakAlive ? Math.max(0, Number(src.dailyClaimStreak) || 0) : 0,
        lastStreakClaimDate: streakAlive ? rawLastClaim : '',
        farkleBustStreak: Math.max(0, Number(src.farkleBustStreak) || 0)
    };
}

// Čistá funkce pro výpočet nového challengeState uvnitř existující Firestore transakce
export function applyChallengeEventToUserData(userData, eventType, amount = 1, todayKey = getLocalDateKey(), weekKey = getWeekKey()) {
    const safeAmount = Math.max(1, Math.floor(Number(amount) || 1));
    const cs = ensureChallengeBuckets(userData?.challengeState, todayKey, weekKey);

    if (eventType === 'daily_claim') {
        if (cs.lastStreakClaimDate !== todayKey) {
            const yesterdayKey = getPreviousDateKey(todayKey);
            cs.dailyClaimStreak = cs.lastStreakClaimDate === yesterdayKey
                ? cs.dailyClaimStreak + 1
                : 1;
            cs.lastStreakClaimDate = todayKey;
        }
        cs.dailyProgress.daily_claim = 1;
        cs.weeklyProgress.daily_claim_streak = cs.dailyClaimStreak;
        return cs;
    }

    if (eventType === 'farkle_bust') {
        cs.farkleBustStreak += 1;
        const best = Math.max(Number(cs.dailyProgress.farkle_bust_streak) || 0, cs.farkleBustStreak);
        cs.dailyProgress.farkle_bust_streak = best;
        cs.weeklyProgress.farkle_bust_streak = (Number(cs.weeklyProgress.farkle_bust_streak) || 0) + safeAmount;
        return cs;
    }

    if (eventType === 'farkle_score_kept') {
        cs.farkleBustStreak = 0;
        return cs;
    }

    if (eventType === 'play_game' || eventType === 'farkle_win' || eventType === 'farkle_hot_dice'
        || eventType === 'machacek_win' || eventType === 'machacek_reveal_win'
        || eventType === 'duel_win' || eventType === 'slot_spin' || eventType === 'slot_win') {
        cs.dailyProgress[eventType] = (Number(cs.dailyProgress[eventType]) || 0) + safeAmount;
        cs.weeklyProgress[eventType] = (Number(cs.weeklyProgress[eventType]) || 0) + safeAmount;
    }

    return cs;
}

// Pomocná transakce pro samostatný zápis postupu (pokud není součástí větší transakce)
export async function recordChallengeEvent(uid, eventType, amount = 1) {
    if (!uid || !eventType) return;
    try {
        await runTransaction(db, async (tx) => {
            const ref = userDoc(uid);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const nextCs = applyChallengeEventToUserData(snap.data(), eventType, amount);
            tx.update(ref, { challengeState: nextCs });
        });
    } catch (err) {
        console.error('Chyba uložení postupu výzvy:', err);
    }
}

export function getChallengeProgressValue(cs, challenge) {
    if (!cs || !challenge) return 0;
    const metric = challenge.metric;
    if (metric === 'daily_claim_streak') {
        return Math.max(0, Number(cs.dailyClaimStreak) || 0);
    }
    if (challenge.period === 'daily') {
        return Math.max(0, Number(cs.dailyProgress?.[metric]) || 0);
    }
    return Math.max(0, Number(cs.weeklyProgress?.[metric]) || 0);
}

export function isChallengeClaimed(cs, challenge) {
    if (!cs || !challenge) return false;
    if (challenge.period === 'daily') {
        return !!cs.dailyClaimed?.[challenge.id];
    }
    return !!cs.weeklyClaimed?.[challenge.id];
}

export function isChallengeReady(cs, challenge) {
    if (!cs || !challenge || isChallengeClaimed(cs, challenge)) return false;
    return getChallengeProgressValue(cs, challenge) >= challenge.target;
}

export async function claimChallengeReward(challengeId) {
    const uid = state.currentUser?.uid;
    if (!uid || !challengeId) return;

    const challenge = CHALLENGE_MAP[challengeId];
    if (!challenge) {
        showToast('Neznámá výzva.', 'error');
        return;
    }

    try {
        let awarded = 0;
        await runTransaction(db, async (tx) => {
            const ref = userDoc(uid);
            const snap = await tx.get(ref);
            if (!snap.exists()) throw new Error('Profil neexistuje');
            const data = snap.data();
            const cs = ensureChallengeBuckets(data.challengeState);

            if (isChallengeClaimed(cs, challenge)) {
                throw new Error('Už vyzvednuto');
            }
            if (!isChallengeReady(cs, challenge)) {
                throw new Error('Ještě nesplněno');
            }

            if (challenge.period === 'daily') {
                cs.dailyClaimed[challenge.id] = true;
            } else {
                cs.weeklyClaimed[challenge.id] = true;
            }

            const credits = Math.max(0, Number(data.credits) || 0) + challenge.reward;
            awarded = challenge.reward;
            tx.update(ref, {
                challengeState: cs,
                credits
            });
        });

        showToast(`+${awarded} kreditů za výzvu „${challenge.title}"!`, 'success');
        // Optimisticky aktualizuj lokální stav, aby UI hned ukázalo "Vyzvednuto"
        if (state.userProfile) {
            if (!state.userProfile.challengeState) state.userProfile.challengeState = {};
            const cs = ensureChallengeBuckets(state.userProfile.challengeState);
            if (challenge.period === 'daily') {
                if (!cs.dailyClaimed) cs.dailyClaimed = {};
                cs.dailyClaimed[challenge.id] = true;
            } else {
                if (!cs.weeklyClaimed) cs.weeklyClaimed = {};
                cs.weeklyClaimed[challenge.id] = true;
            }
            state.userProfile.challengeState = cs;
            state.userProfile.credits = (Number(state.userProfile.credits) || 0) + awarded;
        }
        if (typeof window.renderChallengesModal === 'function') {
            window.renderChallengesModal();
        }
    } catch (err) {
        const msg = err?.message || '';
        if (msg.includes('Už vyzvednuto')) showToast('Tuto výzvu už máš vyzvednutou.', 'info');
        else if (msg.includes('Ještě nesplněno')) showToast('Výzva ještě není splněná.', 'info');
        else {
            console.error(err);
            showToast('Nepodařilo se vyzvednout odměnu.', 'error');
        }
    }
}

export function showChallengeCompletePopup(title) {
    let container = document.getElementById('challenge-complete-popup');
    if (!container) {
        container = document.createElement('div');
        container.id = 'challenge-complete-popup';
        container.className = 'fixed top-4 left-1/2 -translate-x-1/2 z-[100] flex flex-col items-center gap-2 pointer-events-none px-4 w-full max-w-md';
        document.body.appendChild(container);
    }

    const popup = document.createElement('button');
    popup.type = 'button';
    popup.className = 'pointer-events-auto px-5 py-3 rounded-2xl bg-gradient-to-r from-amber-500 to-yellow-400 text-slate-950 font-extrabold text-xs sm:text-sm shadow-2xl border border-yellow-200/80 transition-all duration-300 opacity-0 -translate-y-2 hover:brightness-105 cursor-pointer text-center';
    popup.textContent = `🎉 Splnil jsi výzvu „${title}"! Čeká na tebe odměna.`;
    popup.addEventListener('click', () => {
        openChallengesModal();
        popup.remove();
    });
    container.appendChild(popup);

    requestAnimationFrame(() => {
        popup.classList.remove('opacity-0', '-translate-y-2');
        popup.classList.add('opacity-100', 'translate-y-0');
    });

    setTimeout(() => {
        popup.classList.remove('opacity-100', 'translate-y-0');
        popup.classList.add('opacity-0', '-translate-y-2');
        setTimeout(() => popup.remove(), 320);
    }, 4500);
}

window.claimChallengeReward = claimChallengeReward;

function renderChallengeTile(ch, cs) {
    const progress = getChallengeProgressValue(cs, ch);
    const claimed = isChallengeClaimed(cs, ch);
    const ready = isChallengeReady(cs, ch);
    const shownProgress = Math.min(progress, ch.target);
    const pct = Math.min(100, Math.round((shownProgress / ch.target) * 100));

    let actionHtml;
    if (claimed) {
        actionHtml = `<span class="text-[11px] font-bold text-emerald-400">✓ Hotovo</span>`;
    } else if (ready) {
        actionHtml = `
            <button type="button" onclick="claimChallengeReward('${ch.id}')"
                class="w-full px-2 py-1.5 rounded-lg bg-gradient-to-r from-amber-500 to-yellow-400 text-slate-900 text-[11px] font-extrabold hover:brightness-110 transition">
                Vybrat +${ch.reward} 💰
            </button>`;
    } else {
        actionHtml = `<span class="text-xs font-black text-amber-300/80">+${ch.reward} 💰</span>`;
    }

    const borderCls = claimed
        ? 'border-emerald-500/45 bg-emerald-950/25'
        : ready
            ? 'border-amber-400/70 bg-amber-950/30 shadow-lg shadow-amber-950/40'
            : ch.period === 'daily'
                ? 'border-amber-500/25 bg-slate-950/70'
                : 'border-sky-500/25 bg-slate-950/70';

    return `
        <div class="rounded-2xl border ${borderCls} p-2.5 flex flex-col justify-between gap-2 min-w-0 h-full">
            <div class="space-y-1.5 text-center">
                <div class="flex items-center justify-center h-10">
                    <span class="text-2xl leading-none">${ch.icon}</span>
                </div>
                <h4 class="text-xs font-extrabold text-white leading-tight line-clamp-2">${escapeHtml(ch.title)}</h4>
                <p class="text-[10px] text-slate-400 leading-snug line-clamp-3">${escapeHtml(ch.desc)}</p>
            </div>
            <div class="space-y-1.5 pt-1">
                <div class="flex items-center justify-between text-[10px] font-bold">
                    <span class="${ready ? 'text-amber-300' : claimed ? 'text-emerald-300' : 'text-slate-500'}">
                        ${claimed ? 'Dokončeno' : ready ? 'Splněno!' : 'Postup'}
                    </span>
                    <span class="text-slate-200 tabular-nums">${shownProgress}/${ch.target}</span>
                </div>
                <div class="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                    <div class="h-full transition-all duration-300 ${claimed
                        ? 'bg-emerald-500'
                        : ready
                            ? 'bg-gradient-to-r from-amber-500 to-yellow-300'
                            : 'bg-gradient-to-r from-sky-500 to-emerald-400'}" style="width:${pct}%"></div>
                </div>
                <div class="flex items-center justify-center pt-0.5">${actionHtml}</div>
            </div>
        </div>
    `;
}

export function renderChallengesModal() {
    const container = document.getElementById('challenges-list');
    if (!container) return;

    const cs = ensureChallengeBuckets(state.userProfile?.challengeState);
    const dailyReadyCount = CHALLENGES_DAILY.filter(ch => isChallengeReady(cs, ch)).length;
    const weeklyReadyCount = CHALLENGES_WEEKLY.filter(ch => isChallengeReady(cs, ch)).length;
    const isDaily = activeChallengesTab !== 'weekly';

    const dailyBadge = dailyReadyCount > 0
        ? `<span class="ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-black bg-amber-400 text-slate-950">${dailyReadyCount}</span>`
        : '';
    const weeklyBadge = weeklyReadyCount > 0
        ? `<span class="ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-black bg-amber-400 text-slate-950">${weeklyReadyCount}</span>`
        : '';

    const tabsHtml = `
        <div class="flex items-center justify-center gap-2 mb-4 p-1 bg-slate-950 rounded-xl border border-slate-800 max-w-md mx-auto">
            <button type="button" onclick="setChallengesTab('daily')"
                class="flex-1 py-2 px-3 rounded-lg text-xs sm:text-sm font-extrabold transition flex items-center justify-center ${isDaily
                    ? 'bg-amber-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-white'}">
                📅 Denní (${CHALLENGES_DAILY.length})${dailyBadge}
            </button>
            <button type="button" onclick="setChallengesTab('weekly')"
                class="flex-1 py-2 px-3 rounded-lg text-xs sm:text-sm font-extrabold transition flex items-center justify-center ${!isDaily
                    ? 'bg-sky-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-white'}">
                📆 Týdenní (${CHALLENGES_WEEKLY.length})${weeklyBadge}
            </button>
        </div>
    `;

    if (isDaily) {
        const dailyHtml = CHALLENGES_DAILY.map(ch => renderChallengeTile(ch, cs)).join('');
        container.innerHTML = `
            ${tabsHtml}
            <div class="min-h-[300px] sm:min-h-[340px] flex items-center">
                <div class="w-full grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3">${dailyHtml}</div>
            </div>
        `;
    } else {
        const weeklyTopHtml = CHALLENGES_WEEKLY.slice(0, 5).map(ch => renderChallengeTile(ch, cs)).join('');
        const weeklyBottomHtml = CHALLENGES_WEEKLY.slice(5, 10).map(ch => renderChallengeTile(ch, cs)).join('');
        container.innerHTML = `
            ${tabsHtml}
            <div class="space-y-3 min-h-[300px] sm:min-h-[340px]">
                <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3">${weeklyTopHtml}</div>
                <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3">${weeklyBottomHtml}</div>
            </div>
        `;
    }
}

window.renderChallengesModal = renderChallengesModal;

export function setChallengesTab(tab) {
    activeChallengesTab = tab === 'weekly' ? 'weekly' : 'daily';
    renderChallengesModal();
}
window.setChallengesTab = setChallengesTab;

export function openChallengesModal() {
    const modal = document.getElementById('challenges-modal');
    if (!modal) return;
    renderChallengesModal();
    modal.classList.remove('hidden');
}
window.openChallengesModal = openChallengesModal;

export function closeChallengesModal() {
    const modal = document.getElementById('challenges-modal');
    if (modal) modal.classList.add('hidden');
}
window.closeChallengesModal = closeChallengesModal;