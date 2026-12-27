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
        cs.weeklyProgress.daily_claim_streak = cs.dailyClaimStreak;
        return cs;
    }

    if (eventType === 'farkle_bust') {
        cs.farkleBustStreak += 1;
        const best = Math.max(Number(cs.dailyProgress.farkle_bust_streak) || 0, cs.farkleBustStreak);
        cs.dailyProgress.farkle_bust_streak = best;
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
window.claimChallengeReward = claimChallengeReward;

export function renderChallengesModal() {
    const container = document.getElementById('challenges-list');
    if (!container) return;

    const cs = ensureChallengeBuckets(state.userProfile?.challengeState);
    const list = activeChallengesTab === 'weekly' ? CHALLENGES_WEEKLY : CHALLENGES_DAILY;

    const tabsHtml = `
        <div class="flex gap-2 mb-4">
            <button type="button" onclick="setChallengesTab('daily')"
                class="flex-1 py-2 rounded-xl text-sm font-bold transition ${activeChallengesTab === 'daily'
                    ? 'bg-amber-500 text-slate-900'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}">
                Denní
            </button>
            <button type="button" onclick="setChallengesTab('weekly')"
                class="flex-1 py-2 rounded-xl text-sm font-bold transition ${activeChallengesTab === 'weekly'
                    ? 'bg-amber-500 text-slate-900'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}">
                Týdenní
            </button>
        </div>
    `;

    container.innerHTML = tabsHtml + list.map(ch => {
        const progress = getChallengeProgressValue(cs, ch);
        const claimed = isChallengeClaimed(cs, ch);
        const ready = isChallengeReady(cs, ch);
        const shownProgress = Math.min(progress, ch.target);
        const pct = Math.min(100, Math.round((shownProgress / ch.target) * 100));

        let actionHtml;
        if (claimed) {
            actionHtml = `<span class="text-xs font-bold text-emerald-400">✓ Vyzvednuto</span>`;
        } else if (ready) {
            actionHtml = `
                <button type="button" onclick="claimChallengeReward('${ch.id}')"
                    class="px-3 py-1.5 rounded-lg bg-gradient-to-r from-amber-500 to-yellow-400 text-slate-900 text-xs font-extrabold hover:brightness-110 transition">
                    +${ch.reward} 💰
                </button>`;
        } else {
            actionHtml = `<span class="text-xs font-bold text-slate-500">+${ch.reward} 💰</span>`;
        }

        return `
            <div class="rounded-2xl border border-slate-700/60 bg-slate-900/70 p-3.5 space-y-2.5">
                <div class="flex items-start justify-between gap-3">
                    <div class="flex items-start gap-2.5 min-w-0">
                        <span class="text-2xl shrink-0">${ch.icon}</span>
                        <div class="min-w-0">
                            <h4 class="text-sm font-extrabold text-white">${escapeHtml(ch.title)}</h4>
                            <p class="text-xs text-slate-400 mt-0.5">${escapeHtml(ch.desc)}</p>
                        </div>
                    </div>
                    ${actionHtml}
                </div>

                <div class="space-y-1">
                    <div class="flex items-center justify-between text-[11px] font-bold">
                        <span class="${ready ? 'text-amber-300' : claimed ? 'text-emerald-300' : 'text-slate-400'}">
                            ${claimed ? 'Dokončeno' : ready ? 'Připraveno k vyzvednutí!' : 'Postup'}
                        </span>
                        <span class="text-slate-200 tabular-nums">${shownProgress}/${ch.target}</span>
                    </div>
                    <div class="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                        <div class="h-full transition-all duration-300 ${claimed
                            ? 'bg-emerald-500'
                            : ready
                                ? 'bg-gradient-to-r from-amber-500 to-yellow-300'
                                : 'bg-gradient-to-r from-sky-500 to-emerald-400'}" style="width:${pct}%"></div>
                    </div>
                </div>
            </div>
        `;
    }).join('');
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