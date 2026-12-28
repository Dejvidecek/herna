import {
    db,
    runTransaction,
    onSnapshot,
    roomDoc,
    userDoc
} from '../firebase.js';
import {
    state,
    SLOT_BETS,
    SLOT_SYMBOLS,
    SLOT_SYMBOL_MAP,
    SLOT_PAYLINES,
    normalizeSlotBet,
    getSlotSymbolPayout,
    createDefaultSlotState,
    serializeSlotGrid,
    deserializeSlotGrid
} from '../state.js';
import { escapeHtml, showToast } from '../utils.js';
import { leaveRoomLocal } from '../room.js';
import { startPresenceHeartbeat, stopPresenceHeartbeat } from '../presence.js';
import { applyChallengeEventToUserData } from '../challenges.js';
import { SHOP_ITEM_MAP, getNameplateStyles, getEquippedAvatarEmoji, resolveUserCustomization } from '../catalog.js';

// Všechny platné kombinace 2 a 3 linií stejného symbolu (bez vzniku nechtěné další linie)
const SLOT_TWO_LINE_COMBOS = [
    [0, 1], [0, 2], [1, 2],
    [0, 3], [0, 4],
    [1, 3], [1, 4],
    [2, 3], [2, 4],
    [3, 4]
];

const SLOT_THREE_LINE_COMBOS = [
    [0, 1, 3], [0, 1, 4],
    [1, 2, 3], [1, 2, 4]
];

// Disjunktní kombinace vodorovných řádků pro různé symboly
const SLOT_TWO_ROW_MIXED_COMBOS = [
    [0, 1], [0, 2], [1, 2]
];

// Rozdělení tvaru výhry u výherního spinu (součet = 1.00)
const SLOT_WIN_LINE_DISTRIBUTION = {
    single: 0.58,
    doubleSame: 0.14,
    doubleMixed: 0.22,
    tripleSame: 0.02,
    tripleMixed: 0.04
};

const SLOT_WIN_CARD_REVEAL_MS = 750;

// Lokální časovač pro dočasné odkrytí uhodnuté karty v Riziku (bez zásahu do state.js)
let slotWinCardRevealSeq = null;
let slotWinCardRevealUntil = 0;
let slotWinCardFlipBackTimer = null;
let plumGradCounter = 0;
const slotChatDeleteTargets = new Map();

function randRange(min, max) {
    return Math.round(min + Math.random() * (max - min));
}

function shuffleArray(items) {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function sanitizeLockedReels(raw) {
    if (!Array.isArray(raw)) return [];
    const unique = [];
    for (const item of raw) {
        const n = Number(item);
        if ((n === 0 || n === 1 || n === 2) && !unique.includes(n)) {
            unique.push(n);
        }
    }
    return unique.length === 2 ? unique.sort((a, b) => a - b) : [];
}

function hasPairOnFirstTwoReels(grid) {
    for (const line of SLOT_PAYLINES) {
        const c0 = line.cells.find(([c]) => c === 0);
        const c1 = line.cells.find(([c]) => c === 1);
        const s0 = c0 ? grid[c0[0]]?.[c0[1]] : null;
        const s1 = c1 ? grid[c1[0]]?.[c1[1]] : null;
        if (s0 && s0 === s1) {
            return s0;
        }
    }
    return null;
}

function generateSlotStopDelays(grid, isRespin) {
    if (isRespin) {
        // Někdy krátké dotočení, někdy napínavější delší (max ~1,28 s)
        return Math.random() < 0.5
            ? [randRange(380, 620)]
            : [randRange(880, 1280)];
    }

    const d0 = randRange(300, 480);
    const teaserSym = hasPairOnFirstTwoReels(grid);
    const roll = Math.random();

    let d1;
    let d2;
    if (teaserSym) {
        // Dvojice na prvních 2 válcích — napínavější delší dotočení 3. válce, ale ne zdlouhavé
        d1 = d0 + randRange(220, 360);
        d2 = d1 + randRange(580, 920);
    } else if (roll < 0.6) {
        // Krátké svižné otočení
        d1 = d0 + randRange(180, 290);
        d2 = d1 + randRange(200, 330);
    } else {
        // Delší otočení (rozumné maximum ~1,73 s)
        d1 = d0 + randRange(280, 430);
        d2 = d1 + randRange(520, 820);
    }

    return [d0, d1, d2];
}

function clearSlotWinCardRevealTimer() {
    if (slotWinCardFlipBackTimer) {
        clearTimeout(slotWinCardFlipBackTimer);
        slotWinCardFlipBackTimer = null;
    }
    slotWinCardRevealUntil = 0;
    slotWinCardRevealSeq = null;
}

function clearSlotLostCardTimer() {
    if (state.slotLostCardTimer) {
        clearTimeout(state.slotLostCardTimer);
        state.slotLostCardTimer = null;
    }
    state.slotLostCardUntil = 0;
}

export function clearSlotAnimTimers() {
    (state.slotAnimTimers || []).forEach(t => clearTimeout(t));
    state.slotAnimTimers = [];
    clearSlotLostCardTimer();
    clearSlotWinCardRevealTimer();
}

function renderSlotSymbolMarkup(symbolId, sizeClass = 'text-4xl sm:text-5xl') {
    const sym = SLOT_SYMBOL_MAP[symbolId] || SLOT_SYMBOLS[0];
    if (sym.icon === 'PLUM_SVG') {
        const gradId = `plumGrad-${++plumGradCounter}`;
        const svgSize = sizeClass.includes('text-xl') ? 'w-6 h-6' : 'w-11 h-11 sm:w-14 sm:h-14';
        return `
            <svg viewBox="0 0 64 64" class="${svgSize} inline-block drop-shadow-md" aria-label="Švestka">
                <defs>
                    <radialGradient id="${gradId}" cx="35%" cy="30%" r="70%">
                        <stop offset="0%" stop-color="#c084fc"/>
                        <stop offset="55%" stop-color="#7e22ce"/>
                        <stop offset="100%" stop-color="#3b0764"/>
                    </radialGradient>
                </defs>
                <path d="M32 14 C32 8, 36 5, 40 4" stroke="#92400e" stroke-width="3.5" fill="none" stroke-linecap="round"/>
                <path d="M34 11 C42 6, 51 9, 52 17 C44 19, 37 16, 34 11 Z" fill="#22c55e" stroke="#15803d" stroke-width="1.5"/>
                <ellipse cx="32" cy="38" rx="19" ry="21" fill="url(#${gradId})" stroke="#581c87" stroke-width="2"/>
                <path d="M32 18 C27 28, 27 48, 32 58" stroke="#4c1d95" stroke-width="2" fill="none" opacity="0.65"/>
                <ellipse cx="23" cy="29" rx="4" ry="7" fill="#e9d5ff" opacity="0.4" transform="rotate(-18 23 29)"/>
            </svg>
        `;
    }
    return `<span class="${sizeClass} leading-none select-none drop-shadow-md">${escapeHtml(sym.icon)}</span>`;
}

function playSlotTone(freq, duration = 0.08, type = 'triangle', volume = 0.06, delay = 0) {
    if (!state.slotSoundEnabled) return;
    try {
        if (!state.slotAudioCtx) {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return;
            state.slotAudioCtx = new AudioCtx();
        }
        if (state.slotAudioCtx.state === 'suspended') {
            state.slotAudioCtx.resume().catch(() => {});
        }
        const osc = state.slotAudioCtx.createOscillator();
        const gain = state.slotAudioCtx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, state.slotAudioCtx.currentTime + delay);
        gain.gain.setValueAtTime(volume, state.slotAudioCtx.currentTime + delay);
        gain.gain.exponentialRampToValueAtTime(0.0001, state.slotAudioCtx.currentTime + delay + duration);
        osc.connect(gain);
        gain.connect(state.slotAudioCtx.destination);
        osc.start(state.slotAudioCtx.currentTime + delay);
        osc.stop(state.slotAudioCtx.currentTime + delay + duration + 0.01);
    } catch (_) {}
}

function playSlotWinFanfare(big = false) {
    const notes = big ? [523, 659, 784, 1046, 1318] : [523, 659, 784];
    notes.forEach((f, idx) => playSlotTone(f, 0.16, 'triangle', 0.08, idx * 0.085));
}

export function toggleSlotSound() {
    state.slotSoundEnabled = !state.slotSoundEnabled;
    const btn = document.getElementById('slot-sound-btn');
    if (btn) btn.textContent = state.slotSoundEnabled ? '🔊 Zvuk' : '🔇 Ztlumeno';
}
window.toggleSlotSound = toggleSlotSound;

// Vyhodnocení všech 5 linií (3 stejné symboly v řadě rovně i šikmo)
function evaluateSlotGridWins(grid, bet) {
    const safeBet = normalizeSlotBet(bet);
    const wins = [];
    for (const line of SLOT_PAYLINES) {
        const s0 = grid[line.cells[0][0]]?.[line.cells[0][1]];
        const s1 = grid[line.cells[1][0]]?.[line.cells[1][1]];
        const s2 = grid[line.cells[2][0]]?.[line.cells[2][1]];
        if (s0 && s0 === s1 && s1 === s2) {
            wins.push({
                lineIndex: line.index,
                symbolId: s0,
                payout: getSlotSymbolPayout(s0, safeBet)
            });
        }
    }
    return wins;
}

// Hledání nejlepší dvojice (prioritu má vždy symbol s vyšší výhrou)
function findBestTwoSymbolLock(grid) {
    let best = null;
    for (const line of SLOT_PAYLINES) {
        const [c0, c1, c2] = line.cells;
        const s0 = grid[c0[0]]?.[c0[1]];
        const s1 = grid[c1[0]]?.[c1[1]];
        const s2 = grid[c2[0]]?.[c2[1]];

        const pairs = [
            { match: Boolean(s0 && s0 === s1 && s0 !== s2), symId: s0, lockedReels: [c0[0], c1[0]], freeReel: c2[0], targetRow: c2[1] },
            { match: Boolean(s0 && s0 === s2 && s0 !== s1), symId: s0, lockedReels: [c0[0], c2[0]], freeReel: c1[0], targetRow: c1[1] },
            { match: Boolean(s1 && s1 === s2 && s1 !== s0), symId: s1, lockedReels: [c1[0], c2[0]], freeReel: c0[0], targetRow: c0[1] }
        ];

        for (const cand of pairs) {
            if (!cand.match) continue;
            const sym = SLOT_SYMBOL_MAP[cand.symId];
            if (!sym) continue;
            if (!best || sym.baseWin > best.baseWin) {
                best = {
                    lockedReels: cand.lockedReels.sort((a, b) => a - b),
                    freeReel: cand.freeReel,
                    targetRow: cand.targetRow,
                    lineIndex: line.index,
                    symbolId: cand.symId,
                    baseWin: sym.baseWin
                };
            }
        }
    }
    return best;
}

function pickWeightedFillerSymbol(excludeSet = new Set()) {
    const candidates = SLOT_SYMBOLS.filter(s => !excludeSet.has(s.id));
    const pool = candidates.length > 0 ? candidates : SLOT_SYMBOLS;
    const total = pool.reduce((acc, s) => acc + s.fillerWeight, 0);
    let r = Math.random() * total;
    for (const s of pool) {
        r -= s.fillerWeight;
        if (r <= 0) return s.id;
    }
    return pool[0].id;
}

function getSymbolPartnerWeight(sym, bet) {
    const mult = getSlotSymbolPayout(sym.id, bet) / bet;
    return sym.rtpShare / mult;
}

function pickWeightedPartnerSymbol(bet, excludeIds = new Set()) {
    const safeBet = normalizeSlotBet(bet);
    const pool = SLOT_SYMBOLS.filter(s => !excludeIds.has(s.id));
    const candidates = pool.length > 0 ? pool : SLOT_SYMBOLS;
    const total = candidates.reduce((acc, s) => acc + getSymbolPartnerWeight(s, safeBet), 0);
    let r = Math.random() * total;
    for (const s of candidates) {
        r -= getSymbolPartnerWeight(s, safeBet);
        if (r <= 0) return s.id;
    }
    return candidates[0].id;
}

function getExpectedPartnerMult(bet, excludeId = null) {
    const safeBet = normalizeSlotBet(bet);
    const pool = excludeId ? SLOT_SYMBOLS.filter(s => s.id !== excludeId) : SLOT_SYMBOLS;
    let wSum = 0;
    let wmSum = 0;
    for (const s of pool) {
        const w = getSymbolPartnerWeight(s, safeBet);
        const m = getSlotSymbolPayout(s.id, safeBet) / safeBet;
        wSum += w;
        wmSum += w * m;
    }
    return wSum > 0 ? wmSum / wSum : 5;
}

function buildNonWinningGrid() {
    for (let attempt = 0; attempt < 60; attempt++) {
        const grid = [[], [], []];
        for (let col = 0; col < 3; col++) {
            const usedInCol = new Set();
            for (let row = 0; row < 3; row++) {
                const symId = pickWeightedFillerSymbol(usedInCol);
                usedInCol.add(symId);
                grid[col].push(symId);
            }
        }
        if (evaluateSlotGridWins(grid, 2).length === 0) return grid;
    }
    return [
        ['cherry', 'lemon', 'orange'],
        ['plum', 'bell', 'grape'],
        ['seven', 'melon', 'star']
    ];
}

// Sestavení mřížky pro 1, 2 nebo 3 výherní linie stejného symbolu
function buildWinGrid(targetSymbolId, lineIndices) {
    const winCells = new Set();
    for (const idx of lineIndices) {
        const line = SLOT_PAYLINES[idx];
        if (!line) continue;
        for (const [c, r] of line.cells) {
            winCells.add(`${c},${r}`);
        }
    }

    const targetSorted = [...lineIndices].sort((a, b) => a - b);

    for (let attempt = 0; attempt < 100; attempt++) {
        const grid = [[null, null, null], [null, null, null], [null, null, null]];
        for (const key of winCells) {
            const [c, r] = key.split(',').map(Number);
            grid[c][r] = targetSymbolId;
        }

        for (let col = 0; col < 3; col++) {
            const usedInCol = new Set([targetSymbolId, ...grid[col].filter(Boolean)]);
            for (let row = 0; row < 3; row++) {
                if (grid[col][row] !== null) continue;
                const symId = pickWeightedFillerSymbol(usedInCol);
                usedInCol.add(symId);
                grid[col][row] = symId;
            }
        }

        const wins = evaluateSlotGridWins(grid, 2);
        if (
            wins.length === targetSorted.length &&
            wins.every(w => w.symbolId === targetSymbolId && targetSorted.includes(w.lineIndex))
        ) {
            return grid;
        }
    }

    const fillers = SLOT_SYMBOLS.map(s => s.id).filter(id => id !== targetSymbolId);
    const fallback = [[null, null, null], [null, null, null], [null, null, null]];
    let fIdx = 0;
    for (let col = 0; col < 3; col++) {
        for (let row = 0; row < 3; row++) {
            if (winCells.has(`${col},${row}`)) {
                fallback[col][row] = targetSymbolId;
            } else {
                fallback[col][row] = fillers[fIdx % fillers.length];
                fIdx++;
            }
        }
    }
    return fallback;
}

// Sestavení mřížky pro 2 nebo 3 vodorovné výherní řádky s různými symboly
function buildMixedWinGrid(lineAssignments) {
    const grid = [[null, null, null], [null, null, null], [null, null, null]];
    const usedRowSyms = new Set();

    for (const { lineIndex, symbolId } of lineAssignments) {
        const line = SLOT_PAYLINES[lineIndex];
        if (!line) continue;
        usedRowSyms.add(symbolId);
        for (const [c, r] of line.cells) {
            grid[c][r] = symbolId;
        }
    }

    const targetSorted = lineAssignments
        .map(a => `${a.lineIndex}:${a.symbolId}`)
        .sort();

    for (let attempt = 0; attempt < 100; attempt++) {
        const testGrid = grid.map(col => [...col]);
        for (let col = 0; col < 3; col++) {
            const usedInCol = new Set(testGrid[col].filter(Boolean));
            for (let row = 0; row < 3; row++) {
                if (testGrid[col][row] !== null) continue;
                const symId = pickWeightedFillerSymbol(usedInCol);
                usedInCol.add(symId);
                testGrid[col][row] = symId;
            }
        }

        const wins = evaluateSlotGridWins(testGrid, 2);
        const actualSorted = wins
            .map(w => `${w.lineIndex}:${w.symbolId}`)
            .sort();

        if (
            actualSorted.length === targetSorted.length &&
            actualSorted.every((val, idx) => val === targetSorted[idx])
        ) {
            return testGrid;
        }
    }

    const fillers = SLOT_SYMBOLS.map(s => s.id).filter(id => !usedRowSyms.has(id));
    const fallback = grid.map(col => [...col]);
    let fIdx = 0;
    for (let col = 0; col < 3; col++) {
        for (let row = 0; row < 3; row++) {
            if (fallback[col][row] === null) {
                fallback[col][row] = fillers[fIdx % fillers.length];
                fIdx++;
            }
        }
    }
    return fallback;
}

function generateStatelessNormalSpin(rtpPercent, bet) {
    const safeBet = normalizeSlotBet(bet);
    const R = Math.max(10, Math.min(200, Number(rtpPercent) || 80)) / 100;
    const d = SLOT_WIN_LINE_DISTRIBUTION;
    const eAll = getExpectedPartnerMult(safeBet, null);

    const roll = Math.random();
    let cumulative = 0;
    let chosenWinSymbol = null;

    for (const sym of SLOT_SYMBOLS) {
        const mult = getSlotSymbolPayout(sym.id, safeBet) / safeBet;
        const eExcl = getExpectedPartnerMult(safeBet, sym.id);
        const expectedSymMult =
            (d.single + 2 * d.doubleSame + d.doubleMixed + 3 * d.tripleSame + d.tripleMixed) * mult +
            d.doubleMixed * eExcl +
            d.tripleMixed * (eExcl + eAll);

        if (!Number.isFinite(expectedSymMult) || expectedSymMult <= 0) continue;
        const prob = (R * sym.rtpShare) / expectedSymMult;
        cumulative += prob;
        if (roll < cumulative) {
            chosenWinSymbol = sym.id;
            break;
        }
    }

    let grid;
    if (chosenWinSymbol) {
        const lineRoll = Math.random();
        const t1 = d.tripleSame;
        const t2 = t1 + d.tripleMixed;
        const t3 = t2 + d.doubleSame;
        const t4 = t3 + d.doubleMixed;

        if (lineRoll < t1) {
            const lineIndices = SLOT_THREE_LINE_COMBOS[Math.floor(Math.random() * SLOT_THREE_LINE_COMBOS.length)];
            grid = buildWinGrid(chosenWinSymbol, lineIndices);
        } else if (lineRoll < t2) {
            const sym2 = pickWeightedPartnerSymbol(safeBet, new Set([chosenWinSymbol]));
            const sym3 = pickWeightedPartnerSymbol(safeBet);
            const syms = shuffleArray([chosenWinSymbol, sym2, sym3]);
            grid = buildMixedWinGrid([
                { lineIndex: 0, symbolId: syms[0] },
                { lineIndex: 1, symbolId: syms[1] },
                { lineIndex: 2, symbolId: syms[2] }
            ]);
        } else if (lineRoll < t3) {
            const lineIndices = SLOT_TWO_LINE_COMBOS[Math.floor(Math.random() * SLOT_TWO_LINE_COMBOS.length)];
            grid = buildWinGrid(chosenWinSymbol, lineIndices);
        } else if (lineRoll < t4) {
            const rowPair = SLOT_TWO_ROW_MIXED_COMBOS[Math.floor(Math.random() * SLOT_TWO_ROW_MIXED_COMBOS.length)];
            const sym2 = pickWeightedPartnerSymbol(safeBet, new Set([chosenWinSymbol]));
            const swap = Math.random() < 0.5;
            grid = buildMixedWinGrid([
                { lineIndex: rowPair[0], symbolId: swap ? sym2 : chosenWinSymbol },
                { lineIndex: rowPair[1], symbolId: swap ? chosenWinSymbol : sym2 }
            ]);
        } else {
            const singleLine = SLOT_PAYLINES[Math.floor(Math.random() * SLOT_PAYLINES.length)];
            grid = buildWinGrid(chosenWinSymbol, [singleLine.index]);
        }
    } else {
        grid = buildNonWinningGrid();
    }

    const winLines = evaluateSlotGridWins(grid, safeBet);
    const totalWin = winLines.reduce((acc, w) => acc + w.payout, 0);
    // Při jakékoli výhře (1, 2 i 3 řady, stejné i různé symboly) se válce už nezamykají
    const lockInfo = winLines.length === 0 ? findBestTwoSymbolLock(grid) : null;

    return { grid, winLines, totalWin, lockInfo };
}

function generateStatelessRespin(currentGrid, lockedReels, lockLineIndex, lockSymbolId, rtpPercent, bet) {
    const safeLocked = sanitizeLockedReels(lockedReels);
    const freeReel = [0, 1, 2].find(r => !safeLocked.includes(r));
    if (safeLocked.length !== 2 || freeReel === undefined || !SLOT_SYMBOL_MAP[lockSymbolId]) {
        return generateStatelessNormalSpin(rtpPercent, bet);
    }

    const safeBet = normalizeSlotBet(bet);
    const R = Math.max(10, Math.min(200, Number(rtpPercent) || 80)) / 100;
    const line = SLOT_PAYLINES[lockLineIndex] || SLOT_PAYLINES[1];
    const targetCell = line.cells.find(([c]) => c === freeReel) || [freeReel, 1];
    const targetRow = targetCell[1];

    const payoutMult = getSlotSymbolPayout(lockSymbolId, safeBet) / safeBet;
    const pHit = Math.min(0.92, R / payoutMult);
    const didHit = Math.random() < pHit;

    // Zjistíme případné další dvojice na zamčených válcích (umožní i smíšenou výhru při respinu)
    const extraPairsByRow = [[], [], []];
    for (const l of SLOT_PAYLINES) {
        if (l.index === line.index) continue;
        const cellFree = l.cells.find(([c]) => c === freeReel);
        const others = l.cells.filter(([c]) => c !== freeReel);
        if (!cellFree || others.length !== 2) continue;
        const a = currentGrid[others[0][0]]?.[others[0][1]];
        const b = currentGrid[others[1][0]]?.[others[1][1]];
        if (a && a === b) {
            extraPairsByRow[cellFree[1]].push(a);
        }
    }

    let nextGrid = currentGrid.map(col => [...col]);

    if (didHit) {
        let built = false;
        for (let attempt = 0; attempt < 80; attempt++) {
            const testGrid = currentGrid.map(col => [...col]);
            const usedInCol = new Set([lockSymbolId]);
            testGrid[freeReel][targetRow] = lockSymbolId;
            for (let row = 0; row < 3; row++) {
                if (row === targetRow) continue;
                const extraMatches = extraPairsByRow[row];
                let s;
                if (extraMatches.length > 0 && Math.random() < 0.25) {
                    s = extraMatches[Math.floor(Math.random() * extraMatches.length)];
                } else {
                    s = pickWeightedFillerSymbol(usedInCol);
                }
                usedInCol.add(s);
                testGrid[freeReel][row] = s;
            }
            const wins = evaluateSlotGridWins(testGrid, safeBet);
            if (
                wins.length >= 1 &&
                wins.some(w => w.lineIndex === line.index && w.symbolId === lockSymbolId)
            ) {
                nextGrid = testGrid;
                built = true;
                break;
            }
        }
        if (!built) {
            nextGrid[freeReel][targetRow] = lockSymbolId;
            const fillers = SLOT_SYMBOLS.map(s => s.id).filter(id => id !== lockSymbolId);
            let fIdx = 0;
            for (let row = 0; row < 3; row++) {
                if (row === targetRow) continue;
                nextGrid[freeReel][row] = fillers[fIdx++];
            }
        }
    } else {
        let built = false;
        for (let attempt = 0; attempt < 80; attempt++) {
            const testGrid = currentGrid.map(col => [...col]);
            const usedInCol = new Set();
            for (let row = 0; row < 3; row++) {
                const s = pickWeightedFillerSymbol(usedInCol);
                usedInCol.add(s);
                testGrid[freeReel][row] = s;
            }
            if (evaluateSlotGridWins(testGrid, safeBet).length === 0) {
                nextGrid = testGrid;
                built = true;
                break;
            }
        }
        if (!built) {
            const blockedAtRow = [[], [], []];
            for (const l of SLOT_PAYLINES) {
                const cellFree = l.cells.find(([c]) => c === freeReel);
                const others = l.cells.filter(([c]) => c !== freeReel);
                if (!cellFree || others.length !== 2) continue;
                const a = currentGrid[others[0][0]]?.[others[0][1]];
                const b = currentGrid[others[1][0]]?.[others[1][1]];
                if (a && a === b) blockedAtRow[cellFree[1]].push(a);
            }
            const usedInCol = new Set();
            for (let row = 0; row < 3; row++) {
                const safe = SLOT_SYMBOLS.find(s => !blockedAtRow[row].includes(s.id) && !usedInCol.has(s.id))
                    || SLOT_SYMBOLS.find(s => !blockedAtRow[row].includes(s.id));
                const chosen = safe ? safe.id : 'cherry';
                usedInCol.add(chosen);
                nextGrid[freeReel][row] = chosen;
            }
        }
    }

    const winLines = evaluateSlotGridWins(nextGrid, safeBet);
    const totalWin = winLines.reduce((acc, w) => acc + w.payout, 0);
    return { grid: nextGrid, winLines, totalWin, lockInfo: null };
}

function bindSlotRoomEvents() {
    const roleArea = document.getElementById('slot-role-action-area');
    if (roleArea && roleArea.dataset.slotBound !== '1') {
        roleArea.dataset.slotBound = '1';
        roleArea.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-slot-action="step-down"]');
            if (!btn || btn.disabled || !roleArea.contains(btn)) return;
            stepDownFromSlot();
        });
    }

    const activeBox = document.getElementById('slot-active-player-box');
    if (activeBox && activeBox.dataset.slotBound !== '1') {
        activeBox.dataset.slotBound = '1';
        activeBox.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-slot-action="kick"]');
            if (!btn || btn.disabled || !activeBox.contains(btn)) return;
            const uid = btn.dataset.uid;
            if (uid) window.adminKickFromTable?.('table_automat', uid);
        });
    }

    const specList = document.getElementById('slot-spectators-list');
    if (specList && specList.dataset.slotBound !== '1') {
        specList.dataset.slotBound = '1';
        specList.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-slot-action="kick"]');
            if (!btn || btn.disabled || !specList.contains(btn)) return;
            const uid = btn.dataset.uid;
            if (uid) window.adminKickFromTable?.('table_automat', uid);
        });
    }

    const chatBox = document.getElementById('slot-chat-messages');
    if (chatBox && chatBox.dataset.slotBound !== '1') {
        chatBox.dataset.slotBound = '1';
        chatBox.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-slot-action="delete-chat"]');
            if (!btn || btn.disabled || !chatBox.contains(btn)) return;
            const target = slotChatDeleteTargets.get(btn.dataset.delKey);
            if (target) {
                window.adminDeleteChatMessage?.('table_automat', target.index, {
                    time: target.time,
                    sender: target.sender,
                    text: target.text
                });
            }
        });
    }

    const betBtnsBox = document.getElementById('slot-bet-buttons');
    if (betBtnsBox && betBtnsBox.dataset.slotBound !== '1') {
        betBtnsBox.dataset.slotBound = '1';
        betBtnsBox.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-slot-action]');
            if (!btn || btn.disabled || !betBtnsBox.contains(btn)) return;
            const action = btn.dataset.slotAction;
            if (action === 'change-bet') {
                changeSlotBet(Number(btn.dataset.bet));
            } else if (action === 'gamble') {
                guessSlotGamble(btn.dataset.choice);
            }
        });
    }

    const actionPanel = document.getElementById('slot-action-panel');
    if (actionPanel && actionPanel.dataset.slotBound !== '1') {
        actionPanel.dataset.slotBound = '1';
        actionPanel.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-slot-action]');
            if (!btn || btn.disabled || !actionPanel.contains(btn)) return;
            const action = btn.dataset.slotAction;
            if (action === 'collect') collectSlotWin();
            else if (action === 'take-seat') takeSlotSeat();
            else if (action === 'spin') spinSlot();
        });
    }
}

export function openSlotView() {
    state.currentRoomId = 'table_automat';
    state.lastRenderedSlotSpinId = null;
    state.lastRenderedGambleSeq = null;
    state.isSlotAnimating = false;
    slotChatDeleteTargets.clear();
    clearSlotAnimTimers();
    bindSlotRoomEvents();

    document.getElementById('lobby-view')?.classList.add('hidden');
    document.getElementById('room-view')?.classList.add('hidden');
    document.getElementById('slot-view')?.classList.remove('hidden');

    if (state.unsubscribeRoom) {
        state.unsubscribeRoom();
        state.unsubscribeRoom = null;
    }
    let hasSeenSelfInRoom = false;

    state.unsubscribeRoom = onSnapshot(roomDoc('table_automat'), (snap) => {
        if (!state.currentUser) {
            leaveRoomLocal();
            return;
        }
        if (!snap.exists()) {
            leaveRoomLocal();
            return;
        }

        const data = { ...snap.data(), id: snap.id };
        const players = Array.isArray(data.players) ? data.players : [];
        const spectators = Array.isArray(data.spectators) ? data.spectators : [];
        const inRoom = players.some(p => p?.uid === state.currentUser?.uid)
            || spectators.some(s => s?.uid === state.currentUser?.uid);

        if (inRoom) {
            hasSeenSelfInRoom = true;
        } else {
            // Ochrana proti zastaralému lokálnímu cache snapshotu těsně po vstupu
            if (!hasSeenSelfInRoom && snap.metadata?.fromCache) {
                return;
            }
            leaveRoomLocal();
            showToast('Byl jsi odebrán od automatu (vyhození nebo reset správcem).', 'info');
            return;
        }

        state.currentRoomData = data;
        const amSeated = (data.players || []).some(p => p?.uid === state.currentUser?.uid);
        if (amSeated) startPresenceHeartbeat('table_automat');
        else stopPresenceHeartbeat();
        const slot = data.slotState || createDefaultSlotState(normalizeSlotBet(data.bet));

        // Animace otočení karty v Riziku: po výhře ji chvíli ukážeme a pak otočíme zpět
        const nextGambleSeq = Number(slot.gambleSeq) || 0;
        let cardFlipMode = 'none';
        if (state.lastRenderedGambleSeq === null) {
            state.lastRenderedGambleSeq = nextGambleSeq;
        } else if (nextGambleSeq < state.lastRenderedGambleSeq) {
            state.lastRenderedGambleSeq = nextGambleSeq;
            clearSlotWinCardRevealTimer();
            clearSlotLostCardTimer();
        } else if (nextGambleSeq > state.lastRenderedGambleSeq) {
            state.lastRenderedGambleSeq = nextGambleSeq;
            cardFlipMode = 'reveal';

            if ((Number(slot.pendingWin) || 0) > 0 && slot.lastGambleCard && slot.lastGambleCard.won === true) {
                clearSlotWinCardRevealTimer();
                slotWinCardRevealSeq = nextGambleSeq;
                slotWinCardRevealUntil = Date.now() + SLOT_WIN_CARD_REVEAL_MS;
                slotWinCardFlipBackTimer = setTimeout(() => {
                    slotWinCardFlipBackTimer = null;
                    slotWinCardRevealUntil = 0;
                    if (state.currentRoomId !== 'table_automat') return;
                    renderSlotControls('hide');
                }, SLOT_WIN_CARD_REVEAL_MS);
            } else if ((Number(slot.pendingWin) || 0) <= 0 && slot.lastGambleCard && slot.lastGambleCard.won === false) {
                clearSlotWinCardRevealTimer();
                if (state.slotLostCardTimer) clearTimeout(state.slotLostCardTimer);
                state.slotLostCardUntil = Date.now() + 2600;
                state.slotLostCardTimer = setTimeout(() => {
                    state.slotLostCardUntil = 0;
                    state.slotLostCardTimer = null;
                    if (state.currentRoomId !== 'table_automat') return;
                    renderSlotControls('none');
                }, 2650);
            }
        }

        const nextSpinId = Number(slot.spinId) || 0;
        if (state.lastRenderedSlotSpinId === null) {
            state.lastRenderedSlotSpinId = nextSpinId;
            renderSlotRoomUI('none');
        } else if (nextSpinId < state.lastRenderedSlotSpinId) {
            clearSlotAnimTimers();
            state.isSlotAnimating = false;
            state.lastRenderedSlotSpinId = nextSpinId;
            renderSlotRoomUI('none');
        } else if (nextSpinId > state.lastRenderedSlotSpinId) {
            state.lastRenderedSlotSpinId = nextSpinId;
            animateSlotSpinSync(data);
        } else {
            renderSlotRoomUI(cardFlipMode);
        }
    }, (err) => {
        console.error('Chyba sledování automatu:', err);
    });
}

function scheduleSuspenseTicks(startDelayMs, totalDurationMs, baseFreq = 300) {
    for (let offset = 200; offset < totalDurationMs - 120; offset += 240) {
        const tickTimer = setTimeout(() => {
            if (!state.isSlotAnimating || state.currentRoomId !== 'table_automat') return;
            playSlotTone(baseFreq + Math.min(200, Math.floor(offset / 5)), 0.05, 'sine', 0.035);
        }, startDelayMs + offset);
        state.slotAnimTimers.push(tickTimer);
    }
}

function animateSlotSpinSync(room) {
    clearSlotAnimTimers();
    const slot = room.slotState || createDefaultSlotState(normalizeSlotBet(room.bet));
    const targetSpinId = Number(slot.spinId) || 0;
    const lockedDuringSpin = sanitizeLockedReels(slot.lastSpinLockedReels);
    const isRespin = lockedDuringSpin.length === 2;
    const spinBet = normalizeSlotBet(slot.bet ?? room.bet);
    const spinningCols = [0, 1, 2].filter(c => !lockedDuringSpin.includes(c));

    if (spinningCols.length === 0) {
        state.isSlotAnimating = false;
        renderSlotRoomUI('none');
        return;
    }

    state.isSlotAnimating = true;
    const paylinesSvg = document.getElementById('slot-paylines-svg');
    if (paylinesSvg) paylinesSvg.innerHTML = '';
    const pendingHeaderEl = document.getElementById('slot-pending-display');
    if (pendingHeaderEl) pendingHeaderEl.textContent = '0';
    renderSlotPaytable(spinBet, [], null);
    renderSlotControls('none');

    for (let col = 0; col < 3; col++) {
        const reelEl = document.getElementById(`slot-reel-${col}`);
        if (!reelEl) continue;
        if (lockedDuringSpin.includes(col)) continue;

        const stripSymbols = [];
        for (let i = 0; i < 12; i++) {
            const randSym = SLOT_SYMBOLS[Math.floor(Math.random() * SLOT_SYMBOLS.length)].id;
            stripSymbols.push(`
                <div class="h-[84px] sm:h-[100px] shrink-0 flex items-center justify-center">
                    ${renderSlotSymbolMarkup(randSym)}
                </div>
            `);
        }
        reelEl.innerHTML = `<div class="flex flex-col reel-strip-spinning">${stripSymbols.join('')}${stripSymbols.join('')}</div>`;
    }

    playSlotTone(260, 0.08, 'sine', 0.05, 0);
    playSlotTone(320, 0.08, 'sine', 0.05, 0.12);

    const rawDelays = slot.stopDelays;
    const stopDelays = (
        Array.isArray(rawDelays) &&
        rawDelays.length === spinningCols.length &&
        rawDelays.every(n => Number.isFinite(Number(n)) && Number(n) > 0)
    )
        ? rawDelays.map(Number)
        : generateSlotStopDelays(deserializeSlotGrid(slot.grid), isRespin);

    // Jemné tikání při delším respinu
    if (isRespin && stopDelays[0] >= 850) {
        scheduleSuspenseTicks(160, stopDelays[0] - 160, 320);
    }

    spinningCols.forEach((col, idx) => {
        const delay = stopDelays[idx] ?? 750;
        const t = setTimeout(() => {
            if (state.currentRoomId !== 'table_automat' || !state.currentRoomData) return;
            if (state.lastRenderedSlotSpinId !== targetSpinId) return;

            const latestSlot = state.currentRoomData.slotState || slot;
            const latestGrid = deserializeSlotGrid(latestSlot.grid);
            renderSingleSlotReel(col, latestGrid[col], new Set(), true);
            playSlotTone(180 + col * 60, 0.07, 'triangle', 0.07);

            // Reset dočasného zvýraznění po zastavení posledního válce
            if (idx === spinningCols.length - 1) {
                const lastWrap = document.getElementById(`slot-reel-wrap-${col}`);
                if (lastWrap) {
                    lastWrap.className = 'reel-window reel-window-inner rounded-xl border-2 border-slate-700 h-[252px] sm:h-[300px] transition';
                }
            }

            // Zvýraznění posledního válce při delším dotočení pro napětí
            if (!isRespin && idx === spinningCols.length - 2) {
                const lastCol = spinningCols[spinningCols.length - 1];
                const lastGap = (stopDelays[idx + 1] ?? delay) - delay;
                if (lastGap >= 500) {
                    const lastWrap = document.getElementById(`slot-reel-wrap-${lastCol}`);
                    if (lastWrap) {
                        lastWrap.className = 'reel-window reel-window-inner rounded-xl border-2 border-amber-400 h-[252px] sm:h-[300px] transition shadow-lg shadow-amber-900/50';
                    }
                    scheduleSuspenseTicks(delay, lastGap, 310);
                }
            }

            if (idx === spinningCols.length - 1) {
                const finalWinLines = Array.isArray(latestSlot.winLines) ? latestSlot.winLines : [];

                if (finalWinLines.length >= 2) {
                    // Postupné rozsvěcení jednotlivých výherních řad
                    const startDelayMs = 280;
                    const revealStepMs = 700;

                    finalWinLines.forEach((_, winIdx) => {
                        const revealTimer = setTimeout(() => {
                            if (state.currentRoomId !== 'table_automat' || !state.currentRoomData) return;
                            if (state.lastRenderedSlotSpinId !== targetSpinId) return;

                            const activeRoom = state.currentRoomData;
                            const activeSlot = activeRoom.slotState || latestSlot;
                            const activeGrid = deserializeSlotGrid(activeSlot.grid);
                            const activeBet = normalizeSlotBet(activeSlot.bet ?? activeRoom.bet);
                            const revealedLines = finalWinLines.slice(0, winIdx + 1);

                            const partialCells = new Set();
                            let partialSum = 0;
                            revealedLines.forEach(w => {
                                partialSum += Number(w.payout) || 0;
                                const l = SLOT_PAYLINES[w.lineIndex];
                                if (l) l.cells.forEach(([c, r]) => partialCells.add(`${c},${r}`));
                            });

                            for (let c = 0; c < 3; c++) {
                                renderSingleSlotReel(c, activeGrid[c], partialCells, false);
                            }
                            renderSlotPaylinesOverlay(revealedLines, [], null);
                            renderSlotPaytable(activeBet, revealedLines, null);

                            const pendingEl = document.getElementById('slot-pending-display');
                            if (pendingEl) pendingEl.textContent = String(partialSum);

                            const chimeFreqs = [523, 659, 784, 988, 1175];
                            playSlotTone(chimeFreqs[winIdx] || 1046, 0.16, 'triangle', 0.085);
                        }, startDelayMs + winIdx * revealStepMs);
                        state.slotAnimTimers.push(revealTimer);
                    });

                    const finishTimer = setTimeout(() => {
                        if (state.currentRoomId !== 'table_automat' || !state.currentRoomData) return;
                        if (state.lastRenderedSlotSpinId !== targetSpinId) return;

                        state.isSlotAnimating = false;
                        renderSlotRoomUI('none');
                        const completedSlot = state.currentRoomData.slotState || latestSlot;
                        const completedBet = normalizeSlotBet(completedSlot.bet ?? state.currentRoomData.bet ?? room.bet);
                        playSlotWinFanfare((Number(completedSlot.pendingWin) || 0) >= completedBet * 15);
                    }, startDelayMs + (finalWinLines.length - 1) * revealStepMs + 380);
                    state.slotAnimTimers.push(finishTimer);
                } else {
                    const finishTimer = setTimeout(() => {
                        if (state.currentRoomId !== 'table_automat' || !state.currentRoomData) return;
                        if (state.lastRenderedSlotSpinId !== targetSpinId) return;

                        state.isSlotAnimating = false;
                        renderSlotRoomUI('none');
                        const finalSlot = state.currentRoomData.slotState || latestSlot;
                        const finalBet = normalizeSlotBet(finalSlot.bet ?? state.currentRoomData.bet ?? room.bet);
                        const finalPending = Number(finalSlot.pendingWin) || 0;
                        if (finalPending > 0) {
                            playSlotWinFanfare(finalPending >= finalBet * 15);
                        } else if (sanitizeLockedReels(finalSlot.lockedReels).length === 2) {
                            playSlotTone(440, 0.12, 'triangle', 0.06);
                            playSlotTone(554, 0.14, 'triangle', 0.06, 0.09);
                        }
                    }, 160);
                    state.slotAnimTimers.push(finishTimer);
                }
            }
        }, delay);
        state.slotAnimTimers.push(t);
    });
}

function renderSingleSlotReel(col, colSymbols, highlightRows = new Set(), bounce = false) {
    const reelEl = document.getElementById(`slot-reel-${col}`);
    if (!reelEl) return;
    const symbols = Array.isArray(colSymbols) && colSymbols.length === 3
        ? colSymbols
        : ['cherry', 'lemon', 'orange'];
    reelEl.innerHTML = symbols.map((symId, row) => {
        const isWinCell = highlightRows.has(`${col},${row}`);
        return `
            <div class="flex-1 flex items-center justify-center p-1.5 ${bounce ? 'reel-stopped-bounce' : ''}">
                <div class="w-full h-full flex items-center justify-center rounded-xl transition ${isWinCell ? 'slot-win-cell' : ''}">
                    ${renderSlotSymbolMarkup(symId)}
                </div>
            </div>
        `;
    }).join('');
}

function renderSlotPaylinesOverlay(winLines, lockedReels, lockLineIndex) {
    const svg = document.getElementById('slot-paylines-svg');
    if (!svg) return;
    const colX = [50, 150, 250];
    const rowY = [50, 150, 250];

    if (Array.isArray(winLines) && winLines.length > 0) {
        svg.innerHTML = winLines.map(w => {
            const line = SLOT_PAYLINES[w.lineIndex];
            if (!line) return '';
            const pts = line.cells.map(([c, r]) => `${colX[c]},${rowY[r]}`).join(' ');
            return `
                <polyline points="${pts}" fill="none" stroke="${escapeHtml(line.color)}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.92" />
                <polyline points="${pts}" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="0.85" />
            `;
        }).join('');
        return;
    }

    const safeLocked = sanitizeLockedReels(lockedReels);
    if (safeLocked.length === 2 && lockLineIndex !== null && lockLineIndex !== undefined) {
        const line = SLOT_PAYLINES[lockLineIndex];
        if (line) {
            const pts = line.cells.map(([c, r]) => `${colX[c]},${rowY[r]}`).join(' ');
            svg.innerHTML = `
                <polyline points="${pts}" fill="none" stroke="#a78bfa" stroke-width="4" stroke-dasharray="10 8" stroke-linecap="round" opacity="0.85" />
            `;
            return;
        }
    }

    svg.innerHTML = '';
}

function buildCompactCardHtml(card, flipMode = 'none', breatheWhite = false) {
    if (!card) {
        return `
            <div class="w-12 h-16 rounded-xl shrink-0 ${breatheWhite ? 'slot-card-breathe' : ''}">
                <div class="w-full h-full rounded-xl bg-gradient-to-br from-violet-900 to-slate-900 border-2 border-white/80 flex items-center justify-center shadow-lg select-none ${flipMode === 'hide' ? 'animate-card-flip' : ''}">
                    <span class="text-xl leading-none">❓</span>
                </div>
            </div>
        `;
    }
    const isRed = card.color === 'red';
    return `
        <div class="w-12 h-16 rounded-xl bg-slate-50 border-2 ${card.won ? 'border-emerald-400' : 'border-rose-500'} flex flex-col items-center justify-center shadow-lg select-none shrink-0 ${flipMode === 'reveal' ? 'animate-card-flip' : ''}">
            <span class="text-sm font-black leading-none ${isRed ? 'text-rose-600' : 'text-slate-900'}">${escapeHtml(card.rank)}</span>
            <span class="text-xl leading-none mt-0.5 ${isRed ? 'text-rose-600' : 'text-slate-900'}">${escapeHtml(card.suit)}</span>
        </div>
    `;
}

export function renderSlotRoomUI(cardFlipMode = 'none') {
    const room = state.currentRoomData;
    if (!room || room.id !== 'table_automat' || !state.currentUser) return;

    bindSlotRoomEvents();

    const slot = room.slotState || createDefaultSlotState(normalizeSlotBet(room.bet));
    const slotGrid = deserializeSlotGrid(slot.grid);
    const players = Array.isArray(room.players) ? room.players : [];
    const activePlayer = players[0] || null;
    const isActivePlayer = Boolean(activePlayer && activePlayer.uid === state.currentUser.uid);
    const activeName = activePlayer
        ? (state.allUsersMap?.[activePlayer.uid]?.nickname || activePlayer.nickname || 'Hráč')
        : null;
    const currentBet = normalizeSlotBet(slot.bet ?? room.bet);
    const locked = sanitizeLockedReels(slot.lockedReels);

    // Horní lišta
    const badge = document.getElementById('slot-current-player-badge');
    if (badge) {
        if (activePlayer) {
            badge.className = 'px-2.5 py-0.5 text-xs font-bold rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40';
            badge.textContent = `Právě hraje: ${activeName}`;
        } else {
            badge.className = 'px-2.5 py-0.5 text-xs font-bold rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
            badge.textContent = 'Volný automat';
        }
    }

    const myRoleEl = document.getElementById('slot-my-role');
    if (myRoleEl) myRoleEl.textContent = isActivePlayer ? '🎰 Hráč u automatu' : '👀 Divák (Publikum)';

    if (!state.isSlotAnimating) {
        const pendingEl = document.getElementById('slot-pending-display');
        if (pendingEl) pendingEl.textContent = String(Number(slot.pendingWin) || 0);
    }

    const adminResetBtn = document.getElementById('slot-admin-reset-btn');
    const adminClearChatBtn = document.getElementById('slot-admin-clear-chat-btn');
    adminResetBtn?.classList.toggle('hidden', !state.isAdmin);
    adminClearChatBtn?.classList.toggle('hidden', !state.isAdmin);

    // Horní lišta: tlačítko Přesunout se do publika (zelené Hrát je jen dole pod válci)
    const roleArea = document.getElementById('slot-role-action-area');
    const specBanner = document.getElementById('slot-spectator-banner');
    const specBannerText = document.getElementById('slot-spectator-banner-text');

    if (isActivePlayer) {
        if (roleArea) {
            roleArea.innerHTML = `
                <button type="button" data-slot-action="step-down" ${state.isSlotAnimating ? 'disabled' : ''}
                    class="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs sm:text-sm font-bold transition disabled:opacity-40">
                    👀 Přesunout se do publika
                </button>
            `;
        }
        specBanner?.classList.add('hidden');
    } else if (!activePlayer) {
        const canAfford = (Number(state.userProfile?.credits) || 0) >= 2;
        if (roleArea) roleArea.innerHTML = '';
        specBanner?.classList.remove('hidden');
        if (specBannerText) {
            specBannerText.innerHTML = canAfford
                ? '<strong>Automat je volný!</strong> Klikni dole pod válci na zelené tlačítko <strong>Hrát</strong>.'
                : 'Automat je volný, ale potřebuješ alespoň <strong>2 kredity</strong>. Počkej na zítřejší denní odměnu.';
        }
    } else {
        if (roleArea) roleArea.innerHTML = '';
        specBanner?.classList.remove('hidden');
        if (specBannerText) {
            specBannerText.innerHTML = `<strong>Sleduješ hru hráče ${escapeHtml(activeName)}.</strong> Jakmile se uvolní místo, objeví se pod válci zelené tlačítko <strong>Hrát</strong>.`;
        }
    }

    // Válce + zvýraznění výherních čar + výherní tabulka (neodkrývat předčasně během animace)
    const reelsFrame = document.getElementById('slot-reels-grid')?.parentElement;
    const cabinetEl = document.querySelector('#slot-view .slot-cabinet');
    const frameOwner = activePlayer ? (state.allUsersMap?.[activePlayer.uid] || activePlayer) : state.userProfile;
    const frameSkinId = resolveUserCustomization(frameOwner)?.games?.automat?.frameSkin || 'frame_classic';
    const frameItem = SHOP_ITEM_MAP[frameSkinId];
    if (reelsFrame) {
        reelsFrame.style.cssText = (frameSkinId !== 'frame_classic' && frameItem?.frameStyle) ? frameItem.frameStyle : '';
    }
    if (cabinetEl) {
        cabinetEl.style.cssText = (frameSkinId !== 'frame_classic' && frameItem?.cabinetStyle) ? frameItem.cabinetStyle : '';
    }

    if (!state.isSlotAnimating) {
        const highlightCells = new Set();
        if (Array.isArray(slot.winLines) && slot.winLines.length > 0) {
            slot.winLines.forEach(w => {
                const l = SLOT_PAYLINES[w.lineIndex];
                if (l) l.cells.forEach(([c, r]) => highlightCells.add(`${c},${r}`));
            });
        } else if (locked.length === 2 && slot.lockLineIndex !== null && slot.lockLineIndex !== undefined) {
            const l = SLOT_PAYLINES[slot.lockLineIndex];
            if (l) {
                l.cells.forEach(([c, r]) => {
                    if (locked.includes(c)) highlightCells.add(`${c},${r}`);
                });
            }
        }

        for (let col = 0; col < 3; col++) {
            renderSingleSlotReel(col, slotGrid[col], highlightCells, false);
        }
        renderSlotPaylinesOverlay(slot.winLines, locked, slot.lockLineIndex);

        // Barevné zvýraznění orámování zamčených válců
        const hasLock = locked.length === 2;
        for (let col = 0; col < 3; col++) {
            const wrap = document.getElementById(`slot-reel-wrap-${col}`);
            if (!wrap) continue;
            if (hasLock && locked.includes(col)) {
                wrap.className = 'reel-window reel-window-inner rounded-xl border-2 border-violet-400 h-[252px] sm:h-[300px] transition shadow-lg shadow-violet-950/60';
            } else if (hasLock) {
                wrap.className = 'reel-window reel-window-inner rounded-xl border-2 border-amber-400 h-[252px] sm:h-[300px] transition';
            } else {
                wrap.className = 'reel-window reel-window-inner rounded-xl border-2 border-slate-700 h-[252px] sm:h-[300px] transition';
            }
        }

        renderSlotPaytable(currentBet, Array.isArray(slot.winLines) ? slot.winLines : [], slot.lockSymbolId);
    }

    renderSlotControls(cardFlipMode);

    // Pravý panel: Hráč u automatu + Publikum
    const activeBox = document.getElementById('slot-active-player-box');
    if (activeBox) {
        if (activePlayer) {
            const liveUser = state.allUsersMap?.[activePlayer.uid];
            const pCredits = liveUser ? (Number(liveUser.credits) || 0) : '—';
            const np = getNameplateStyles(resolveUserCustomization(liveUser || activePlayer));
            const pAvatar = getEquippedAvatarEmoji(liveUser || activePlayer);
            const kickBtn = state.isAdmin && activePlayer.uid !== state.currentUser.uid
                ? `<button type="button" data-slot-action="kick" data-uid="${escapeHtml(activePlayer.uid)}" title="Vyhodit od automatu" class="px-1.5 py-0.5 rounded bg-rose-950 hover:bg-rose-800 text-rose-300 text-[11px] font-bold transition">👢</button>`
                : '';
            activeBox.innerHTML = `
                <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border ring-1 ring-amber-400/50" style="${np.bgStyle}">
                    <div class="flex items-center gap-2 min-w-0">
                        <span class="text-xl">${escapeHtml(pAvatar)}</span>
                        <div class="min-w-0">
                            <p class="text-sm font-bold truncate" style="${np.textStyle}">${escapeHtml(activeName)}</p>
                            <p class="text-[10px] text-amber-300 font-semibold">Právě točí válce</p>
                        </div>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                        <span class="text-xs font-bold text-amber-300">🪙 ${pCredits}</span>
                        ${kickBtn}
                    </div>
                </div>
            `;
        } else {
            activeBox.innerHTML = '<p class="text-xs text-emerald-300/90 bg-emerald-950/30 border border-emerald-700/30 rounded-xl px-3 py-2.5 text-center font-semibold">Automat je volný — nikdo nehraje.</p>';
        }
    }

    const spectators = Array.isArray(room.spectators) ? room.spectators : [];
    const specSec = document.getElementById('slot-spectators-section');
    const specList = document.getElementById('slot-spectators-list');
    const specCount = document.getElementById('slot-spectators-count');
    if (specCount) specCount.textContent = String(spectators.length);

    if (spectators.length > 0) {
        specSec?.classList.remove('hidden');
        if (specList) {
            specList.innerHTML = spectators.map(s => {
                const liveUser = state.allUsersMap?.[s.uid];
                const sName = liveUser?.nickname || s.nickname || 'Divák';
                const np = getNameplateStyles(resolveUserCustomization(liveUser || s));
                const sAvatar = getEquippedAvatarEmoji(liveUser || s);
                const kickBtn = state.isAdmin && s.uid !== state.currentUser.uid
                    ? `<button type="button" data-slot-action="kick" data-uid="${escapeHtml(s.uid)}" title="Vyhodit diváka" class="ml-1 text-rose-400 hover:text-rose-200">✕</button>`
                    : '';
                return `
                    <span class="px-2 py-1 rounded-lg border text-xs inline-flex items-center gap-1" style="${np.bgStyle}">
                        <span>${escapeHtml(sAvatar)}</span><span style="${np.textStyle}">${escapeHtml(sName)}</span>${kickBtn}
                    </span>
                `;
            }).join('');
        }
    } else {
        specSec?.classList.add('hidden');
    }

    // Chat u automatu
    const chatBox = document.getElementById('slot-chat-messages');
    if (chatBox) {
        slotChatDeleteTargets.clear();
        const chatList = Array.isArray(room.chat) ? room.chat : [];
        chatBox.innerHTML = chatList.map((msg, idx) => {
            const delKey = String(idx);
            let delBtn = '';
            if (state.isAdmin) {
                slotChatDeleteTargets.set(delKey, {
                    index: idx,
                    time: msg?.time,
                    sender: msg?.sender,
                    text: msg?.text
                });
                delBtn = `<button type="button" data-slot-action="delete-chat" data-del-key="${delKey}" title="Smazat zprávu" class="ml-1.5 text-[10px] text-slate-500 hover:text-rose-400 transition">🗑️</button>`;
            }
            if (msg?.system) {
                return `<div class="text-center text-[11px] text-slate-400 italic py-0.5">— ${escapeHtml(msg.text || '')} —${delBtn}</div>`;
            }
            const roleTag = msg?.role === 'Divák'
                ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 ml-1">Publikum</span>`
                : `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-950 text-amber-300 ml-1">Hráč</span>`;
            return `
                <div class="bg-slate-950/60 rounded-xl px-3 py-1.5 flex items-start justify-between gap-2">
                    <div class="min-w-0">
                        <span class="font-bold text-emerald-400 text-xs">${escapeHtml(msg?.avatar || '')} ${escapeHtml(msg?.sender || 'Hráč')}</span>${roleTag}
                        <span class="text-slate-200 text-xs ml-1.5 break-words">${escapeHtml(msg?.text || '')}</span>
                    </div>
                    ${delBtn}
                </div>
            `;
        }).join('');
        chatBox.scrollTop = chatBox.scrollHeight;
    }
}

function renderSlotControls(cardFlipMode = 'none') {
    const room = state.currentRoomData;
    if (!room || room.id !== 'table_automat' || !state.currentUser) return;
    const slot = room.slotState || createDefaultSlotState(normalizeSlotBet(room.bet));
    const activePlayer = (Array.isArray(room.players) ? room.players : [])[0] || null;
    const isActivePlayer = Boolean(activePlayer && activePlayer.uid === state.currentUser.uid);

    const bet = normalizeSlotBet(slot.bet ?? room.bet);
    const hasLock = sanitizeLockedReels(slot.lockedReels).length === 2;
    const pendingWin = Number(slot.pendingWin) || 0;
    const hasPendingWin = pendingWin > 0;
    const myCredits = Number(state.userProfile?.credits) || 0;
    const gambleSeq = Number(slot.gambleSeq) || 0;

    const isShowingWonCard = hasPendingWin && !state.isSlotAnimating
        && Boolean(slot.lastGambleCard && slot.lastGambleCard.won === true)
        && slotWinCardRevealSeq === gambleSeq
        && Date.now() < slotWinCardRevealUntil;
    const showLostCard = !hasPendingWin && !state.isSlotAnimating
        && Boolean(slot.lastGambleCard && slot.lastGambleCard.won === false && Date.now() < state.slotLostCardUntil);
    const showCardOnLeft = (hasPendingWin && !state.isSlotAnimating) || showLostCard;

    // Levá strana pultu: při výhře zmizí Výše sázky a nahradí ji otočená karta + tlačítka Černá/Červená
    const betLabel = document.getElementById('slot-bet-label');
    const betBtnsBox = document.getElementById('slot-bet-buttons');
    const betContainer = betLabel?.parentElement;

    if (betBtnsBox) {
        if (showCardOnLeft) {
            betLabel?.classList.add('hidden');
            betContainer?.classList.remove('space-y-2');

            if (hasPendingWin && !state.isSlotAnimating) {
                const gambleDisabled = !isActivePlayer || isShowingWonCard;
                const disabledAttr = gambleDisabled ? 'disabled' : '';
                const cardToShow = isShowingWonCard ? slot.lastGambleCard : null;
                const breatheWhite = !isShowingWonCard;

                betBtnsBox.innerHTML = `
                    ${buildCompactCardHtml(cardToShow, cardFlipMode, breatheWhite)}
                    <button type="button" data-slot-action="gamble" data-choice="black" ${disabledAttr}
                        aria-label="Černá" title="Černá"
                        class="h-[60px] px-4 inline-flex items-center justify-center rounded-2xl bg-gradient-to-b from-neutral-900 to-black hover:from-neutral-800 hover:to-neutral-950 border border-slate-500/70 shadow-lg transition active:scale-95 disabled:opacity-45 disabled:cursor-not-allowed ${!gambleDisabled ? 'slot-gamble-glow-black' : ''}">
                        <span class="inline-flex items-center gap-0.5 text-xl leading-none select-none drop-shadow-[0_0_2px_rgba(255,255,255,0.85)]"><span>♠️</span><span>♣️</span></span>
                    </button>
                    <button type="button" data-slot-action="gamble" data-choice="red" ${disabledAttr}
                        aria-label="Červená" title="Červená"
                        class="h-[60px] px-4 inline-flex items-center justify-center rounded-2xl bg-gradient-to-b from-rose-600 to-rose-800 hover:from-rose-500 hover:to-rose-700 border border-rose-400/70 shadow-lg transition active:scale-95 disabled:opacity-45 disabled:cursor-not-allowed ${!gambleDisabled ? 'slot-gamble-glow-red' : ''}">
                        <span class="inline-flex items-center gap-0.5 text-xl leading-none select-none drop-shadow-[0_0_2px_rgba(255,255,255,0.9)]"><span>♦️</span><span>♥️</span></span>
                    </button>
                `;
            } else {
                // Krátce po prohře v Riziku zůstane nalevo jen otočená prohraná karta
                betBtnsBox.innerHTML = buildCompactCardHtml(slot.lastGambleCard, cardFlipMode, false);
            }
        } else {
            betLabel?.classList.remove('hidden');
            betContainer?.classList.add('space-y-2');
            betBtnsBox.innerHTML = SLOT_BETS.map(b => {
                const disabled = !isActivePlayer || state.isSlotAnimating || hasLock || hasPendingWin;
                const active = b === bet;
                return `
                    <button type="button" data-slot-action="change-bet" data-bet="${b}" ${disabled ? 'disabled' : ''}
                        class="px-4 py-2 rounded-xl text-xs sm:text-sm font-extrabold border transition ${active
                            ? 'bg-amber-500/25 border-amber-400 text-amber-200 shadow'
                            : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500'} disabled:opacity-45 disabled:cursor-not-allowed">
                        ${b} 🪙
                    </button>
                `;
            }).join('');
        }
    }

    // Tlačítko pro ruční odemčení válců
    const unlockBtn = document.getElementById('slot-unlock-btn');
    unlockBtn?.classList.toggle('hidden', !(isActivePlayer && hasLock && !state.isSlotAnimating && !hasPendingWin));

    // Pravá akční část pod válci
    const actionPanel = document.getElementById('slot-action-panel');
    if (!actionPanel) return;

    // 1) Aktivní výhra → vpravo šedé Vzít +částka bez emoji a zašedlé zablokované ROZTOČIT na svém místě
    if (hasPendingWin && !state.isSlotAnimating) {
        const disabledAttr = !isActivePlayer ? 'disabled' : '';
        actionPanel.innerHTML = `
            <button type="button" data-slot-action="collect" ${disabledAttr}
                class="h-[60px] px-5 inline-flex items-center justify-center rounded-2xl bg-gradient-to-b from-slate-600 to-slate-700 hover:from-slate-500 hover:to-slate-600 border border-slate-400/60 text-white font-black text-sm sm:text-base whitespace-nowrap shadow-lg transition active:scale-95 disabled:opacity-45 disabled:cursor-not-allowed">
                Vzít +${pendingWin}
            </button>
            <button type="button" disabled
                class="w-full sm:w-auto min-w-[210px] h-[60px] px-7 inline-flex items-center justify-center rounded-2xl bg-gradient-to-r from-amber-500 via-yellow-400 to-amber-500 text-slate-950 font-black text-base sm:text-lg tracking-wide shadow-2xl shadow-amber-900/50 transition opacity-45 grayscale cursor-not-allowed">
                🎰 ROZTOČIT
            </button>
        `;
        return;
    }

    // 2) Automat je volný a uživatel je divák → zelené tlačítko Hrát přímo pod válci
    if (!isActivePlayer && !activePlayer) {
        if (myCredits >= 2) {
            actionPanel.innerHTML = `
                <button type="button" data-slot-action="take-seat"
                    class="w-full sm:w-auto min-w-[210px] h-[60px] px-8 inline-flex items-center justify-center rounded-2xl bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 text-white font-black text-base sm:text-lg tracking-wide shadow-2xl shadow-emerald-950/60 transition transform active:scale-95">
                    🎰 Hrát
                </button>
            `;
        } else {
            actionPanel.innerHTML = `
                <button type="button" disabled
                    class="w-full sm:w-auto min-w-[210px] h-[60px] px-7 inline-flex items-center justify-center rounded-2xl bg-slate-800 text-slate-500 font-black text-sm sm:text-base cursor-not-allowed">
                    🔒 Potřebuješ alespoň 2 🪙
                </button>
            `;
        }
        return;
    }

    // 3) Hraje někdo jiný → divák jen sleduje
    if (!isActivePlayer) {
        actionPanel.innerHTML = `
            <button type="button" disabled
                class="w-full sm:w-auto min-w-[210px] h-[60px] px-7 inline-flex items-center justify-center rounded-2xl bg-slate-800 text-slate-400 font-black text-base cursor-not-allowed">
                👀 Sleduješ hru
            </button>
        `;
        return;
    }

    // 4) Hráč u automatu → vždy tlačítko ROZTOČIT na svém pevném místě vpravo
    const spinDisabled = state.isSlotAnimating || myCredits < bet;
    actionPanel.innerHTML = `
        <button type="button" data-slot-action="spin" ${spinDisabled ? 'disabled' : ''}
            class="w-full sm:w-auto min-w-[210px] h-[60px] px-7 inline-flex items-center justify-center rounded-2xl bg-gradient-to-r from-amber-500 via-yellow-400 to-amber-500 hover:from-amber-400 hover:to-amber-400 text-slate-950 font-black text-base sm:text-lg tracking-wide shadow-2xl shadow-amber-900/50 transition transform active:scale-95 disabled:opacity-45 disabled:grayscale disabled:cursor-not-allowed">
            🎰 ROZTOČIT
        </button>
    `;
}

function renderSlotPaytable(bet, winLines = [], lockSymbolId = null) {
    const list = document.getElementById('slot-paytable-list');
    if (!list) return;
    const safeBet = normalizeSlotBet(bet);
    const winSymbolIds = new Set((Array.isArray(winLines) ? winLines : []).map(w => w.symbolId));

    list.innerHTML = [...SLOT_SYMBOLS].reverse().map(sym => {
        const payout = getSlotSymbolPayout(sym.id, safeBet);
        const isWinner = winSymbolIds.has(sym.id);
        const isLockedTarget = !isWinner && lockSymbolId === sym.id;
        return `
            <div class="flex items-center justify-between px-3 py-1.5 rounded-xl border transition ${isWinner
                ? 'bg-amber-500/25 border-amber-400 shadow'
                : isLockedTarget
                    ? 'bg-violet-500/20 border-violet-400/70'
                    : 'bg-slate-950/75 border-slate-800/80'}">
                <div class="flex items-center gap-2">
                    <span class="w-7 flex items-center justify-center">${renderSlotSymbolMarkup(sym.id, 'text-xl')}</span>
                    <span class="text-xs font-bold ${isWinner ? 'text-amber-200' : 'text-slate-200'}">3× ${escapeHtml(sym.name)}</span>
                </div>
                <span class="text-xs font-black ${isWinner ? 'text-amber-300' : 'text-amber-400/90'}">🪙 ${payout}</span>
            </div>
        `;
    }).join('');
}

export async function takeSlotSeat() {
    if (!state.currentUser || !state.userProfile || state.userProfile.banned || state.currentRoomId !== 'table_automat' || state.isActionLocked) return;
    if ((Number(state.userProfile.credits) || 0) < 2) {
        showToast('Ke hře na automatu potřebuješ alespoň 2 kredity.', 'error');
        return;
    }

    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const uRef = userDoc(myUid);
            const [snap, uSnap] = await Promise.all([tx.get(ref), tx.get(uRef)]);
            if (!snap.exists() || !uSnap.exists()) return { status: 'missing' };

            const room = snap.data();
            const uData = uSnap.data();
            if (uData.banned) return { status: 'banned' };
            if ((Number(uData.credits) || 0) < 2) return { status: 'insufficient' };

            const existingPlayers = Array.isArray(room.players) ? room.players : [];
            if (existingPlayers.length > 0) {
                if (existingPlayers.some(p => p?.uid === myUid)) return { status: 'already' };
                return { status: 'occupied' };
            }

            const nick = uData.nickname || state.userProfile?.nickname || 'Hráč';
            const avatar = uData.avatar || state.userProfile?.avatar || '😎';
            const spectators = (Array.isArray(room.spectators) ? room.spectators : []).filter(s => s?.uid !== myUid);
            const players = [{ uid: myUid, nickname: nick, avatar }];
            const slot = room.slotState || createDefaultSlotState(normalizeSlotBet(room.bet));
            const baseChat = Array.isArray(room.chat) ? room.chat : [];
            const chat = [...baseChat.slice(-39), {
                sender: 'Systém',
                text: `🎰 ${nick} si sedl k automatu a začíná hrát!`,
                time: Date.now(),
                system: true
            }];

            tx.update(ref, {
                players,
                spectators,
                hostUid: myUid,
                status: 'playing',
                bet: normalizeSlotBet(room.bet),
                seatHeartbeats: {
                    ...(room.seatHeartbeats && typeof room.seatHeartbeats === 'object' ? room.seatHeartbeats : {}),
                    [myUid]: Date.now()
                },
                slotState: {
                    ...slot,
                    grid: serializeSlotGrid(slot.grid),
                    bet: normalizeSlotBet(slot.bet ?? room.bet),
                    lockedReels: [],
                    lockLineIndex: null,
                    lockSymbolId: null,
                    pendingWin: 0,
                    winLines: [],
                    gambleActive: false,
                    gambleStreak: 0,
                    lastGambleCard: null,
                    statusText: `${nick} převzal automat. Hodně štěstí!`,
                    updatedAt: Date.now()
                },
                chat
            });
            return { status: 'ok' };
        });

        if (result?.status === 'ok') {
            clearSlotLostCardTimer();
            clearSlotWinCardRevealTimer();
            showToast('Sedíš u automatu! Můžeš roztočit válce.', 'success');
        } else if (result?.status === 'occupied') {
            showToast('Někdo byl rychlejší a obsadil automat těsně před tebou!', 'info');
        } else if (result?.status === 'insufficient') {
            showToast('Ke hře na automatu potřebuješ alespoň 2 kredity.', 'error');
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba obsazení automatu:', err);
        showToast('Nepodařilo se obsadit automat.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.takeSlotSeat = takeSlotSeat;

export async function stepDownFromSlot() {
    if (!state.currentUser || !state.userProfile || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;

    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const uRef = userDoc(myUid);
            const [snap, uSnap] = await Promise.all([tx.get(ref), tx.get(uRef)]);
            if (!snap.exists()) return { status: 'missing', paidOut: 0 };

            const room = snap.data();
            const players = Array.isArray(room.players) ? room.players : [];
            if (!players.some(p => p?.uid === myUid)) return { status: 'not_playing', paidOut: 0 };

            const uData = uSnap.exists() ? uSnap.data() : null;
            const nick = uData?.nickname || state.userProfile?.nickname || 'Hráč';
            const avatar = uData?.avatar || state.userProfile?.avatar || '😎';

            const slot = room.slotState || createDefaultSlotState(normalizeSlotBet(room.bet));
            const uncollected = Number(slot.pendingWin) || 0;
            let nextTotalOut = Number(room.totalOut) || 0;

            if (uncollected > 0 && uSnap.exists()) {
                tx.update(uRef, {
                    credits: (Number(uData.credits) || 0) + uncollected,
                    wins: (Number(uData.wins) || 0) + 1
                });
                nextTotalOut += uncollected;
            }

            const spectators = (Array.isArray(room.spectators) ? room.spectators : []).filter(s => s?.uid !== myUid);
            spectators.push({ uid: myUid, nickname: nick, avatar });
            const baseChat = Array.isArray(room.chat) ? room.chat : [];
            const chat = [...baseChat.slice(-39), {
                sender: 'Systém',
                text: `${nick} se přesunul do publika. Automat je volný!`,
                time: Date.now(),
                system: true
            }];

            tx.update(ref, {
                players: [],
                spectators,
                hostUid: null,
                status: 'waiting',
                totalOut: nextTotalOut,
                slotState: {
                    ...slot,
                    grid: serializeSlotGrid(slot.grid),
                    bet: normalizeSlotBet(slot.bet ?? room.bet),
                    lockedReels: [],
                    lockLineIndex: null,
                    lockSymbolId: null,
                    pendingWin: 0,
                    winLines: [],
                    gambleActive: false,
                    gambleStreak: 0,
                    lastGambleCard: null,
                    statusText: 'Automat je volný — klikni na zelené tlačítko Hrát!',
                    updatedAt: Date.now()
                },
                chat
            });

            return { status: 'ok', paidOut: uncollected > 0 && uSnap.exists() ? uncollected : 0 };
        });

        if (result?.status === 'ok') {
            clearSlotLostCardTimer();
            clearSlotWinCardRevealTimer();
            if (result.paidOut > 0) {
                showToast(`Nevyzvednutá výhra +${result.paidOut} 🪙 byla připsána na tvůj účet.`, 'gold');
            }
        }
    } catch (err) {
        console.error('Chyba přesunu do publika:', err);
        showToast('Nepodařilo se přesunout do publika.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.stepDownFromSlot = stepDownFromSlot;

export async function changeSlotBet(newBet) {
    if (!state.currentUser || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;

    const myUid = state.currentUser.uid;
    const safeBet = normalizeSlotBet(newBet);
    state.isActionLocked = true;
    try {
        await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const room = snap.data();
            if (!(Array.isArray(room.players) ? room.players : []).some(p => p?.uid === myUid)) return;

            const slot = room.slotState || createDefaultSlotState(2);
            if (sanitizeLockedReels(slot.lockedReels).length === 2 || (Number(slot.pendingWin) || 0) > 0) return;

            tx.update(ref, {
                bet: safeBet,
                slotState: {
                    ...slot,
                    grid: serializeSlotGrid(slot.grid),
                    bet: safeBet,
                    updatedAt: Date.now()
                }
            });
        });
    } catch (err) {
        console.error('Chyba změny sázky automatu:', err);
        showToast('Nepodařilo se změnit sázku.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.changeSlotBet = changeSlotBet;

export async function unlockSlotReels() {
    if (!state.currentUser || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;

    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const room = snap.data();
            if (!(Array.isArray(room.players) ? room.players : []).some(p => p?.uid === myUid)) return;

            const slot = room.slotState || createDefaultSlotState(2);
            if ((Number(slot.pendingWin) || 0) > 0 || sanitizeLockedReels(slot.lockedReels).length === 0) return;

            tx.update(ref, {
                slotState: {
                    ...slot,
                    grid: serializeSlotGrid(slot.grid),
                    bet: normalizeSlotBet(slot.bet ?? room.bet),
                    lockedReels: [],
                    lockLineIndex: null,
                    lockSymbolId: null,
                    statusText: 'Válce odemčeny — další otočení roztočí všechny 3 válce.',
                    updatedAt: Date.now()
                }
            });
        });
    } catch (err) {
        console.error('Chyba odemčení válců:', err);
        showToast('Nepodařilo se odemknout válce.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.unlockSlotReels = unlockSlotReels;

export async function spinSlot() {
    if (!state.currentUser || !state.userProfile || state.userProfile.banned || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;

    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const uRef = userDoc(myUid);
            const [snap, uSnap] = await Promise.all([tx.get(ref), tx.get(uRef)]);
            if (!snap.exists() || !uSnap.exists()) return { status: 'missing' };

            const room = snap.data();
            const uData = uSnap.data();
            if (uData.banned) return { status: 'banned' };
            if (!(Array.isArray(room.players) ? room.players : []).some(p => p?.uid === myUid)) {
                return { status: 'not_playing' };
            }

            const slot = room.slotState || createDefaultSlotState(normalizeSlotBet(room.bet));
            if ((Number(slot.pendingWin) || 0) > 0) {
                return { status: 'pending_win' };
            }

            const bet = normalizeSlotBet(slot.bet ?? room.bet);
            const currentCredits = Number(uData.credits) || 0;
            if (currentCredits < bet) {
                return { status: 'insufficient', bet };
            }

            const rtpPercent = Number(room.rtpPercent) || 80;
            const prevLocked = sanitizeLockedReels(slot.lockedReels);
            const currentGrid = deserializeSlotGrid(slot.grid);
            const canRespin = prevLocked.length === 2 && Boolean(SLOT_SYMBOL_MAP[slot.lockSymbolId]);

            const outcome = canRespin
                ? generateStatelessRespin(currentGrid, prevLocked, slot.lockLineIndex, slot.lockSymbolId, rtpPercent, bet)
                : generateStatelessNormalSpin(rtpPercent, bet);

            const usedLockedReels = canRespin ? prevLocked : [];
            const stopDelays = generateSlotStopDelays(outcome.grid, usedLockedReels.length === 2);
            const nextLocked = outcome.lockInfo ? outcome.lockInfo.lockedReels : [];
            const nextLockLine = outcome.lockInfo ? outcome.lockInfo.lineIndex : null;
            const nextLockSym = outcome.lockInfo ? outcome.lockInfo.symbolId : null;

            let statusText;
            if (outcome.totalWin > 0) {
                const winNames = outcome.winLines.map(w => `3× ${SLOT_SYMBOL_MAP[w.symbolId]?.name || ''}`).join(', ');
                statusText = `🎉 VÝHRA ${outcome.totalWin} 🪙 (${winNames})!`;
            } else if (nextLocked.length === 2) {
                statusText = '🔒 Zamčeny 2 válce.';
            } else {
                statusText = 'Tentokrát bez výhry.';
            }

            let cs = applyChallengeEventToUserData(uData, 'slot_spin', 1);
            if (outcome.totalWin > 0) {
                cs = applyChallengeEventToUserData({ ...uData, challengeState: cs }, 'slot_win', 1);
            }
            cs = applyChallengeEventToUserData({ ...uData, challengeState: cs }, 'play_game', 1);
            tx.update(uRef, {
                credits: currentCredits - bet,
                gamesPlayed: (Number(uData.gamesPlayed) || 0) + 1,
                challengeState: cs
            });
            tx.update(ref, {
                bet,
                totalIn: (Number(room.totalIn) || 0) + bet,
                slotState: {
                    spinId: (Number(slot.spinId) || 0) + 1,
                    gambleSeq: Number(slot.gambleSeq) || 0,
                    grid: serializeSlotGrid(outcome.grid),
                    lockedReels: nextLocked,
                    lockLineIndex: nextLockLine,
                    lockSymbolId: nextLockSym,
                    lastSpinLockedReels: usedLockedReels,
                    stopDelays,
                    bet,
                    pendingWin: outcome.totalWin,
                    winLines: outcome.winLines,
                    gambleActive: false,
                    gambleStreak: 0,
                    gambleHistory: Array.isArray(slot.gambleHistory) ? slot.gambleHistory : [],
                    lastGambleCard: null,
                    statusText,
                    updatedAt: Date.now()
                }
            });

            return { status: 'ok' };
        });

        if (result?.status === 'ok') {
            clearSlotLostCardTimer();
            clearSlotWinCardRevealTimer();
        } else if (result?.status === 'pending_win') {
            showToast('Nejprve si vyber barvu nebo převeď výhru do kreditu.', 'info');
        } else if (result?.status === 'insufficient') {
            showToast(`Nemáš dost kreditů (${result.bet} 🪙) na otočení.`, 'error');
        } else if (result?.status === 'banned') {
            showToast('Tvůj účet je zablokován.', 'error');
        }
    } catch (err) {
        console.error('Chyba otočení automatu:', err);
        showToast('Nepodařilo se roztočit automat.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.spinSlot = spinSlot;

export async function collectSlotWin() {
    if (!state.currentUser || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;

    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const uRef = userDoc(myUid);
            const [snap, uSnap] = await Promise.all([tx.get(ref), tx.get(uRef)]);
            if (!snap.exists() || !uSnap.exists()) return { status: 'missing' };

            const room = snap.data();
            const uData = uSnap.data();
            if (uData.banned) return { status: 'banned' };
            if (!(Array.isArray(room.players) ? room.players : []).some(p => p?.uid === myUid)) {
                return { status: 'not_playing' };
            }

            const slot = room.slotState || createDefaultSlotState(2);
            const winAmount = Number(slot.pendingWin) || 0;
            if (winAmount <= 0) return { status: 'no_win' };

            const nick = uData.nickname || state.userProfile?.nickname || 'Hráč';
            const baseChat = Array.isArray(room.chat) ? room.chat : [];
            const chat = [...baseChat.slice(-38), {
                sender: 'Systém',
                text: `💰 ${nick} si připsal výhru ${winAmount} 🪙 z automatu!`,
                time: Date.now(),
                system: true
            }];

            tx.update(uRef, {
                credits: (Number(uData.credits) || 0) + winAmount,
                wins: (Number(uData.wins) || 0) + 1
            });
            tx.update(ref, {
                totalOut: (Number(room.totalOut) || 0) + winAmount,
                slotState: {
                    ...slot,
                    grid: serializeSlotGrid(slot.grid),
                    bet: normalizeSlotBet(slot.bet ?? room.bet),
                    pendingWin: 0,
                    winLines: [],
                    gambleActive: false,
                    gambleStreak: 0,
                    lastGambleCard: null,
                    statusText: `💰 Připsáno +${winAmount} 🪙 na účet!`,
                    updatedAt: Date.now()
                },
                chat
            });

            return { status: 'collected', amount: winAmount };
        });

        if (result?.status === 'collected') {
            clearSlotLostCardTimer();
            clearSlotWinCardRevealTimer();
            playSlotTone(880, 0.14, 'sine', 0.08);
            showToast(`💰 Připsáno +${result.amount} kreditů!`, 'gold');
        }
    } catch (err) {
        console.error('Chyba připsání výhry:', err);
        showToast('Nepodařilo se připsat výhru.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.collectSlotWin = collectSlotWin;

export async function guessSlotGamble(choice) {
    if (choice !== 'red' && choice !== 'black') return;
    if (!state.currentUser || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;

    const currentSlot = state.currentRoomData.slotState || createDefaultSlotState(2);
    if (Date.now() < slotWinCardRevealUntil && slotWinCardRevealSeq === (Number(currentSlot.gambleSeq) || 0)) return;

    const myUid = state.currentUser.uid;
    state.isActionLocked = true;
    try {
        const result = await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const uRef = userDoc(myUid);
            const [snap, uSnap] = await Promise.all([tx.get(ref), tx.get(uRef)]);
            if (!snap.exists() || !uSnap.exists()) return { status: 'missing' };

            const room = snap.data();
            const uData = uSnap.data();
            if (uData.banned) return { status: 'banned' };
            if (!(Array.isArray(room.players) ? room.players : []).some(p => p?.uid === myUid)) {
                return { status: 'not_playing' };
            }

            const slot = room.slotState || createDefaultSlotState(2);
            const pending = Number(slot.pendingWin) || 0;
            if (pending <= 0) return { status: 'no_win' };

            const currentSeq = Number(slot.gambleSeq) || 0;
            if (Date.now() < slotWinCardRevealUntil && slotWinCardRevealSeq === currentSeq) {
                return { status: 'revealing' };
            }

            const redCards = [{ suit: '♥', color: 'red' }, { suit: '♦', color: 'red' }];
            const blackCards = [{ suit: '♠', color: 'black' }, { suit: '♣', color: 'black' }];
            const ranks = ['7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
            const isRedDraw = Math.random() < 0.5;
            const suitPick = isRedDraw
                ? redCards[Math.floor(Math.random() * 2)]
                : blackCards[Math.floor(Math.random() * 2)];
            const rank = ranks[Math.floor(Math.random() * ranks.length)];

            const won = suitPick.color === choice;
            const nextHistory = [...(Array.isArray(slot.gambleHistory) ? slot.gambleHistory : []).slice(-5), suitPick.color];
            const cardObj = { suit: suitPick.suit, color: suitPick.color, rank, won };
            const nextGambleSeq = currentSeq + 1;

            if (won) {
                const doubled = pending * 2;
                tx.update(ref, {
                    slotState: {
                        ...slot,
                        gambleSeq: nextGambleSeq,
                        grid: serializeSlotGrid(slot.grid),
                        bet: normalizeSlotBet(slot.bet ?? room.bet),
                        pendingWin: doubled,
                        gambleActive: true,
                        gambleStreak: (Number(slot.gambleStreak) || 0) + 1,
                        gambleHistory: nextHistory,
                        lastGambleCard: cardObj,
                        statusText: `🔥 Výhra zdvojnásobena na ${doubled} 🪙!`,
                        updatedAt: Date.now()
                    }
                });
                return { status: 'won' };
            }

            const nick = uData.nickname || state.userProfile?.nickname || 'Hráč';
            const baseChat = Array.isArray(room.chat) ? room.chat : [];
            const chat = [...baseChat.slice(-38), {
                sender: 'Systém',
                text: `💥 ${nick} v Riziku 2× neuhodl barvu a přišel o ${pending} 🪙.`,
                time: Date.now(),
                system: true
            }];
            tx.update(ref, {
                slotState: {
                    ...slot,
                    gambleSeq: nextGambleSeq,
                    grid: serializeSlotGrid(slot.grid),
                    bet: normalizeSlotBet(slot.bet ?? room.bet),
                    pendingWin: 0,
                    winLines: [],
                    gambleActive: false,
                    gambleStreak: 0,
                    gambleHistory: nextHistory,
                    lastGambleCard: cardObj,
                    statusText: `❌ Vedle! Padla ${isRedDraw ? 'Červená' : 'Černá'}.`,
                    updatedAt: Date.now()
                },
                chat
            });
            return { status: 'lost' };
        });

        if (result?.status === 'won') {
            playSlotWinFanfare(false);
        } else if (result?.status === 'lost') {
            playSlotTone(180, 0.22, 'sawtooth', 0.06);
        }
    } catch (err) {
        console.error('Chyba tipu v riziku:', err);
        showToast('Nepodařilo se vyhodnotit tip.', 'error');
    } finally {
        state.isActionLocked = false;
    }
}
window.guessSlotGamble = guessSlotGamble;