import { db, runTransaction, userDoc } from './firebase.js';
import { state } from './state.js';
import { escapeHtml, showToast } from './utils.js';
import {
    getLocalDateKey,
    getPreviousDateKey,
    getWeekKey,
    CHALLENGES_DAILY,
    CHALLENGES_WEEKLY,
    ALL_CHALLENGES
} from './catalog.js';

export const CHALLENGE_METRICS = [
    { key: 'daily_claim', label: 'Vyzvednutí denních kreditů' },
    { key: 'daily_claim_streak', label: 'Série denních kreditů (dny po sobě)' },
    { key: 'play_game', label: 'Odehrané hry (jakékoli)' },
    { key: 'farkle_win', label: 'Výhry ve Farkle' },
    { key: 'farkle_hot_dice', label: 'Horké kostky (Farkle)' },
    { key: 'farkle_bust_streak', label: 'Busty / nic (Farkle)' },
    { key: 'machacek_win', label: 'Výhry v Macháčkovi' },
    { key: 'machacek_reveal_win', label: 'Výhry odhalením (Macháček)' },
    { key: 'slot_spin', label: 'Otočky na automatu' },
    { key: 'slot_win', label: 'Výherní otočky na automatu' }
];

export const CHALLENGE_METRIC_MAP = Object.fromEntries(CHALLENGE_METRICS.map(m => [m.key, m.label]));

let activeChallengesTab = 'daily';
let notifiedForUid = null;
let notifiedReadyChallengeKeys = new Set();

function normalizeChallengeDef(raw, fallbackPeriod = 'daily') {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.trim()) return null;
    const id = raw.id.trim();
    const period = raw.period === 'weekly' ? 'weekly' : (raw.period === 'daily' ? 'daily' : fallbackPeriod);
    const metric = Object.prototype.hasOwnProperty.call(CHALLENGE_METRIC_MAP, raw.metric)
        ? raw.metric
        : 'play_game';
    const target = Math.max(1, Math.floor(Number(raw.target) || 1));
    const reward = Math.max(0, Math.floor(Number(raw.reward) || 0));
    const icon = String(raw.icon || '🎯').trim().slice(0, 8) || '🎯';
    const title = String(raw.title || 'Výzva').trim().slice(0, 60) || 'Výzva';
    const desc = String(raw.desc || '').trim().slice(0, 180);
    return { id, period, icon, title, desc, target, reward, metric };
}

export function getChallengeConfigSnapshot() {
    const raw = (state.challengeConfig && typeof state.challengeConfig === 'object')
        ? state.challengeConfig
        : null;
    const catalog = (raw?.catalog && typeof raw.catalog === 'object' && !Array.isArray(raw.catalog))
        ? raw.catalog
        : {};
    const deletedCatalogIds = Array.isArray(raw?.deletedCatalogIds)
        ? raw.deletedCatalogIds.filter(id => typeof id === 'string')
        : [];
    const dailyIds = Array.isArray(raw?.dailyIds)
        ? raw.dailyIds.filter(id => typeof id === 'string')
        : CHALLENGES_DAILY.map(c => c.id);
    const weeklyIds = Array.isArray(raw?.weeklyIds)
        ? raw.weeklyIds.filter(id => typeof id === 'string')
        : CHALLENGES_WEEKLY.map(c => c.id);

    return {
        dailyIds,
        weeklyIds,
        catalog,
        deletedCatalogIds,
        hasOverride: Boolean(raw)
    };
}

export function getMergedChallengeCatalog() {
    const cfg = getChallengeConfigSnapshot();
    const deletedSet = new Set(cfg.deletedCatalogIds);
    const map = new Map();

    for (const def of ALL_CHALLENGES) {
        if (deletedSet.has(def.id)) continue;
        map.set(def.id, { ...def });
    }

    for (const [id, rawDef] of Object.entries(cfg.catalog)) {
        if (deletedSet.has(id)) continue;
        const base = map.get(id);
        const normalized = normalizeChallengeDef({ ...base, ...rawDef, id }, base?.period || 'daily');
        if (normalized) map.set(id, normalized);
    }

    return Array.from(map.values());
}

export function getActiveChallenges(period = 'daily') {
    const safePeriod = period === 'weekly' ? 'weekly' : 'daily';
    const cfg = getChallengeConfigSnapshot();
    const catalogList = getMergedChallengeCatalog();
    const catalogMap = new Map(catalogList.map(c => [c.id, c]));
    const ids = safePeriod === 'weekly' ? cfg.weeklyIds : cfg.dailyIds;

    const result = [];
    const seen = new Set();
    for (const id of ids) {
        if (seen.has(id)) continue;
        const def = catalogMap.get(id);
        if (!def) continue;
        seen.add(id);
        result.push({ ...def, period: safePeriod });
    }
    return result;
}

export function getChallengeById(challengeId, periodHint = null) {
    if (!challengeId) return null;
    if (periodHint === 'daily' || periodHint === 'weekly') {
        const hit = getActiveChallenges(periodHint).find(c => c.id === challengeId);
        if (hit) return hit;
    }
    const inDaily = getActiveChallenges('daily').find(c => c.id === challengeId);
    if (inDaily) return inDaily;
    const inWeekly = getActiveChallenges('weekly').find(c => c.id === challengeId);
    if (inWeekly) return inWeekly;
    return getMergedChallengeCatalog().find(c => c.id === challengeId) || null;
}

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
    const all = [...getActiveChallenges('daily'), ...getActiveChallenges('weekly')];

    if (notifiedForUid !== uid) {
        notifiedForUid = uid;
        notifiedReadyChallengeKeys = new Set();
        for (const ch of all) {
            const periodKey = ch.period === 'daily' ? todayKey : weekKey;
            if (isChallengeReady(cs, ch) || isChallengeClaimed(cs, ch)) {
                notifiedReadyChallengeKeys.add(`${periodKey}:${ch.period}:${ch.id}`);
            }
        }
        return;
    }

    for (const ch of all) {
        const periodKey = ch.period === 'daily' ? todayKey : weekKey;
        const key = `${periodKey}:${ch.period}:${ch.id}`;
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
        || eventType === 'slot_spin' || eventType === 'slot_win') {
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

export async function claimChallengeReward(challengeId, periodHint = null) {
    const uid = state.currentUser?.uid;
    if (!uid || !challengeId) return;

    const challenge = getChallengeById(challengeId, periodHint);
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
    const safeId = escapeHtml(ch.id);
    const safePeriod = ch.period === 'weekly' ? 'weekly' : 'daily';

    let actionHtml;
    if (claimed) {
        actionHtml = `<span class="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-950/70 border border-emerald-500/40 text-xs sm:text-sm font-extrabold text-emerald-300">✓ Hotovo</span>`;
    } else if (ready) {
        actionHtml = `
            <button type="button" onclick="claimChallengeReward('${safeId}', '${safePeriod}')"
                class="w-full px-3 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-yellow-400 text-slate-950 text-xs sm:text-sm font-black hover:brightness-110 transition shadow-lg">
                Vybrat +${ch.reward} 🪙
            </button>`;
    } else {
        actionHtml = `<span class="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-slate-900 border border-amber-500/25 text-sm sm:text-base font-black text-amber-300">+${ch.reward} 🪙</span>`;
    }

    const borderCls = claimed
        ? 'border-emerald-500/50 bg-emerald-950/30'
        : ready
            ? 'border-amber-400/80 bg-amber-950/35 shadow-xl shadow-amber-950/50 ring-1 ring-amber-400/40'
            : safePeriod === 'daily'
                ? 'border-amber-500/30 bg-slate-950/80 hover:border-amber-400/50'
                : 'border-sky-500/30 bg-slate-950/80 hover:border-sky-400/50';

    return `
        <div class="rounded-2xl border ${borderCls} p-4 sm:p-5 flex flex-col justify-between gap-4 min-w-0 h-full transition">
            <div class="space-y-2.5 text-center">
                <div class="flex items-center justify-center h-14">
                    <span class="text-4xl sm:text-5xl leading-none">${escapeHtml(ch.icon)}</span>
                </div>
                <h4 class="text-sm sm:text-base font-extrabold text-white leading-snug">${escapeHtml(ch.title)}</h4>
                <p class="text-xs sm:text-sm text-slate-300/90 leading-relaxed">${escapeHtml(ch.desc)}</p>
            </div>
            <div class="space-y-2.5 pt-2 border-t border-slate-800/70">
                <div class="flex items-center justify-between text-xs font-bold">
                    <span class="${ready ? 'text-amber-300' : claimed ? 'text-emerald-300' : 'text-slate-400'}">
                        ${claimed ? 'Dokončeno' : ready ? 'Splněno!' : 'Postup'}
                    </span>
                    <span class="text-white tabular-nums">${shownProgress} / ${ch.target}</span>
                </div>
                <div class="w-full h-2.5 rounded-full bg-slate-800 overflow-hidden">
                    <div class="h-full transition-all duration-300 ${claimed
                        ? 'bg-emerald-500'
                        : ready
                            ? 'bg-gradient-to-r from-amber-500 to-yellow-300'
                            : 'bg-gradient-to-r from-sky-500 to-emerald-400'}" style="width:${pct}%"></div>
                </div>
                <div class="flex items-center justify-center pt-1">${actionHtml}</div>
            </div>
        </div>
    `;
}

export function renderChallengesModal() {
    const container = document.getElementById('challenges-list');
    if (!container) return;

    const dailyList = getActiveChallenges('daily');
    const weeklyList = getActiveChallenges('weekly');
    const cs = ensureChallengeBuckets(state.userProfile?.challengeState);
    const dailyReadyCount = dailyList.filter(ch => isChallengeReady(cs, ch)).length;
    const weeklyReadyCount = weeklyList.filter(ch => isChallengeReady(cs, ch)).length;
    const isDaily = activeChallengesTab !== 'weekly';

    const dailyBadge = dailyReadyCount > 0
        ? `<span class="ml-2 px-2 py-0.5 rounded-full text-xs font-black bg-amber-400 text-slate-950">${dailyReadyCount}</span>`
        : '';
    const weeklyBadge = weeklyReadyCount > 0
        ? `<span class="ml-2 px-2 py-0.5 rounded-full text-xs font-black bg-amber-400 text-slate-950">${weeklyReadyCount}</span>`
        : '';

    const tabsHtml = `
        <div class="flex items-center justify-center gap-2 mb-6 p-1.5 bg-slate-950 rounded-2xl border border-slate-800 max-w-lg mx-auto w-full">
            <button type="button" onclick="setChallengesTab('daily')"
                class="flex-1 py-2.5 px-4 rounded-xl text-sm sm:text-base font-extrabold transition flex items-center justify-center ${isDaily
                    ? 'bg-amber-500 text-slate-950 shadow-lg'
                    : 'text-slate-400 hover:text-white'}">
                📅 Denní (${dailyList.length})${dailyBadge}
            </button>
            <button type="button" onclick="setChallengesTab('weekly')"
                class="flex-1 py-2.5 px-4 rounded-xl text-sm sm:text-base font-extrabold transition flex items-center justify-center ${!isDaily
                    ? 'bg-sky-500 text-slate-950 shadow-lg'
                    : 'text-slate-400 hover:text-white'}">
                📆 Týdenní (${weeklyList.length})${weeklyBadge}
            </button>
        </div>
    `;

    const activeList = isDaily ? dailyList : weeklyList;
    const bodyHtml = activeList.length === 0
        ? `<div class="py-16 text-center bg-slate-950/60 border border-slate-800 rounded-2xl text-slate-400 text-sm sm:text-base">
                Momentálně nejsou aktivní žádné ${isDaily ? 'denní' : 'týdenní'} výzvy.
           </div>`
        : `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5">
                ${activeList.map(ch => renderChallengeTile(ch, cs)).join('')}
           </div>`;

    container.innerHTML = `${tabsHtml}${bodyHtml}`;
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