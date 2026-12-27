import { db, runTransaction, roomDoc, userDoc } from '../firebase.js';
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

const MACHACEK_ROUND_END_SECONDS = 10;

// Lokální stav odpočtu 10 s na závěrečné obrazovce a sledování animací kostek
let roundEndCountdownTimer = null;
let activeRoundEndKey = null;
let activeRoundEndDeadlineMs = 0;
let roundEndResetInFlightKey = null;
let lastAnimatedRollKey = '';
let lastAnimatedRevealKey = '';
let lastRenderCtx = null;

export function createMachacekRoundEndMeta() {
    const now = Date.now();
    return {
        roundEndId: `${now}_${Math.random().toString(36).slice(2, 8)}`,
        roundEndAt: now,
        returnToWaitingAt: now + MACHACEK_ROUND_END_SECONDS * 1000
    };
}

export function clearMachacekRoundEndTimer() {
    if (roundEndCountdownTimer) {
        clearInterval(roundEndCountdownTimer);
        roundEndCountdownTimer = null;
    }
    activeRoundEndKey = null;
    activeRoundEndDeadlineMs = 0;
    lastRenderCtx = null;
}

async function returnMachacekToWaiting(tableId, expectedRoundEndId) {
    const guardKey = expectedRoundEndId || 'legacy_machacek_end';
    if (roundEndResetInFlightKey === guardKey) return;
    roundEndResetInFlightKey = guardKey;

    try {
        await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const latest = snap.data();
            if (latest.gameType !== 'machacek' || latest.status !== 'round_end') return;
            if (expectedRoundEndId && latest.gameState?.roundEndId !== expectedRoundEndId) return;

            const players = Array.isArray(latest.players) ? latest.players : [];
            const validUidSet = new Set(players.map(p => p.uid));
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
        console.error('Chyba návratu Macháčka na sázky:', err);
        roundEndResetInFlightKey = null;
        if (state.currentRoomId === tableId && state.currentRoomData?.status === 'round_end') {
            setTimeout(() => {
                if (state.currentRoomId === tableId && state.currentRoomData?.status === 'round_end') {
                    returnMachacekToWaiting(tableId, expectedRoundEndId);
                }
            }, 1500);
        }
    }
}

function ensureRoundEndCountdown(room, gs) {
    const tableId = room.id || 'table_machacek';
    const expectedId = gs.roundEndId || null;
    const endKey = expectedId || String(gs.returnToWaitingAt || gs.roundEndAt || 'legacy_machacek_end');

    if (activeRoundEndKey !== endKey) {
        if (roundEndCountdownTimer) {
            clearInterval(roundEndCountdownTimer);
            roundEndCountdownTimer = null;
        }
        activeRoundEndKey = endKey;
        const rawRemaining = gs.returnToWaitingAt
            ? gs.returnToWaitingAt - Date.now()
            : MACHACEK_ROUND_END_SECONDS * 1000;
        const clampedRemaining = Math.min(MACHACEK_ROUND_END_SECONDS * 1000, Math.max(0, rawRemaining));
        activeRoundEndDeadlineMs = Date.now() + clampedRemaining;

        if (clampedRemaining <= 0) {
            returnMachacekToWaiting(tableId, expectedId);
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
            const pct = Math.max(0, Math.min(100, (remMs / (MACHACEK_ROUND_END_SECONDS * 1000)) * 100));

            const countEl = document.getElementById('machacek-return-countdown');
            if (countEl) countEl.textContent = String(remSec);
            const progEl = document.getElementById('machacek-return-progress');
            if (progEl) progEl.style.width = `${pct}%`;

            if (remMs <= 0) {
                if (roundEndCountdownTimer) {
                    clearInterval(roundEndCountdownTimer);
                    roundEndCountdownTimer = null;
                }
                const statusBox = document.getElementById('machacek-return-countdown-text');
                if (statusBox) statusBox.textContent = 'Vracím na sázky a pravidla...';
                returnMachacekToWaiting(tableId, expectedId);
            }
        }, 200);
    }
}

function getPlayerNick(players, uid) {
    return state.allUsersMap[uid]?.nickname || players.find(p => p?.uid === uid)?.nickname || 'Hráč';
}

function getPlayerAvatar(players, uid) {
    return state.allUsersMap[uid]?.avatar || players.find(p => p?.uid === uid)?.avatar || '😎';
}

function pickNextAliveUid(players, aliveSet, fromUid) {
    if (!Array.isArray(players) || players.length === 0 || aliveSet.size === 0) return null;
    const startIdx = players.findIndex(p => p?.uid === fromUid);
    if (startIdx === -1) {
        return players.find(p => aliveSet.has(p?.uid))?.uid || [...aliveSet][0] || null;
    }
    for (let step = 1; step <= players.length; step++) {
        const cand = players[(startIdx + step) % players.length];
        if (cand && aliveSet.has(cand.uid)) return cand.uid;
    }
    return [...aliveSet][0] || null;
}

function getMinAllowedRank(gs) {
    if (!gs?.lastDeclarerUid || gs.declaredValue === null || gs.declaredValue === undefined) {
        return 0;
    }
    const prevVal = Number(gs.declaredValue);
    const prevRank = getMachacekRank(prevVal);
    if (prevRank === -1) return 0;
    // Pokud předchozí hráč nahlásil 21 (Macháček), může další hráč buď pochybovat, nebo se ho pokusit srovnat hlášením 21
    if (prevVal === 21) return prevRank;
    return prevRank + 1;
}

function renderMysteryDieSVG(sizeClass = 'w-16 h-16 sm:w-20 sm:h-20') {
    return `
        <svg viewBox="0 0 100 100" class="${sizeClass} drop-shadow-xl">
            <rect x="4" y="4" width="92" height="92" rx="18" fill="#1e293b" stroke="#475569" stroke-width="4" />
            <text x="50" y="64" text-anchor="middle" fill="#fbbf24" font-size="48" font-weight="900" font-family="Inter, sans-serif">?</text>
        </svg>
    `;
}

// ---------- Výpočet konečného pořadí a rozdělení hlavního / bočních banků ----------

export function buildMachacekFinalRankingAndPots(players, gs, fallbackPot = 0) {
    const safePlayers = Array.isArray(players) ? players : [];
    const activeUidSet = new Set(safePlayers.map(p => p.uid));
    const bets = gs.bets || {};

    const aliveRemaining = [...new Set(
        (Array.isArray(gs.aliveUids) ? gs.aliveUids : []).filter(uid => activeUidSet.has(uid))
    )];
    const aliveSet = new Set(aliveRemaining);

    const elimEntries = Array.isArray(gs.eliminationOrder) ? gs.eliminationOrder : [];
    const elimReasonByUid = {};
    for (const entry of elimEntries) {
        if (entry?.uid && !elimReasonByUid[entry.uid]) {
            elimReasonByUid[entry.uid] = entry.reason || 'Vyřazen';
        }
    }

    // Pořadí vyřazených od posledního vyřazeného (2. místo) po prvního vyřazeného (poslední místo)
    const orderedEliminatedUids = [];
    for (let i = elimEntries.length - 1; i >= 0; i--) {
        const uid = elimEntries[i]?.uid;
        if (uid && activeUidSet.has(uid) && !aliveSet.has(uid) && !orderedEliminatedUids.includes(uid)) {
            orderedEliminatedUids.push(uid);
        }
    }
    for (const p of safePlayers) {
        if (!aliveSet.has(p.uid) && !orderedEliminatedUids.includes(p.uid)) {
            orderedEliminatedUids.push(p.uid);
        }
    }

    const ranking = [];
    aliveRemaining.forEach(uid => {
        ranking.push({
            uid,
            nickname: getPlayerNick(safePlayers, uid),
            avatar: getPlayerAvatar(safePlayers, uid),
            rank: 1,
            isWinner: true,
            statusLabel: 'Přežil do konce',
            bet: Math.max(0, Number(bets[uid]) || 0),
            won: 0
        });
    });

    let nextRank = aliveRemaining.length + 1;
    orderedEliminatedUids.forEach(uid => {
        ranking.push({
            uid,
            nickname: getPlayerNick(safePlayers, uid),
            avatar: getPlayerAvatar(safePlayers, uid),
            rank: nextRank++,
            isWinner: false,
            statusLabel: elimReasonByUid[uid] || 'Vyřazen',
            bet: Math.max(0, Number(bets[uid]) || 0),
            won: 0
        });
    });

    const rankByUid = Object.fromEntries(ranking.map(r => [r.uid, r]));
    const potsToPay = (Array.isArray(gs.pots) && gs.pots.length > 0)
        ? gs.pots
        : (fallbackPot > 0
            ? [{ label: 'Hlavní bank', amount: fallbackPot, eligibleUids: safePlayers.map(p => p.uid) }]
            : []);

    const potResults = [];
    const winningsByUid = {};
    safePlayers.forEach(p => { winningsByUid[p.uid] = 0; });

    for (const potObj of potsToPay) {
        let eligible = (Array.isArray(potObj?.eligibleUids) ? potObj.eligibleUids : []).filter(uid => activeUidSet.has(uid));
        if (eligible.length === 0) {
            eligible = aliveRemaining.length > 0 ? [...aliveRemaining] : safePlayers.map(p => p.uid);
        }
        if (eligible.length === 0) continue;

        const bestRank = Math.min(...eligible.map(uid => rankByUid[uid]?.rank ?? 999));
        const potWinners = eligible.filter(uid => (rankByUid[uid]?.rank ?? 999) === bestRank);
        const amount = Math.max(0, Number(potObj?.amount) || 0);
        const baseShare = Math.floor(amount / potWinners.length);
        const remainder = amount % potWinners.length;

        const shares = potWinners.map((uid, idx) => {
            const share = baseShare + (idx < remainder ? 1 : 0);
            winningsByUid[uid] = (winningsByUid[uid] || 0) + share;
            return { uid, amount: share };
        });

        potResults.push({
            label: potObj?.label || 'Bank',
            amount,
            eligibleUids: eligible,
            winnerUids: potWinners,
            shares
        });
    }

    ranking.forEach(r => { r.won = winningsByUid[r.uid] || 0; });
    const winnerUids = ranking.filter(r => r.rank === 1).map(r => r.uid);

    const potText = potResults.map(pr => {
        const wNames = pr.winnerUids.map(u => getPlayerNick(safePlayers, u)).join(' & ');
        return `${pr.label} (${pr.amount} 🪙) → ${wNames}`;
    }).join(' | ');

    const topNames = winnerUids.map(u => getPlayerNick(safePlayers, u)).join(' & ');
    const summaryText = winnerUids.length > 1
        ? `🏆 Remíza na 1. místě: ${topNames}!`
        : `🏆 Vítěz Macháčka: ${topNames}!`;

    return {
        finalRanking: ranking,
        potResults,
        winnerUids,
        winningsByUid,
        summaryText,
        potText
    };
}

// ---------- Pomocné komponenty UI ----------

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

function renderMachacekStandings(room, gs) {
    const players = Array.isArray(room.players) ? room.players : [];
    const bets = gs.bets || {};
    const aliveSet = new Set(Array.isArray(gs.aliveUids) ? gs.aliveUids : []);

    return `
        <div class="w-full max-w-3xl">
            <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5 px-1">
                <span class="text-[11px] font-bold uppercase tracking-wider text-emerald-200/80">
                    Kolo ${gs.roundNumber || 1} • Ve hře: ${aliveSet.size}/${players.length}
                </span>
                ${gs.lastDeclarerUid && gs.declaredValue ? `
                    <span class="px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[10px] font-extrabold">
                        🗣️ Aktuální hlášení: ${escapeHtml(getPlayerNick(players, gs.lastDeclarerUid))} → ${escapeHtml(getMachacekLabel(gs.declaredValue))}
                    </span>
                ` : ''}
            </div>

            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
                ${players.map(p => {
                    const isAlive = aliveSet.has(p.uid);
                    const isActive = isAlive && gs.activePlayerUid === p.uid;
                    const isLastDeclarer = isAlive && gs.lastDeclarerUid === p.uid;

                    let cardCls = 'bg-black/35 border-white/10';
                    let badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-900/70 text-emerald-200 font-semibold">✓ Ve hře</span>`;

                    if (!isAlive) {
                        cardCls = 'bg-black/20 border-white/5 opacity-55';
                        badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-rose-950/90 text-rose-300 font-bold">☠️ Venku</span>`;
                    } else if (isActive) {
                        cardCls = 'bg-amber-950/55 border-amber-400 shadow-lg';
                        if (gs.phase === 'declare') {
                            badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 font-extrabold">🎯 Volí číslo</span>`;
                        } else if (gs.lastDeclarerUid) {
                            badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 font-extrabold">🤔 Rozhoduje</span>`;
                        } else {
                            badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 font-extrabold">🎲 Hází</span>`;
                        }
                    } else if (isLastDeclarer) {
                        cardCls = 'bg-violet-950/45 border-violet-400/60';
                        badgeHtml = `<span class="text-[10px] px-1.5 py-0.5 rounded bg-violet-600/80 text-white font-bold">🗣️ ${escapeHtml(String(gs.declaredValue ?? ''))}</span>`;
                    }

                    return `
                        <div class="rounded-xl border px-2.5 py-2 transition ${cardCls}">
                            <div class="flex items-center justify-between gap-1">
                                <span class="text-xs font-extrabold text-white truncate ${!isAlive ? 'line-through text-slate-400' : ''}">
                                    ${escapeHtml(getPlayerAvatar(players, p.uid))} ${escapeHtml(getPlayerNick(players, p.uid))}
                                </span>
                                <span class="text-[10px] text-amber-300/85 font-bold shrink-0">${bets[p.uid] || 0} 🪙</span>
                            </div>
                            <div class="mt-1.5 flex items-center justify-end">${badgeHtml}</div>
                        </div>
                    `;
                }).join('')}
            </div>
        </div>
    `;
}

function renderLastRevealCard(reveal, animate = false) {
    if (!reveal || !Array.isArray(reveal.actualRoll) || reveal.actualRoll.length !== 2) return '';
    return `
        <div class="w-full max-w-md rounded-2xl border ${reveal.wasTruth ? 'border-emerald-400/50 bg-emerald-950/45' : 'border-rose-400/50 bg-rose-950/45'} p-3 space-y-2 text-center shadow-lg">
            <p class="text-[11px] uppercase tracking-wider font-extrabold ${reveal.wasTruth ? 'text-emerald-300' : 'text-rose-300'}">
                ${reveal.wasTruth ? '✅ Poslední odhalení: PRAVDA!' : '💥 Poslední odhalení: BLAF!'}
            </p>
            <p class="text-xs text-slate-200">
                <strong>${escapeHtml(reveal.doubterNick)}</strong> nevěřil hráči <strong>${escapeHtml(reveal.declarerNick)}</strong>
                (hlásil <strong class="text-amber-300">${escapeHtml(getMachacekLabel(reveal.declaredValue))}</strong>)
            </p>
            <div class="flex items-center justify-center gap-2 py-0.5">
                ${renderDiceSVG(reveal.actualRoll[0], animate, 'w-11 h-11 sm:w-12 sm:h-12')}
                ${renderDiceSVG(reveal.actualRoll[1], animate, 'w-11 h-11 sm:w-12 sm:h-12')}
                <span class="text-sm font-black text-white ml-1">= ${escapeHtml(getMachacekLabel(reveal.actualValue))}</span>
            </div>
            <p class="text-xs font-bold ${reveal.wasTruth ? 'text-rose-200' : 'text-rose-200'}">
                ☠️ Vypadl: <strong>${escapeHtml(reveal.loserNick)}</strong>
            </p>
        </div>
    `;
}

function renderNumberSelectionGrid(actualValue, minRank) {
    const canDeclareTruth = getMachacekRank(actualValue) >= minRank;

    const buttonsHtml = MACHACEK_ORDER.map(val => {
        const rank = getMachacekRank(val);
        const allowed = rank >= minRank;
        const isActual = val === actualValue;
        const isMachacek = val === 21;
        const isPair = Math.floor(val / 10) === (val % 10);

        if (!allowed) {
            return `
                <button type="button" disabled
                    class="relative min-h-[46px] px-1.5 py-2 rounded-xl border border-white/5 bg-black/25 text-slate-600 font-bold text-sm line-through cursor-not-allowed select-none opacity-45">
                    ${val}
                    ${isActual ? `<span class="block text-[9px] font-bold text-rose-400/90 no-underline leading-tight">hozeno</span>` : ''}
                </button>
            `;
        }

        let cls = 'bg-slate-900/90 hover:bg-amber-500/25 border-white/15 hover:border-amber-400 text-white';
        let subLabel = '';

        if (isActual && canDeclareTruth) {
            cls = 'bg-emerald-600/35 hover:bg-emerald-500/50 border-emerald-400 text-emerald-100 ring-2 ring-emerald-400/70 shadow-[0_0_18px_rgba(52,211,153,0.45)]';
            subLabel = `<span class="block text-[9px] font-extrabold uppercase text-emerald-200 leading-tight">✓ tvůj hod</span>`;
        } else if (isMachacek) {
            cls = 'bg-gradient-to-br from-amber-500/40 to-yellow-500/25 hover:from-amber-400/55 hover:to-yellow-400/40 border-amber-400 text-amber-200 shadow-lg';
            subLabel = `<span class="block text-[9px] font-extrabold uppercase text-amber-300 leading-tight">Macháček!</span>`;
        } else if (isPair) {
            cls = 'bg-violet-950/75 hover:bg-violet-800/75 border-violet-400/50 hover:border-violet-300 text-violet-100';
            subLabel = `<span class="block text-[9px] font-semibold text-violet-300/90 leading-tight">Indián</span>`;
        }

        return `
            <button type="button" data-machacek-val="${val}"
                class="relative min-h-[46px] px-1.5 py-1.5 rounded-xl border font-black text-sm sm:text-base transition active:scale-95 cursor-pointer flex flex-col items-center justify-center ${cls}">
                <span class="leading-none">${val}</span>
                ${subLabel}
            </button>
        `;
    }).join('');

    return `
        <div class="w-full max-w-xl bg-black/40 border border-white/10 rounded-2xl p-3 space-y-2.5">
            <p class="text-xs text-center font-semibold ${canDeclareTruth ? 'text-emerald-200' : 'text-amber-200'}">
                ${canDeclareTruth
                    ? 'Klikni na číslo níže — okamžitě se nahlásí (tvůj skutečný hod je označen zeleně).'
                    : `⚠️ Hodil jsi <strong>${escapeHtml(getMachacekLabel(actualValue))}</strong>, což nestačí — musíš blafovat! Klikni na vyšší číslo.`}
            </p>
            <div class="grid grid-cols-3 sm:grid-cols-7 gap-1.5 sm:gap-2">
                ${buttonsHtml}
            </div>
        </div>
    `;
}

// ---------- Hlavní vykreslení stolu Macháček ----------

export function renderMachacekTable(room, isPlayer, isHost) {
    lastRenderCtx = { room, isPlayer, isHost };
    const statusText = document.getElementById('table-status-text');
    const center = document.getElementById('table-center-content');
    const actions = document.getElementById('table-actions-area');
    const gs = room.gameState || {};
    const players = Array.isArray(room.players) ? room.players : [];

    // Delegovaný listener na okamžitý výběr čísla bez potvrzovacího tlačítka
    if (center && center.dataset.machacekBound !== '1') {
        center.dataset.machacekBound = '1';
        center.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-machacek-val]');
            if (!btn || btn.disabled || !center.contains(btn)) return;
            const val = Number(btn.dataset.machacekVal);
            if (getMachacekRank(val) === -1) return;
            center.querySelectorAll('button[data-machacek-val]').forEach(b => { b.disabled = true; });
            declareMachacekValue(val);
        });
    }

    if (room.status !== 'round_end') {
        if (roundEndCountdownTimer) {
            clearInterval(roundEndCountdownTimer);
            roundEndCountdownTimer = null;
        }
        activeRoundEndKey = null;
        activeRoundEndDeadlineMs = 0;
        roundEndResetInFlightKey = null;
    }

    if (room.status !== 'playing') {
        lastAnimatedRollKey = '';
        lastAnimatedRevealKey = '';
    }

    // --- FÁZE ČEKÁNÍ (startovací obrazovka se sázkami) ---
    if (room.status === 'waiting') {
        statusText.textContent = players.length < 2
            ? 'Čekání na alespoň 2 hráče ke stolu Macháček...'
            : 'Zvolte si každý svou sázku (2–20 🪙) a klikněte na Připraven!';
        center.innerHTML = `
            <div class="text-center space-y-4 max-w-xl">
                <div class="flex items-center justify-center gap-3">
                    ${renderDiceSVG(2, false, 'w-14 h-14 sm:w-16 sm:h-16')}
                    ${renderDiceSVG(1, false, 'w-14 h-14 sm:w-16 sm:h-16')}
                </div>
                <div class="bg-black/35 border border-white/10 rounded-2xl p-4 text-left text-xs text-emerald-100/90 space-y-2">
                    <p class="font-extrabold text-amber-300 text-sm text-center">Pravidla hry Macháček</p>
                    <p>• Vyšší kostka jde vždy první: hod 3 a 2 = <strong>32</strong>. Pořadí: <strong>31 &lt; 32 &lt; … &lt; 65 &lt; Indiáni (11–66) &lt; 21 (Macháček!)</strong>.</p>
                    <p>• Po tajném hodu jen <strong>klikni na číslo</strong> — ihned se nahlásí (žádné potvrzování). Musíš hlásit <strong>víc než předchozí hráč</strong> (na 21 lze hlásit 21 nebo pochybovat).</p>
                    <p>• Soupeř si vybere: <strong>Věřím a hodím</strong>, nebo <strong>Nevěřím!</strong> Kdo se spletl (lhář nebo zbytečný pochybovač), vypadává. Každý sází za své (boční banky).</p>
                </div>
            </div>
        `;
        actions.innerHTML = renderHostPreGameControls(room, isHost, '');
        return;
    }

    // --- FÁZE KONCE HRY (10s závěrečná obrazovka -> automatický návrat na sázky) ---
    if (room.status === 'round_end') {
        ensureRoundEndCountdown(room, gs);

        const ranking = Array.isArray(gs.finalRanking) ? gs.finalRanking : [];
        const potResults = Array.isArray(gs.potResults) ? gs.potResults : [];
        const topWinners = ranking.filter(r => r.rank === 1);
        const totalTopWon = topWinners.reduce((sum, r) => sum + (Number(r.won) || 0), 0);
        const revealAnimKey = gs.lastReveal ? `${gs.roundEndId || 'end'}_${gs.lastReveal.actualValue}_${gs.lastReveal.loserUid}` : '';
        const shouldAnimReveal = Boolean(revealAnimKey) && revealAnimKey !== lastAnimatedRevealKey;
        if (revealAnimKey) lastAnimatedRevealKey = revealAnimKey;

        statusText.textContent = gs.summaryText || 'Hra skončila!';

        const winnerSpotlightHtml = topWinners.length > 0 ? `
            <div class="w-full max-w-2xl rounded-2xl bg-gradient-to-br from-amber-500/25 via-yellow-500/15 to-emerald-950/50 border-2 border-amber-400/80 p-4 text-center shadow-2xl space-y-1.5">
                <p class="text-[11px] font-black uppercase tracking-[0.2em] text-amber-300">🎉 Konec hry</p>
                <div class="flex flex-wrap items-center justify-center gap-3">
                    ${topWinners.map(w => `
                        <div class="inline-flex items-center gap-2">
                            <span class="text-3xl sm:text-4xl">${escapeHtml(w.avatar || '👑')}</span>
                            <span class="text-2xl sm:text-3xl font-black text-white">${escapeHtml(w.nickname)}</span>
                        </div>
                    `).join('<span class="text-amber-300 font-black text-xl">&</span>')}
                </div>
                <p class="text-sm sm:text-base font-extrabold text-amber-300">
                    ${topWinners.length === 1
                        ? `Vyhrává celkem <span class="text-xl font-black">+${totalTopWon} 🪙</span>`
                        : `Vítězové si rozdělili <span class="text-xl font-black">+${totalTopWon} 🪙</span>`}
                </p>
            </div>
        ` : '';

        const rankingHtml = ranking.map(r => {
            const bet = Number(r.bet) || 0;
            const won = Number(r.won) || 0;
            const net = won - bet;
            const medal = r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : r.rank === 3 ? '🥉' : `#${r.rank}`;
            return `
                <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border ${r.rank === 1
                    ? 'bg-amber-500/20 border-amber-400 shadow-lg'
                    : 'bg-black/35 border-white/10'}">
                    <div class="flex items-center gap-2 min-w-0">
                        <span class="font-black text-base shrink-0 w-7 text-center">${medal}</span>
                        <div class="min-w-0">
                            <p class="text-sm font-extrabold text-white truncate">
                                ${escapeHtml(r.avatar || '😎')} ${escapeHtml(r.nickname)}
                            </p>
                            <p class="text-[11px] text-slate-300">
                                ${escapeHtml(r.statusLabel || (r.rank === 1 ? 'Vítěz' : 'Vyřazen'))} • Sázka: ${bet} 🪙
                            </p>
                        </div>
                    </div>
                    <div class="text-right shrink-0">
                        <p class="text-sm font-black text-amber-300">+${won} 🪙</p>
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
            <div class="w-full max-w-2xl flex flex-col items-center gap-3">
                ${winnerSpotlightHtml}
                ${gs.lastReveal ? renderLastRevealCard(gs.lastReveal, shouldAnimReveal) : (gs.lastRevealMessage ? `<p class="text-center text-xs text-emerald-100/80">${escapeHtml(gs.lastRevealMessage)}</p>` : '')}
                <div class="w-full space-y-2">${rankingHtml}</div>
                ${potResultsHtml}
            </div>
        `;

        const remMs = Math.max(0, activeRoundEndDeadlineMs - Date.now());
        const remSec = Math.ceil(remMs / 1000);
        const pct = Math.max(0, Math.min(100, (remMs / (MACHACEK_ROUND_END_SECONDS * 1000)) * 100));

        actions.innerHTML = `
            <div class="w-full max-w-md bg-black/40 border border-amber-400/40 rounded-2xl px-4 py-3 flex flex-col items-center gap-2">
                <p id="machacek-return-countdown-text" class="text-xs sm:text-sm font-bold text-amber-200 text-center">
                    ${remMs > 0
                        ? `⏳ Návrat k sázkám a pravidlům za <span id="machacek-return-countdown" class="text-amber-300 font-black tabular-nums">${remSec}</span> s`
                        : 'Vracím na sázky a pravidla...'}
                </p>
                <div class="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                    <div id="machacek-return-progress" class="h-full bg-gradient-to-r from-amber-500 to-yellow-300 transition-all duration-200" style="width:${pct}%"></div>
                </div>
            </div>
        `;
        return;
    }

    // --- HLAVNÍ HRACÍ FÁZE ---
    const activeUid = gs.activePlayerUid;
    const activeName = getPlayerNick(players, activeUid);
    const declarerName = gs.lastDeclarerUid ? getPlayerNick(players, gs.lastDeclarerUid) : '';
    const isMyTurn = isPlayer && activeUid === state.currentUser?.uid;
    const minRank = getMinAllowedRank(gs);

    if (gs.phase === 'declare') {
        const pendingRoll = Array.isArray(gs.pendingRoll) && gs.pendingRoll.length === 2 ? gs.pendingRoll : [1, 1];
        const actualVal = getMachacekRank(gs.actualValue) !== -1
            ? Number(gs.actualValue)
            : formatMachacekValue(pendingRoll[0], pendingRoll[1]);

        const rollAnimKey = `${gs.roundNumber || 1}_${activeUid}_${gs.rollSeq || 0}_${pendingRoll[0]}_${pendingRoll[1]}`;
        const shouldAnimate = isMyTurn && rollAnimKey !== lastAnimatedRollKey;
        if (isMyTurn) lastAnimatedRollKey = rollAnimKey;

        statusText.textContent = isMyTurn
            ? `🎲 Hodil jsi ${getMachacekLabel(actualVal)} — klikni na číslo, které chceš nahlásit!`
            : `🤫 ${activeName} se tajně dívá na své kostky a vybírá hlášení...`;

        if (isMyTurn) {
            center.innerHTML = `
                <div class="w-full flex flex-col items-center gap-3">
                    ${renderMachacekStandings(room, gs)}
                    ${renderSidePotsStrip(gs.pots, players)}

                    <div class="flex flex-col items-center gap-2 bg-black/35 border border-emerald-400/35 rounded-2xl px-6 py-4 shadow-inner">
                        <div class="flex items-center gap-2">
                            <span class="text-[11px] font-bold uppercase tracking-wider text-emerald-300">🔒 Tvůj tajný hod (vidíš jen ty)</span>
                            ${gs.lastDeclarerUid ? `<span class="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-200 font-bold">Před tebou: ${escapeHtml(getMachacekLabel(gs.declaredValue))}</span>` : ''}
                        </div>
                        <div class="flex items-center justify-center gap-3 pt-1">
                            ${renderDiceSVG(pendingRoll[0], shouldAnimate, 'w-16 h-16 sm:w-20 sm:h-20')}
                            ${renderDiceSVG(pendingRoll[1], shouldAnimate, 'w-16 h-16 sm:w-20 sm:h-20')}
                        </div>
                        <p class="text-sm font-black text-white">Padlo ti: <span class="text-emerald-300">${escapeHtml(getMachacekLabel(actualVal))}</span></p>
                    </div>

                    ${renderNumberSelectionGrid(actualVal, minRank)}
                </div>
            `;
            actions.innerHTML = `<p class="text-xs text-emerald-100/75">Stačí kliknout na libovolné povolené číslo výše — žádné potvrzování.</p>`;
        } else {
            center.innerHTML = `
                <div class="w-full flex flex-col items-center gap-3">
                    ${renderMachacekStandings(room, gs)}
                    ${renderSidePotsStrip(gs.pots, players)}

                    <div class="flex flex-col items-center gap-3 bg-black/35 border border-white/10 rounded-2xl px-6 py-6 max-w-md w-full text-center">
                        <div class="flex items-center justify-center gap-3">
                            ${renderMysteryDieSVG()}
                            ${renderMysteryDieSVG()}
                        </div>
                        <p class="text-sm font-bold text-amber-200">${escapeHtml(activeName)} si tajně prohlíží hod...</p>
                        ${gs.lastDeclarerUid ? `<p class="text-xs text-slate-300">Předchozí hlášení: <strong>${escapeHtml(declarerName)}</strong> → <strong class="text-amber-300">${escapeHtml(getMachacekLabel(gs.declaredValue))}</strong></p>` : ''}
                    </div>
                </div>
            `;
            actions.innerHTML = `<p class="text-xs text-emerald-100/75">${isPlayer ? 'Počkej na hlášení soupeře...' : 'Sleduješ hru živě jako divák.'}</p>`;
        }
        return;
    }

    // phase === 'roll'
    const hasDeclaration = Boolean(gs.lastDeclarerUid && gs.declaredValue);
    const revealAnimKey = gs.lastReveal ? `${gs.roundNumber || 1}_${gs.lastReveal.actualValue}_${gs.lastReveal.loserUid}` : '';
    const shouldAnimReveal = Boolean(revealAnimKey) && revealAnimKey !== lastAnimatedRevealKey;
    if (revealAnimKey) lastAnimatedRevealKey = revealAnimKey;

    if (hasDeclaration) {
        statusText.textContent = isMyTurn
            ? `🤔 ${declarerName} hlásí ${getMachacekLabel(gs.declaredValue)} — věříš, nebo ne?`
            : `⏳ ${declarerName} hlásí ${getMachacekLabel(gs.declaredValue)}. ${activeName} se rozhoduje...`;

        center.innerHTML = `
            <div class="w-full flex flex-col items-center gap-3">
                ${renderMachacekStandings(room, gs)}
                ${renderSidePotsStrip(gs.pots, players)}

                <div class="flex flex-col items-center gap-3 bg-black/40 border border-amber-400/40 rounded-2xl px-6 py-5 max-w-md w-full text-center shadow-xl">
                    <p class="text-xs font-bold uppercase tracking-wider text-amber-300">🗣️ Poslední hlášení</p>
                    <p class="text-sm text-slate-200"><strong>${escapeHtml(getPlayerAvatar(players, gs.lastDeclarerUid))} ${escapeHtml(declarerName)}</strong> tvrdí, že hodil:</p>
                    <p class="text-4xl sm:text-5xl font-black text-amber-300 tracking-wide">${escapeHtml(getMachacekLabel(gs.declaredValue))}</p>
                    <div class="flex items-center justify-center gap-3 pt-1">
                        ${renderMysteryDieSVG('w-12 h-12 sm:w-14 sm:h-14')}
                        ${renderMysteryDieSVG('w-12 h-12 sm:w-14 sm:h-14')}
                    </div>
                </div>
            </div>
        `;

        if (isMyTurn) {
            actions.innerHTML = `
                <button type="button" onclick="doubtMachacek()"
                    class="px-6 py-3.5 rounded-2xl bg-gradient-to-r from-rose-600 to-red-500 hover:from-rose-500 hover:to-red-400 text-white font-black text-sm sm:text-base shadow-xl transition active:scale-95">
                    🔍 Nevěřím! (Odhalit)
                </button>
                <button type="button" onclick="rollMachacekDice()"
                    class="px-7 py-3.5 rounded-2xl bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-slate-950 font-black text-sm sm:text-base shadow-xl transition active:scale-95">
                    🎲 Věřím a hodím
                </button>
            `;
        } else {
            actions.innerHTML = `<p class="text-xs text-emerald-100/75">${isPlayer ? 'Čeká se na rozhodnutí soupeře...' : 'Sleduješ hru živě jako divák.'}</p>`;
        }
        return;
    }

    // Začátek kola / první hod po odhalení
    statusText.textContent = isMyTurn
        ? '🎯 Začínáš nové kolo! Hoď tajně dvěma kostkami.'
        : `⏳ ${activeName} se chystá hodit první hod kola...`;

    center.innerHTML = `
        <div class="w-full flex flex-col items-center gap-3">
            ${renderMachacekStandings(room, gs)}
            ${renderSidePotsStrip(gs.pots, players)}
            ${gs.lastReveal ? renderLastRevealCard(gs.lastReveal, shouldAnimReveal) : ''}

            <div class="flex flex-col items-center gap-3 bg-black/35 border border-white/10 rounded-2xl px-6 py-6 max-w-md w-full text-center">
                <div class="flex items-center justify-center gap-3">
                    ${renderMysteryDieSVG()}
                    ${renderMysteryDieSVG()}
                </div>
                <p class="text-sm font-bold text-emerald-100">
                    ${isMyTurn ? 'Hoď kostkami pod kelímek — výsledek uvidíš jen ty.' : `${escapeHtml(activeName)} začíná nové kolo.`}
                </p>
            </div>
        </div>
    `;

    if (isMyTurn) {
        actions.innerHTML = `
            <button type="button" onclick="rollMachacekDice()"
                class="px-8 py-3.5 rounded-2xl bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-slate-950 font-black text-base shadow-2xl transition active:scale-95">
                🎲 Hodit kostkami
            </button>
        `;
    } else {
        actions.innerHTML = `<p class="text-xs text-emerald-100/75">${isPlayer ? 'Počkej na svůj tah...' : 'Sleduješ hru živě jako divák.'}</p>`;
    }
}

// ---------- Herní akce (atomické transakce do Firestore) ----------

export async function rollMachacekDice() {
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
            const aliveUids = Array.isArray(gs.aliveUids) ? gs.aliveUids : [];
            if (latest.status !== 'playing' || latest.gameType !== 'machacek') return { status: 'invalid' };
            if (!players.some(p => p?.uid === myUid) || !aliveUids.includes(myUid)) return { status: 'not_player' };
            if (gs.phase !== 'roll' || gs.activePlayerUid !== myUid) return { status: 'invalid' };

            const d1 = Math.floor(Math.random() * 6) + 1;
            const d2 = Math.floor(Math.random() * 6) + 1;
            const actualValue = formatMachacekValue(d1, d2);
            const myNick = getPlayerNick(players, myUid);

            const baseChat = Array.isArray(latest.chat) ? latest.chat : [];
            const chat = [...baseChat.slice(-38), {
                sender: 'Systém',
                text: `🎲 ${myNick} hodil kostkami a dívá se pod kelímek.`,
                time: Date.now(),
                system: true
            }];

            tx.update(ref, {
                gameState: {
                    ...gs,
                    phase: 'declare',
                    rollSeq: (Number(gs.rollSeq) || 0) + 1,
                    pendingRoll: [d1, d2],
                    actualRoll: [d1, d2],
                    actualValue,
                    lastReveal: null,
                    lastRevealMessage: ''
                },
                chat
            });
            return { status: 'ok' };
        });

        if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba hodu Macháček:', err);
        showToast('Nepodařilo se hodit kostkami.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.rollMachacekDice = rollMachacekDice;

export async function declareMachacekValue(chosenValue) {
    if (!state.currentRoomId || !state.currentRoomData || !state.currentUser || state.userProfile?.banned || state.isActionLocked) return;
    const val = Number(chosenValue);
    if (getMachacekRank(val) === -1) return;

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
            const aliveUids = Array.isArray(gs.aliveUids) ? gs.aliveUids : [];
            if (latest.status !== 'playing' || latest.gameType !== 'machacek') return { status: 'invalid' };
            if (!players.some(p => p?.uid === myUid) || !aliveUids.includes(myUid)) return { status: 'not_player' };
            if (gs.phase !== 'declare' || gs.activePlayerUid !== myUid) return { status: 'invalid' };

            const minRank = getMinAllowedRank(gs);
            if (getMachacekRank(val) < minRank) return { status: 'too_low' };

            const nextUid = pickNextAliveUid(players, new Set(aliveUids), myUid);
            if (!nextUid) return { status: 'invalid' };

            const myNick = getPlayerNick(players, myUid);
            const baseChat = Array.isArray(latest.chat) ? latest.chat : [];
            const chat = [...baseChat.slice(-38), {
                sender: 'Systém',
                text: `🗣️ ${myNick} hlásí ${getMachacekLabel(val)}.`,
                time: Date.now(),
                system: true
            }];

            tx.update(ref, {
                gameState: {
                    ...gs,
                    phase: 'roll',
                    declaredValue: val,
                    lastDeclarerUid: myUid,
                    activePlayerUid: nextUid,
                    lastReveal: null,
                    lastRevealMessage: ''
                },
                chat
            });
            return { status: 'ok' };
        });

        if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        } else if (result?.status === 'too_low') {
            showToast('Musíš nahlásit vyšší hodnotu než předchozí hráč.', 'error');
        }
    } catch (err) {
        console.error('Chyba hlášení Macháček:', err);
        showToast('Nepodařilo se nahlásit číslo.', 'error');
    } finally {
        state.isActionLocked = false;
        if (lastRenderCtx && state.currentRoomId === tableId) {
            renderMachacekTable(state.currentRoomData || lastRenderCtx.room, lastRenderCtx.isPlayer, lastRenderCtx.isHost);
        }
    }
}
window.declareMachacekValue = declareMachacekValue;

export async function doubtMachacek() {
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
            const aliveUids = Array.isArray(gs.aliveUids) ? gs.aliveUids : [];
            if (latest.status !== 'playing' || latest.gameType !== 'machacek') return { status: 'invalid' };
            if (!players.some(p => p?.uid === myUid) || !aliveUids.includes(myUid)) return { status: 'not_player' };
            if (gs.phase !== 'roll' || gs.activePlayerUid !== myUid) return { status: 'invalid' };

            const declarerUid = gs.lastDeclarerUid;
            const declaredValue = Number(gs.declaredValue);
            if (!declarerUid || declarerUid === myUid || getMachacekRank(declaredValue) === -1) {
                return { status: 'invalid' };
            }

            const actualRoll = (Array.isArray(gs.pendingRoll) && gs.pendingRoll.length === 2)
                ? gs.pendingRoll
                : (Array.isArray(gs.actualRoll) && gs.actualRoll.length === 2 ? gs.actualRoll : null);
            if (!actualRoll) return { status: 'invalid' };

            const actualValue = getMachacekRank(gs.actualValue) !== -1
                ? Number(gs.actualValue)
                : formatMachacekValue(actualRoll[0], actualRoll[1]);

            const wasTruth = getMachacekRank(actualValue) >= getMachacekRank(declaredValue);
            const loserUid = wasTruth ? myUid : declarerUid;
            const myNick = getPlayerNick(players, myUid);
            const declarerNick = getPlayerNick(players, declarerUid);
            const loserNick = getPlayerNick(players, loserUid);
            const loserAvatar = getPlayerAvatar(players, loserUid);

            const revealMsg = wasTruth
                ? `🔍 ${myNick} nevěřil hráči ${declarerNick} (${getMachacekLabel(declaredValue)}). Padlo [${actualRoll[0]}, ${actualRoll[1]}] = ${getMachacekLabel(actualValue)} — PRAVDA! ☠️ ${loserNick} vypadává.`
                : `🔍 ${myNick} nevěřil hráči ${declarerNick} (${getMachacekLabel(declaredValue)}). Padlo [${actualRoll[0]}, ${actualRoll[1]}] = ${getMachacekLabel(actualValue)} — BLAF! ☠️ ${loserNick} vypadává.`;

            const lastReveal = {
                doubterUid: myUid,
                doubterNick: myNick,
                declarerUid,
                declarerNick,
                declaredValue,
                actualRoll: [actualRoll[0], actualRoll[1]],
                actualValue,
                wasTruth,
                loserUid,
                loserNick,
                message: revealMsg
            };

            const nextAliveUids = aliveUids.filter(uid => uid !== loserUid);
            const elimReason = wasTruth
                ? `Nevěřil pravdě (${getMachacekLabel(declaredValue)})`
                : `Blafoval (hlásil ${getMachacekLabel(declaredValue)}, padlo ${getMachacekLabel(actualValue)})`;
            const eliminationOrder = [...(Array.isArray(gs.eliminationOrder) ? gs.eliminationOrder : [])];
            if (!eliminationOrder.some(e => e?.uid === loserUid)) {
                eliminationOrder.push({
                    uid: loserUid,
                    nickname: loserNick,
                    avatar: loserAvatar,
                    reason: elimReason
                });
            }

            const baseChat = Array.isArray(latest.chat) ? latest.chat : [];
            const chat = [...baseChat.slice(-37), {
                sender: 'Systém',
                text: revealMsg,
                time: Date.now(),
                system: true
            }];

            // Konec hry — zbývá jediný vítěz -> výplata banků + 10s závěrečná obrazovka
            if (nextAliveUids.length <= 1) {
                const nextBaseGs = {
                    ...gs,
                    aliveUids: nextAliveUids,
                    eliminationOrder,
                    lastReveal,
                    lastRevealMessage: revealMsg
                };
                const fin = buildMachacekFinalRankingAndPots(players, nextBaseGs, Math.max(0, Number(latest.pot) || 0));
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
                        wins: (Number(uData.wins) || 0) + (winRank1Set.has(uid) ? 1 : 0)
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
                        ...nextBaseGs,
                        ...createMachacekRoundEndMeta(),
                        phase: 'round_end',
                        activePlayerUid: null,
                        pendingRoll: null,
                        actualRoll: null,
                        actualValue: null,
                        declaredValue: null,
                        lastDeclarerUid: null,
                        finalRanking: fin.finalRanking,
                        potResults: fin.potResults,
                        winnerUids: fin.winnerUids,
                        summaryText: fin.summaryText
                    },
                    chat
                });
                return { status: 'ok' };
            }

            // Hra pokračuje dalším kolem (začíná další živý hráč po vyřazeném)
            const nextStarterUid = pickNextAliveUid(players, new Set(nextAliveUids), loserUid);
            tx.update(ref, {
                gameState: {
                    ...gs,
                    aliveUids: nextAliveUids,
                    eliminationOrder,
                    activePlayerUid: nextStarterUid,
                    roundNumber: (Number(gs.roundNumber) || 1) + 1,
                    phase: 'roll',
                    pendingRoll: null,
                    actualRoll: null,
                    actualValue: null,
                    declaredValue: null,
                    lastDeclarerUid: null,
                    lastReveal,
                    lastRevealMessage: revealMsg
                },
                chat
            });
            return { status: 'ok' };
        });

        if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba odhalení Macháček:', err);
        showToast('Nepodařilo se odhalit hod.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.doubtMachacek = doubtMachacek;

// Synchronní přechod při odchodu hráče uprostřed rozehraného Macháčka (voláno uvnitř transakce v js/room.js)
export function buildMachacekLeaveTransition(room, targetUid, remainingPlayers, chat) {
    const gs = room.gameState || {};
    const origPlayers = Array.isArray(room.players) ? room.players : [];
    const remainingSet = new Set(remainingPlayers.map(p => p.uid));

    const updatedAlive = (Array.isArray(gs.aliveUids) ? gs.aliveUids : []).filter(id => id !== targetUid && remainingSet.has(id));
    const updatedPots = (Array.isArray(gs.pots) ? gs.pots : []).map(pt => ({
        ...pt,
        eligibleUids: (Array.isArray(pt.eligibleUids) ? pt.eligibleUids : []).filter(uid => remainingSet.has(uid))
    }));
    const updatedElim = (Array.isArray(gs.eliminationOrder) ? gs.eliminationOrder : []).filter(e => remainingSet.has(e?.uid));

    const baseGs = {
        ...gs,
        aliveUids: updatedAlive,
        pots: updatedPots,
        eliminationOrder: updatedElim
    };

    if (updatedAlive.length <= 1) {
        const fin = buildMachacekFinalRankingAndPots(remainingPlayers, baseGs, Math.max(0, Number(room.pot) || 0));
        const nextChat = [...chat, {
            sender: 'Systém',
            text: `${fin.summaryText} ${fin.potText}`,
            time: Date.now(),
            system: true
        }];
        return {
            status: 'round_end',
            gameState: {
                ...baseGs,
                ...createMachacekRoundEndMeta(),
                phase: 'round_end',
                activePlayerUid: null,
                pendingRoll: null,
                actualRoll: null,
                actualValue: null,
                declaredValue: null,
                lastDeclarerUid: null,
                finalRanking: fin.finalRanking,
                potResults: fin.potResults,
                winnerUids: fin.winnerUids,
                summaryText: fin.summaryText,
                lastRevealMessage: 'Soupeř opustil stůl — konečné pořadí určeno.'
            },
            chat: nextChat,
            winningsByUid: fin.winningsByUid,
            winnerUids: fin.winnerUids
        };
    }

    if (gs.activePlayerUid === targetUid || gs.lastDeclarerUid === targetUid) {
        const nextStarter = pickNextAliveUid(origPlayers, new Set(updatedAlive), targetUid);
        return {
            status: 'playing',
            gameState: {
                ...baseGs,
                activePlayerUid: nextStarter,
                roundNumber: (Number(gs.roundNumber) || 1) + 1,
                phase: 'roll',
                pendingRoll: null,
                actualRoll: null,
                actualValue: null,
                declaredValue: null,
                lastDeclarerUid: null,
                lastReveal: null,
                lastRevealMessage: 'Hráč na tahu opustil stůl — začíná nové kolo.'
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
