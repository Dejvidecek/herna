import {
    db,
    runTransaction,
    onSnapshot,
    roomDoc,
    readUser,
    writeRoomUpdate,
    writeUserUpdate
} from '../firebase.js';
import {
    state,
    SLOT_BETS,
    SLOT_SYMBOLS,
    SLOT_SYMBOL_MAP,
    SLOT_PAYLINES,
    createDefaultSlotState,
    serializeSlotGrid,
    deserializeSlotGrid
} from '../state.js';
import { escapeHtml, showToast } from '../utils.js';
import { leaveRoomLocal } from '../room.js';

export function clearSlotAnimTimers() {
    state.slotAnimTimers.forEach(t => clearTimeout(t));
    state.slotAnimTimers = [];
}

function renderSlotSymbolMarkup(symbolId, sizeClass = 'text-4xl sm:text-5xl') {
    const sym = SLOT_SYMBOL_MAP[symbolId] || SLOT_SYMBOLS[0];
    if (sym.icon === 'PLUM_SVG') {
        const svgSize = sizeClass.includes('text-xl') ? 'w-6 h-6' : 'w-11 h-11 sm:w-14 sm:h-14';
        return `
            <svg viewBox="0 0 64 64" class="${svgSize} inline-block drop-shadow-md" aria-label="Švestka">
                <defs>
                    <radialGradient id="plumGrad" cx="35%" cy="30%" r="70%">
                        <stop offset="0%" stop-color="#c084fc"/>
                        <stop offset="55%" stop-color="#7e22ce"/>
                        <stop offset="100%" stop-color="#3b0764"/>
                    </radialGradient>
                </defs>
                <path d="M32 14 C32 8, 36 5, 40 4" stroke="#92400e" stroke-width="3.5" fill="none" stroke-linecap="round"/>
                <path d="M34 11 C42 6, 51 9, 52 17 C44 19, 37 16, 34 11 Z" fill="#22c55e" stroke="#15803d" stroke-width="1.5"/>
                <ellipse cx="32" cy="38" rx="19" ry="21" fill="url(#plumGrad)" stroke="#581c87" stroke-width="2"/>
                <path d="M32 18 C27 28, 27 48, 32 58" stroke="#4c1d95" stroke-width="2" fill="none" opacity="0.65"/>
                <ellipse cx="23" cy="29" rx="4" ry="7" fill="#e9d5ff" opacity="0.4" transform="rotate(-18 23 29)"/>
            </svg>
        `;
    }
    return `<span class="${sizeClass} leading-none select-none drop-shadow-md">${sym.icon}</span>`;
}

function playSlotTone(freq, duration = 0.08, type = 'triangle', volume = 0.06, delay = 0) {
    if (!state.slotSoundEnabled) return;
    try {
        if (!state.slotAudioCtx) {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return;
            state.slotAudioCtx = new AudioCtx();
        }
        if (state.slotAudioCtx.state === 'suspended') state.slotAudioCtx.resume();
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
    const mult = (bet || 2) / 2;
    const wins = [];
    for (const line of SLOT_PAYLINES) {
        const s0 = grid[line.cells[0][0]][line.cells[0][1]];
        const s1 = grid[line.cells[1][0]][line.cells[1][1]];
        const s2 = grid[line.cells[2][0]][line.cells[2][1]];
        if (s0 && s0 === s1 && s1 === s2) {
            const sym = SLOT_SYMBOL_MAP[s0];
            wins.push({
                lineIndex: line.index,
                symbolId: s0,
                payout: Math.round((sym?.baseWin || 5) * mult)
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
        const s0 = grid[c0[0]][c0[1]];
        const s1 = grid[c1[0]][c1[1]];
        const s2 = grid[c2[0]][c2[1]];

        const pairs = [
            { match: s0 === s1 && s0 !== s2, symId: s0, lockedReels: [c0[0], c1[0]], freeReel: c2[0], targetRow: c2[1] },
            { match: s0 === s2 && s0 !== s1, symId: s0, lockedReels: [c0[0], c2[0]], freeReel: c1[0], targetRow: c1[1] },
            { match: s1 === s2 && s1 !== s0, symId: s1, lockedReels: [c1[0], c2[0]], freeReel: c0[0], targetRow: c0[1] }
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

function buildSingleWinGrid(targetSymbolId) {
    const line = SLOT_PAYLINES[Math.floor(Math.random() * SLOT_PAYLINES.length)];
    const lineCellSet = new Set(line.cells.map(([c, r]) => `${c},${r}`));

    for (let attempt = 0; attempt < 80; attempt++) {
        const grid = [[null, null, null], [null, null, null], [null, null, null]];
        for (const [c, r] of line.cells) {
            grid[c][r] = targetSymbolId;
        }
        for (let col = 0; col < 3; col++) {
            const usedInCol = new Set(grid[col].filter(Boolean));
            for (let row = 0; row < 3; row++) {
                if (lineCellSet.has(`${col},${row}`)) continue;
                const symId = pickWeightedFillerSymbol(usedInCol);
                usedInCol.add(symId);
                grid[col][row] = symId;
            }
        }
        const wins = evaluateSlotGridWins(grid, 2);
        if (wins.length === 1 && wins[0].symbolId === targetSymbolId) {
            return grid;
        }
    }
    const fallback = [
        ['cherry', 'lemon', 'orange'],
        ['plum', 'bell', 'grape'],
        ['seven', 'melon', 'star']
    ];
    for (const [c, r] of line.cells) fallback[c][r] = targetSymbolId;
    return fallback;
}

function generateStatelessNormalSpin(rtpPercent, bet) {
    const R = Math.max(10, Math.min(200, Number(rtpPercent) || 80)) / 100;
    const roll = Math.random();
    let cumulative = 0;
    let chosenWinSymbol = null;

    for (const sym of SLOT_SYMBOLS) {
        const payoutMult = sym.baseWin / 2;
        const prob = (R * sym.rtpShare) / payoutMult;
        cumulative += prob;
        if (roll < cumulative) {
            chosenWinSymbol = sym.id;
            break;
        }
    }

    const grid = chosenWinSymbol ? buildSingleWinGrid(chosenWinSymbol) : buildNonWinningGrid();
    const winLines = evaluateSlotGridWins(grid, bet);
    const totalWin = winLines.reduce((acc, w) => acc + w.payout, 0);
    const lockInfo = winLines.length === 0 ? findBestTwoSymbolLock(grid) : null;

    return { grid, winLines, totalWin, lockInfo };
}

function generateStatelessRespin(currentGrid, lockedReels, lockLineIndex, lockSymbolId, rtpPercent, bet) {
    const R = Math.max(10, Math.min(200, Number(rtpPercent) || 80)) / 100;
    const freeReel = [0, 1, 2].find(r => !lockedReels.includes(r));
    const line = SLOT_PAYLINES[lockLineIndex] || SLOT_PAYLINES[1];
    const targetCell = line.cells.find(([c]) => c === freeReel) || [freeReel, 1];
    const targetRow = targetCell[1];
    const targetSym = SLOT_SYMBOL_MAP[lockSymbolId] || SLOT_SYMBOLS[0];

    const payoutMult = targetSym.baseWin / 2;
    const pHit = Math.min(0.92, R / payoutMult);
    const didHit = Math.random() < pHit;

    let nextGrid = currentGrid.map(col => [...col]);

    if (didHit) {
        let built = false;
        for (let attempt = 0; attempt < 80; attempt++) {
            const testGrid = currentGrid.map(col => [...col]);
            const usedInCol = new Set([lockSymbolId]);
            testGrid[freeReel][targetRow] = lockSymbolId;
            for (let row = 0; row < 3; row++) {
                if (row === targetRow) continue;
                const s = pickWeightedFillerSymbol(usedInCol);
                usedInCol.add(s);
                testGrid[freeReel][row] = s;
            }
            const wins = evaluateSlotGridWins(testGrid, bet);
            if (wins.length === 1 && wins[0].lineIndex === lockLineIndex) {
                nextGrid = testGrid;
                built = true;
                break;
            }
        }
        if (!built) {
            nextGrid[freeReel][targetRow] = lockSymbolId;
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
            if (evaluateSlotGridWins(testGrid, bet).length === 0) {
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
                const a = currentGrid[others[0][0]][others[0][1]];
                const b = currentGrid[others[1][0]][others[1][1]];
                if (a === b) blockedAtRow[cellFree[1]].push(a);
            }
            for (let row = 0; row < 3; row++) {
                const safe = SLOT_SYMBOLS.find(s => !blockedAtRow[row].includes(s.id));
                nextGrid[freeReel][row] = safe ? safe.id : 'cherry';
            }
        }
    }

    const winLines = evaluateSlotGridWins(nextGrid, bet);
    const totalWin = winLines.reduce((acc, w) => acc + w.payout, 0);
    return { grid: nextGrid, winLines, totalWin, lockInfo: null };
}

export function openSlotView() {
    state.currentRoomId = 'table_automat';
    state.lastRenderedSlotSpinId = null;
    state.isSlotAnimating = false;
    clearSlotAnimTimers();

    document.getElementById('lobby-view').classList.add('hidden');
    document.getElementById('room-view').classList.add('hidden');
    document.getElementById('slot-view').classList.remove('hidden');

    if (state.unsubscribeRoom) state.unsubscribeRoom();
    state.unsubscribeRoom = onSnapshot(roomDoc('table_automat'), (snap) => {
        if (!snap.exists()) {
            leaveRoomLocal();
            return;
        }
        const data = { id: snap.id, ...snap.data() };
        const inRoom = (data.players || []).some(p => p.uid === state.currentUser?.uid)
            || (data.spectators || []).some(s => s.uid === state.currentUser?.uid);

        if (!inRoom) {
            leaveRoomLocal();
            showToast("Byl jsi odebrán od automatu (vyhození nebo reset správcem).", "info");
            return;
        }

        state.currentRoomData = data;
        const slot = data.slotState || createDefaultSlotState(data.bet || 2);

        if (state.lastRenderedSlotSpinId === null) {
            state.lastRenderedSlotSpinId = slot.spinId || 0;
            renderSlotRoomUI();
        } else if ((slot.spinId || 0) > state.lastRenderedSlotSpinId) {
            state.lastRenderedSlotSpinId = slot.spinId;
            animateSlotSpinSync(data);
        } else {
            renderSlotRoomUI();
        }
    }, (err) => {
        console.error("Chyba sledování automatu:", err);
    });
}

function animateSlotSpinSync(room) {
    clearSlotAnimTimers();
    const slot = room.slotState || createDefaultSlotState(room.bet || 2);
    const lockedDuringSpin = slot.lastSpinLockedReels || [];
    const isRespin = lockedDuringSpin.length === 2;

    state.isSlotAnimating = true;
    document.getElementById('slot-paylines-svg').innerHTML = '';
    document.getElementById('slot-gamble-panel').classList.add('hidden');
    document.getElementById('slot-status-text').textContent = isRespin
        ? '🔒 Dotáčím 1 zbývající válec...'
        : '🎰 Válce se točí...';
    renderSlotControls();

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

    const spinningCols = [0, 1, 2].filter(c => !lockedDuringSpin.includes(c));
    const stopDelays = isRespin ? [750] : [550, 920, 1280];

    spinningCols.forEach((col, idx) => {
        const delay = stopDelays[idx] ?? 900;
        const t = setTimeout(() => {
            const latestSlot = state.currentRoomData?.slotState || slot;
            const latestGrid = deserializeSlotGrid(latestSlot.grid);
            renderSingleSlotReel(col, latestGrid[col], new Set(), true);
            playSlotTone(180 + col * 60, 0.07, 'triangle', 0.07);

            if (idx === spinningCols.length - 1) {
                const finishTimer = setTimeout(() => {
                    state.isSlotAnimating = false;
                    renderSlotRoomUI();
                    const finalSlot = state.currentRoomData?.slotState || slot;
                    if ((finalSlot.pendingWin || 0) > 0) {
                        playSlotWinFanfare(finalSlot.pendingWin >= (finalSlot.bet || 2) * 15);
                    } else if ((finalSlot.lockedReels || []).length === 2) {
                        playSlotTone(440, 0.12, 'triangle', 0.06);
                        playSlotTone(554, 0.14, 'triangle', 0.06, 0.09);
                    }
                }, 160);
                state.slotAnimTimers.push(finishTimer);
            }
        }, delay);
        state.slotAnimTimers.push(t);
    });
}

function renderSingleSlotReel(col, colSymbols, highlightRows = new Set(), bounce = false) {
    const reelEl = document.getElementById(`slot-reel-${col}`);
    if (!reelEl) return;
    reelEl.innerHTML = (colSymbols || ['cherry', 'lemon', 'orange']).map((symId, row) => {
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
                <polyline points="${pts}" fill="none" stroke="${line.color}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.92" />
                <polyline points="${pts}" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="0.85" />
            `;
        }).join('');
        return;
    }

    if (Array.isArray(lockedReels) && lockedReels.length === 2 && lockLineIndex !== null && lockLineIndex !== undefined) {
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

export function renderSlotRoomUI() {
    const room = state.currentRoomData;
    if (!room || room.id !== 'table_automat' || !state.currentUser) return;

    const slot = room.slotState || createDefaultSlotState(room.bet || 2);
    const slotGrid = deserializeSlotGrid(slot.grid);
    const activePlayer = (room.players || [])[0] || null;
    const isActivePlayer = Boolean(activePlayer && activePlayer.uid === state.currentUser.uid);
    const canAfford = (state.userProfile?.credits || 0) >= 2;
    const activeName = activePlayer ? (state.allUsersMap[activePlayer.uid]?.nickname || activePlayer.nickname) : null;

    // Horní lišta
    const badge = document.getElementById('slot-current-player-badge');
    if (activePlayer) {
        badge.className = 'px-2.5 py-0.5 text-xs font-bold rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40';
        badge.textContent = `Právě hraje: ${activeName}`;
    } else {
        badge.className = 'px-2.5 py-0.5 text-xs font-bold rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
        badge.textContent = 'Volný automat';
    }

    document.getElementById('slot-my-role').textContent = isActivePlayer ? '🎰 Hráč u automatu' : '👀 Divák (Publikum)';
    document.getElementById('slot-pending-display').textContent = slot.pendingWin || 0;

    const adminResetBtn = document.getElementById('slot-admin-reset-btn');
    const adminClearChatBtn = document.getElementById('slot-admin-clear-chat-btn');
    if (state.isAdmin) {
        adminResetBtn.classList.remove('hidden');
        adminClearChatBtn.classList.remove('hidden');
    } else {
        adminResetBtn.classList.add('hidden');
        adminClearChatBtn.classList.add('hidden');
    }

    // Přepínací tlačítko: Přesunout se do publika vs Zelené tlačítko Hrát
    const roleArea = document.getElementById('slot-role-action-area');
    const specBanner = document.getElementById('slot-spectator-banner');
    const specBannerText = document.getElementById('slot-spectator-banner-text');
    const bannerPlayArea = document.getElementById('slot-banner-play-area');

    if (isActivePlayer) {
        roleArea.innerHTML = `
            <button type="button" onclick="stepDownFromSlot()" ${state.isSlotAnimating ? 'disabled' : ''}
                class="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs sm:text-sm font-bold transition disabled:opacity-40">
                👀 Přesunout se do publika
            </button>
        `;
        specBanner.classList.add('hidden');
    } else if (!activePlayer) {
        const greenPlayBtn = canAfford
            ? `<button type="button" onclick="takeSlotSeat()" class="px-5 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 text-white text-xs sm:text-sm font-black shadow-lg shadow-emerald-950/60 transition active:scale-95">🎰 Hrát</button>`
            : `<button type="button" disabled class="px-3.5 py-2 rounded-xl bg-slate-800 text-slate-500 text-xs font-bold cursor-not-allowed">🔒 Potřebuješ alespoň 2 🪙</button>`;
        roleArea.innerHTML = greenPlayBtn;
        specBanner.classList.remove('hidden');
        specBannerText.innerHTML = canAfford
            ? '<strong>Automat je volný!</strong> Klikni na zelené tlačítko <strong>Hrát</strong> a buď první, kdo si sedne.'
            : 'Automat je volný, ale potřebuješ alespoň <strong>2 kredity</strong>. Počkej na zítřejší denní odměnu.';
        bannerPlayArea.innerHTML = greenPlayBtn;
    } else {
        roleArea.innerHTML = '';
        specBanner.classList.remove('hidden');
        specBannerText.innerHTML = `<strong>Sleduješ hru hráče ${escapeHtml(activeName)}.</strong> Jakmile se uvolní místo, objeví se zelené tlačítko <strong>Hrát</strong>.`;
        bannerPlayArea.innerHTML = '';
    }

    // Válce + zámky + výherní čáry (mimo probíhající animaci)
    if (!state.isSlotAnimating) {
        const highlightCells = new Set();
        if (Array.isArray(slot.winLines) && slot.winLines.length > 0) {
            slot.winLines.forEach(w => {
                const l = SLOT_PAYLINES[w.lineIndex];
                if (l) l.cells.forEach(([c, r]) => highlightCells.add(`${c},${r}`));
            });
        } else if (Array.isArray(slot.lockedReels) && slot.lockedReels.length === 2 && slot.lockLineIndex !== null) {
            const l = SLOT_PAYLINES[slot.lockLineIndex];
            if (l) {
                l.cells.forEach(([c, r]) => {
                    if (slot.lockedReels.includes(c)) highlightCells.add(`${c},${r}`);
                });
            }
        }

        for (let col = 0; col < 3; col++) {
            renderSingleSlotReel(col, slotGrid[col], highlightCells, false);
        }
        renderSlotPaylinesOverlay(slot.winLines, slot.lockedReels, slot.lockLineIndex);
        document.getElementById('slot-status-text').textContent = slot.statusText || 'Zvol sázku a roztoč válce!';
    }

    // Štítky zamčení nad válci
    const locked = slot.lockedReels || [];
    const hasLock = locked.length === 2;
    const lockSym = slot.lockSymbolId ? SLOT_SYMBOL_MAP[slot.lockSymbolId] : null;
    for (let col = 0; col < 3; col++) {
        const lbl = document.getElementById(`slot-reel-lock-${col}`);
        const wrap = document.getElementById(`slot-reel-wrap-${col}`);
        if (!lbl || !wrap) continue;
        if (hasLock && locked.includes(col)) {
            lbl.className = 'text-center text-[11px] font-extrabold uppercase tracking-wider py-1 rounded-lg bg-violet-600/35 border border-violet-400 text-violet-200 transition shadow';
            lbl.textContent = '🔒 ZAMČENO';
            wrap.className = 'reel-window reel-window-inner rounded-xl border-2 border-violet-400 h-[252px] sm:h-[300px] transition shadow-lg shadow-violet-950/60';
        } else if (hasLock) {
            lbl.className = 'text-center text-[11px] font-extrabold uppercase tracking-wider py-1 rounded-lg bg-amber-500/25 border border-amber-400 text-amber-200 animate-pulse transition';
            lbl.textContent = `🎯 Šance na ${lockSym?.name || 'výhru'}`;
            wrap.className = 'reel-window reel-window-inner rounded-xl border-2 border-amber-400 h-[252px] sm:h-[300px] transition';
        } else {
            lbl.className = 'text-center text-[11px] font-extrabold uppercase tracking-wider py-1 rounded-lg bg-slate-900/70 border border-slate-800 text-slate-500 transition';
            lbl.textContent = `Válec ${col + 1}`;
            wrap.className = 'reel-window reel-window-inner rounded-xl border-2 border-slate-700 h-[252px] sm:h-[300px] transition';
        }
    }

    renderSlotGamblePanel(slot, isActivePlayer);
    renderSlotControls();
    renderSlotPaytable(slot.bet || room.bet || 2, slot.winLines || [], slot.lockSymbolId);

    // Pravý panel: Hráč u automatu + Publikum
    const activeBox = document.getElementById('slot-active-player-box');
    if (activePlayer) {
        const liveUser = state.allUsersMap[activePlayer.uid];
        const pCredits = liveUser ? liveUser.credits : '—';
        const pAvatar = liveUser?.avatar || activePlayer.avatar || '😎';
        const kickBtn = state.isAdmin && activePlayer.uid !== state.currentUser.uid
            ? `<button onclick="adminKickFromTable('table_automat', '${activePlayer.uid}')" title="Vyhodit od automatu" class="px-1.5 py-0.5 rounded bg-rose-950 hover:bg-rose-800 text-rose-300 text-[11px] font-bold transition">👢</button>`
            : '';
        activeBox.innerHTML = `
            <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-amber-950/35 border border-amber-500/40">
                <div class="flex items-center gap-2 min-w-0">
                    <span class="text-xl">${pAvatar}</span>
                    <div class="min-w-0">
                        <p class="text-sm font-bold text-white truncate">${escapeHtml(activeName)}</p>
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

    const spectators = room.spectators || [];
    const specSec = document.getElementById('slot-spectators-section');
    const specList = document.getElementById('slot-spectators-list');
    document.getElementById('slot-spectators-count').textContent = spectators.length;
    if (spectators.length > 0) {
        specSec.classList.remove('hidden');
        specList.innerHTML = spectators.map(s => {
            const liveUser = state.allUsersMap[s.uid];
            const sName = liveUser?.nickname || s.nickname;
            const sAvatar = liveUser?.avatar || s.avatar || '👀';
            const kickBtn = state.isAdmin && s.uid !== state.currentUser.uid
                ? `<button onclick="adminKickFromTable('table_automat', '${s.uid}')" title="Vyhodit diváka" class="ml-1 text-rose-400 hover:text-rose-200">✕</button>`
                : '';
            return `
                <span class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 inline-flex items-center">
                    ${sAvatar} ${escapeHtml(sName)}${kickBtn}
                </span>
            `;
        }).join('');
    } else {
        specSec.classList.add('hidden');
    }

    // Chat u automatu
    const chatBox = document.getElementById('slot-chat-messages');
    chatBox.innerHTML = (room.chat || []).map((msg, idx) => {
        const delBtn = state.isAdmin
            ? `<button onclick="adminDeleteChatMessage('table_automat', ${idx})" title="Smazat zprávu" class="ml-1.5 text-[10px] text-slate-500 hover:text-rose-400 transition">🗑️</button>`
            : '';
        if (msg.system) {
            return `<div class="text-center text-[11px] text-slate-400 italic py-0.5">— ${escapeHtml(msg.text)} —${delBtn}</div>`;
        }
        const roleTag = msg.role === 'Divák'
            ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 ml-1">Publikum</span>`
            : `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-950 text-amber-300 ml-1">Hráč</span>`;
        return `
            <div class="bg-slate-950/60 rounded-xl px-3 py-1.5 flex items-start justify-between gap-2">
                <div class="min-w-0">
                    <span class="font-bold text-emerald-400 text-xs">${msg.avatar || ''} ${escapeHtml(msg.sender)}</span>${roleTag}
                    <span class="text-slate-200 text-xs ml-1.5 break-words">${escapeHtml(msg.text)}</span>
                </div>
                ${delBtn}
            </div>
        `;
    }).join('');
    chatBox.scrollTop = chatBox.scrollHeight;
}

function renderSlotGamblePanel(slot, isActivePlayer) {
    const panel = document.getElementById('slot-gamble-panel');
    const stage = document.getElementById('slot-gamble-stage');
    const pending = slot.pendingWin || 0;

    if (state.isSlotAnimating || (pending <= 0 && !slot.lastGambleCard)) {
        panel.classList.add('hidden');
        return;
    }

    if (pending <= 0 && slot.lastGambleCard && slot.lastGambleCard.won === false) {
        panel.classList.remove('hidden');
        stage.classList.remove('hidden');
        document.getElementById('slot-gamble-current').textContent = '0';
        document.getElementById('slot-gamble-next').textContent = '0';
        document.getElementById('slot-gamble-main-actions').classList.add('hidden');
        document.getElementById('slot-gamble-guess-buttons').classList.add('hidden');
        document.getElementById('slot-gamble-prompt').textContent = '❌ Vedle! Aktuální výhra z rizika propadla.';
        renderSlotGambleCard(slot.lastGambleCard);
        renderSlotGambleHistory(slot.gambleHistory || []);
        return;
    }

    panel.classList.remove('hidden');
    document.getElementById('slot-gamble-current').textContent = pending;
    document.getElementById('slot-gamble-next').textContent = pending * 2;
    document.getElementById('slot-collect-btn-amount').textContent = pending;
    document.getElementById('slot-double-btn-amount').textContent = pending * 2;

    const streakEl = document.getElementById('slot-gamble-streak');
    if ((slot.gambleStreak || 0) > 0) {
        streakEl.classList.remove('hidden');
        streakEl.textContent = `Série: ${slot.gambleStreak}×`;
    } else {
        streakEl.classList.add('hidden');
    }

    const mainActions = document.getElementById('slot-gamble-main-actions');
    const guessBtns = document.getElementById('slot-gamble-guess-buttons');
    mainActions.classList.remove('hidden');
    guessBtns.classList.remove('hidden');

    document.getElementById('slot-collect-btn').disabled = !isActivePlayer;
    document.getElementById('slot-double-btn').disabled = !isActivePlayer || Boolean(slot.gambleActive);
    document.getElementById('slot-guess-red-btn').disabled = !isActivePlayer;
    document.getElementById('slot-guess-black-btn').disabled = !isActivePlayer;

    if (slot.gambleActive) {
        stage.classList.remove('hidden');
        document.getElementById('slot-gamble-prompt').textContent = isActivePlayer
            ? 'Tipni barvu další karty (Červená / Černá):'
            : 'Hráč právě tipuje barvu karty v Riziku 2×...';
        renderSlotGambleCard(slot.lastGambleCard);
        renderSlotGambleHistory(slot.gambleHistory || []);
    } else {
        stage.classList.add('hidden');
    }
}

function renderSlotGambleCard(card) {
    const el = document.getElementById('slot-gamble-card');
    if (!el) return;
    if (!card) {
        el.className = 'w-20 h-28 rounded-xl bg-gradient-to-br from-violet-900 to-slate-900 border-2 border-amber-400/60 flex flex-col items-center justify-center shadow-xl select-none';
        el.innerHTML = '<span class="text-3xl">❓</span><span class="text-[10px] uppercase tracking-wider text-amber-300 font-bold mt-1">Karta</span>';
        return;
    }
    const isRed = card.color === 'red';
    el.className = `w-20 h-28 rounded-xl bg-slate-50 border-2 ${card.won ? 'border-emerald-400' : 'border-rose-500'} flex flex-col items-center justify-center shadow-xl select-none animate-card-flip`;
    el.innerHTML = `
        <span class="text-2xl font-black ${isRed ? 'text-rose-600' : 'text-slate-900'}">${escapeHtml(card.rank)}</span>
        <span class="text-3xl leading-none ${isRed ? 'text-rose-600' : 'text-slate-900'}">${card.suit}</span>
    `;
}

function renderSlotGambleHistory(history) {
    const box = document.getElementById('slot-gamble-history');
    if (!box) return;
    if (!history || history.length === 0) {
        box.innerHTML = '<span class="text-[11px] text-slate-600">—</span>';
        return;
    }
    box.innerHTML = history.slice(-6).map(c =>
        c === 'red'
            ? '<span class="w-4 h-4 rounded-full bg-rose-600 border border-rose-300 inline-block" title="Červená"></span>'
            : '<span class="w-4 h-4 rounded-full bg-slate-800 border border-slate-400 inline-block" title="Černá"></span>'
    ).join('');
}

function renderSlotControls() {
    const room = state.currentRoomData;
    if (!room || room.id !== 'table_automat' || !state.currentUser) return;
    const slot = room.slotState || createDefaultSlotState(room.bet || 2);
    const activePlayer = (room.players || [])[0] || null;
    const isActivePlayer = Boolean(activePlayer && activePlayer.uid === state.currentUser.uid);

    const bet = slot.bet || room.bet || 2;
    const mult = bet / 2;
    const hasLock = (slot.lockedReels || []).length === 2;
    const hasPendingWin = (slot.pendingWin || 0) > 0;
    const myCredits = state.userProfile?.credits || 0;

    document.getElementById('slot-multiplier-badge').textContent = `Sázka ${bet} 🪙 (${mult}×)`;

    const betBtnsBox = document.getElementById('slot-bet-buttons');
    const betLabel = document.getElementById('slot-bet-label');
    betLabel.textContent = hasLock
        ? `Sázka zamčena na ${bet} 🪙 pro dotočení 1 válce`
        : 'Výše sázky (min. 2 kredity)';

    betBtnsBox.innerHTML = SLOT_BETS.map(b => {
        const disabled = !isActivePlayer || state.isSlotAnimating || hasLock || hasPendingWin;
        const active = b === bet;
        return `
            <button type="button" onclick="changeSlotBet(${b})" ${disabled ? 'disabled' : ''}
                class="px-3 py-2 rounded-xl text-xs sm:text-sm font-extrabold border transition ${active
                    ? 'bg-amber-500/25 border-amber-400 text-amber-200 shadow'
                    : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500'} disabled:opacity-45 disabled:cursor-not-allowed">
                ${b} 🪙
            </button>
        `;
    }).join('');

    const unlockBtn = document.getElementById('slot-unlock-btn');
    if (isActivePlayer && hasLock && !state.isSlotAnimating && !hasPendingWin) {
        unlockBtn.classList.remove('hidden');
    } else {
        unlockBtn.classList.add('hidden');
    }

    const spinBtn = document.getElementById('slot-spin-btn');
    if (!isActivePlayer) {
        spinBtn.disabled = true;
        spinBtn.innerHTML = activePlayer ? '👀 Sleduješ hru' : '👆 Klikni nahoře na Hrát';
    } else if (hasPendingWin) {
        spinBtn.disabled = true;
        spinBtn.innerHTML = '⬆️ Vezmi nebo zdvoj výhru';
    } else if (myCredits < bet) {
        spinBtn.disabled = true;
        spinBtn.innerHTML = `🔒 Málo kreditů (${bet} 🪙)`;
    } else {
        spinBtn.disabled = state.isSlotAnimating;
        if (hasLock) {
            const sym = SLOT_SYMBOL_MAP[slot.lockSymbolId];
            spinBtn.innerHTML = `🔒 DOTOČIT 1 VÁLEC (${bet} 🪙)${sym ? `<span class="block text-[11px] font-bold opacity-80">Šance na 3× ${sym.name}</span>` : ''}`;
        } else {
            spinBtn.innerHTML = `🎰 ROZTOČIT (${bet} 🪙)`;
        }
    }
}

function renderSlotPaytable(bet, winLines = [], lockSymbolId = null) {
    const mult = (bet || 2) / 2;
    document.getElementById('slot-paytable-bet-tag').textContent = `sázka ${bet} 🪙 (${mult}×)`;
    const winSymbolIds = new Set(winLines.map(w => w.symbolId));

    const list = document.getElementById('slot-paytable-list');
    list.innerHTML = [...SLOT_SYMBOLS].reverse().map(sym => {
        const payout = Math.round(sym.baseWin * mult);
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
                    <span class="text-xs font-bold ${isWinner ? 'text-amber-200' : 'text-slate-200'}">3× ${sym.name}</span>
                </div>
                <span class="text-xs font-black ${isWinner ? 'text-amber-300' : 'text-amber-400/90'}">🪙 ${payout}</span>
            </div>
        `;
    }).join('');
}

export async function takeSlotSeat() {
    if (!state.currentUser || !state.userProfile || state.currentRoomId !== 'table_automat' || state.isActionLocked) return;
    if ((state.userProfile.credits || 0) < 2) {
        showToast("Ke hře na automatu potřebuješ alespoň 2 kredity.", "error");
        return;
    }
    state.isActionLocked = true;
    try {
        let gotSeat = false;
        await runTransaction(db, async (tx) => {
            const ref = roomDoc('table_automat');
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const room = snap.data();
            if ((room.players || []).length > 0) {
                gotSeat = false;
                return;
            }
            gotSeat = true;
            const spectators = (room.spectators || []).filter(s => s.uid !== state.currentUser.uid);
            const players = [{
                uid: state.currentUser.uid,
                nickname: state.userProfile.nickname,
                avatar: state.userProfile.avatar || '😎'
            }];
            const slot = room.slotState || createDefaultSlotState(room.bet || 2);
            const chat = [...(room.chat || []).slice(-39), {
                sender: 'Systém',
                text: `🎰 ${state.userProfile.nickname} si sedl k automatu a začíná hrát!`,
                time: Date.now(),
                system: true
            }];
            tx.update(ref, {
                players,
                spectators,
                hostUid: state.currentUser.uid,
                status: 'playing',
                slotState: {
                    ...slot,
                    grid: serializeSlotGrid(slot.grid),
                    lockedReels: [],
                    lockLineIndex: null,
                    lockSymbolId: null,
                    pendingWin: 0,
                    winLines: [],
                    gambleActive: false,
                    gambleStreak: 0,
                    lastGambleCard: null,
                    statusText: `${state.userProfile.nickname} převzal automat. Hodně štěstí!`,
                    updatedAt: Date.now()
                },
                chat
            });
        });

        if (gotSeat) {
            showToast("Sedíš u automatu! Můžeš roztočit válce.", "success");
        } else {
            showToast("Někdo byl rychlejší a obsadil automat těsně před tebou!", "info");
        }
    } catch (err) {
        console.error("Chyba obsazení automatu:", err);
        showToast("Nepodařilo se obsadit automat.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.takeSlotSeat = takeSlotSeat;

export async function stepDownFromSlot() {
    if (!state.currentUser || !state.userProfile || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;
    const room = state.currentRoomData;
    if (!(room.players || []).some(p => p.uid === state.currentUser.uid)) return;

    state.isActionLocked = true;
    try {
        const slot = room.slotState || createDefaultSlotState(room.bet || 2);
        const uncollected = slot.pendingWin || 0;
        let nextTotalOut = room.totalOut || 0;

        if (uncollected > 0) {
            const uData = await readUser(state.currentUser.uid);
            if (uData) {
                await writeUserUpdate(state.currentUser.uid, {
                    credits: (uData.credits || 0) + uncollected,
                    wins: (uData.wins || 0) + 1
                });
            }
            nextTotalOut += uncollected;
            showToast(`Nevyzvednutá výhra +${uncollected} 🪙 byla připsána na tvůj účet.`, "gold");
        }

        const spectators = (room.spectators || []).filter(s => s.uid !== state.currentUser.uid);
        spectators.push({
            uid: state.currentUser.uid,
            nickname: state.userProfile.nickname,
            avatar: state.userProfile.avatar || '😎'
        });
        const chat = [...(room.chat || []).slice(-39), {
            sender: 'Systém',
            text: `${state.userProfile.nickname} se přesunul do publika. Automat je volný!`,
            time: Date.now(),
            system: true
        }];

        await writeRoomUpdate('table_automat', {
            players: [],
            spectators,
            hostUid: null,
            status: 'waiting',
            totalOut: nextTotalOut,
            slotState: {
                ...slot,
                grid: serializeSlotGrid(slot.grid),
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
    } catch (err) {
        console.error("Chyba přesunu do publika:", err);
        showToast("Nepodařilo se přesunout do publika.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.stepDownFromSlot = stepDownFromSlot;

export async function changeSlotBet(newBet) {
    if (!state.currentUser || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;
    const room = state.currentRoomData;
    if (!(room.players || []).some(p => p.uid === state.currentUser.uid)) return;
    const slot = room.slotState || createDefaultSlotState(2);
    if ((slot.lockedReels || []).length === 2 || (slot.pendingWin || 0) > 0) return;

    state.isActionLocked = true;
    try {
        await writeRoomUpdate('table_automat', {
            bet: Number(newBet),
            slotState: {
                ...slot,
                grid: serializeSlotGrid(slot.grid),
                bet: Number(newBet),
                updatedAt: Date.now()
            }
        });
    } catch (err) {
        console.error("Chyba změny sázky automatu:", err);
    } finally {
        state.isActionLocked = false;
    }
}
window.changeSlotBet = changeSlotBet;

export async function unlockSlotReels() {
    if (!state.currentUser || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;
    const room = state.currentRoomData;
    if (!(room.players || []).some(p => p.uid === state.currentUser.uid)) return;
    const slot = room.slotState || createDefaultSlotState(2);

    state.isActionLocked = true;
    try {
        await writeRoomUpdate('table_automat', {
            slotState: {
                ...slot,
                grid: serializeSlotGrid(slot.grid),
                lockedReels: [],
                lockLineIndex: null,
                lockSymbolId: null,
                statusText: 'Válce odemčeny — další otočení roztočí všechny 3 válce.',
                updatedAt: Date.now()
            }
        });
    } catch (err) {
        console.error("Chyba odemčení válců:", err);
    } finally {
        state.isActionLocked = false;
    }
}
window.unlockSlotReels = unlockSlotReels;

export async function spinSlot() {
    if (!state.currentUser || !state.userProfile || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;
    const room = state.currentRoomData;
    if (!(room.players || []).some(p => p.uid === state.currentUser.uid)) return;

    const slot = room.slotState || createDefaultSlotState(room.bet || 2);
    if ((slot.pendingWin || 0) > 0) {
        showToast("Nejprve si vyzvedni nebo zdvojnásob aktuální výhru.", "info");
        return;
    }

    const bet = slot.bet || room.bet || 2;
    state.isActionLocked = true;
    try {
        const freshUser = await readUser(state.currentUser.uid);
        const currentCredits = freshUser?.credits || 0;
        if (currentCredits < bet) {
            showToast(`Nemáš dost kreditů (${bet} 🪙) na otočení.`, "error");
            return;
        }

        await writeUserUpdate(state.currentUser.uid, {
            credits: currentCredits - bet,
            gamesPlayed: (freshUser.gamesPlayed || 0) + 1
        });

        const rtpPercent = Number(room.rtpPercent) || 80;
        const prevLocked = Array.isArray(slot.lockedReels) && slot.lockedReels.length === 2 ? slot.lockedReels : [];
        const currentGrid = deserializeSlotGrid(slot.grid);

        const outcome = prevLocked.length === 2
            ? generateStatelessRespin(currentGrid, prevLocked, slot.lockLineIndex, slot.lockSymbolId, rtpPercent, bet)
            : generateStatelessNormalSpin(rtpPercent, bet);

        const nextLocked = outcome.lockInfo ? outcome.lockInfo.lockedReels : [];
        const nextLockLine = outcome.lockInfo ? outcome.lockInfo.lineIndex : null;
        const nextLockSym = outcome.lockInfo ? outcome.lockInfo.symbolId : null;

        let statusText;
        if (outcome.totalWin > 0) {
            const winNames = outcome.winLines.map(w => `3× ${SLOT_SYMBOL_MAP[w.symbolId]?.name || ''}`).join(', ');
            statusText = `🎉 VÝHRA ${outcome.totalWin} 🪙 (${winNames})! Vezmi výhru nebo ji zdvojnásob!`;
        } else if (nextLocked.length === 2) {
            const lockSymObj = SLOT_SYMBOL_MAP[nextLockSym];
            const potentialWin = Math.round((lockSymObj?.baseWin || 5) * (bet / 2));
            statusText = `🔒 2× ${lockSymObj?.name || ''}! Dva válce se zamkly — dotoč 1 válec o ${potentialWin} 🪙 za ${bet} 🪙!`;
        } else {
            statusText = prevLocked.length === 2
                ? 'Těsně vedle! Válce se uvolnily — zkus štěstí znovu.'
                : 'Tentokrát bez výhry. Zkus další otočení!';
        }

        await writeRoomUpdate('table_automat', {
            bet,
            totalIn: (room.totalIn || 0) + bet,
            slotState: {
                spinId: (slot.spinId || 0) + 1,
                grid: serializeSlotGrid(outcome.grid),
                lockedReels: nextLocked,
                lockLineIndex: nextLockLine,
                lockSymbolId: nextLockSym,
                lastSpinLockedReels: prevLocked,
                bet,
                pendingWin: outcome.totalWin,
                winLines: outcome.winLines,
                gambleActive: false,
                gambleStreak: 0,
                gambleHistory: slot.gambleHistory || [],
                lastGambleCard: null,
                statusText,
                updatedAt: Date.now()
            }
        });
    } catch (err) {
        console.error("Chyba otočení automatu:", err);
        showToast("Nepodařilo se roztočit automat.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.spinSlot = spinSlot;

export async function collectSlotWin() {
    if (!state.currentUser || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;
    const room = state.currentRoomData;
    if (!(room.players || []).some(p => p.uid === state.currentUser.uid)) return;

    const slot = room.slotState || createDefaultSlotState(2);
    const winAmount = slot.pendingWin || 0;
    if (winAmount <= 0) return;

    state.isActionLocked = true;
    try {
        const freshUser = await readUser(state.currentUser.uid);
        if (freshUser) {
            await writeUserUpdate(state.currentUser.uid, {
                credits: (freshUser.credits || 0) + winAmount,
                wins: (freshUser.wins || 0) + 1
            });
        }

        const chat = [...(room.chat || []).slice(-38), {
            sender: 'Systém',
            text: `💰 ${state.userProfile.nickname} si připsal výhru ${winAmount} 🪙 z automatu!`,
            time: Date.now(),
            system: true
        }];

        await writeRoomUpdate('table_automat', {
            totalOut: (room.totalOut || 0) + winAmount,
            slotState: {
                ...slot,
                grid: serializeSlotGrid(slot.grid),
                pendingWin: 0,
                winLines: [],
                gambleActive: false,
                gambleStreak: 0,
                lastGambleCard: null,
                statusText: `💰 Připsáno +${winAmount} 🪙 na účet! Připraveno na další otočení.`,
                updatedAt: Date.now()
            },
            chat
        });
        playSlotTone(880, 0.14, 'sine', 0.08);
        showToast(`💰 Připsáno +${winAmount} kreditů!`, "gold");
    } catch (err) {
        console.error("Chyba připsání výhry:", err);
        showToast("Nepodařilo se připsat výhru.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.collectSlotWin = collectSlotWin;

export async function activateSlotGamble() {
    if (!state.currentUser || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;
    const room = state.currentRoomData;
    if (!(room.players || []).some(p => p.uid === state.currentUser.uid)) return;
    const slot = room.slotState || createDefaultSlotState(2);
    if ((slot.pendingWin || 0) <= 0) return;

    state.isActionLocked = true;
    try {
        await writeRoomUpdate('table_automat', {
            slotState: {
                ...slot,
                grid: serializeSlotGrid(slot.grid),
                gambleActive: true,
                lastGambleCard: null,
                statusText: `🃏 RIZIKO 2×! ${state.userProfile.nickname} tipuje barvu karty o ${slot.pendingWin * 2} 🪙!`,
                updatedAt: Date.now()
            }
        });
    } catch (err) {
        console.error("Chyba spuštění rizika:", err);
    } finally {
        state.isActionLocked = false;
    }
}
window.activateSlotGamble = activateSlotGamble;

export async function guessSlotGamble(choice) {
    if (!state.currentUser || state.currentRoomId !== 'table_automat' || !state.currentRoomData || state.isActionLocked || state.isSlotAnimating) return;
    const room = state.currentRoomData;
    if (!(room.players || []).some(p => p.uid === state.currentUser.uid)) return;
    const slot = room.slotState || createDefaultSlotState(2);
    const pending = slot.pendingWin || 0;
    if (pending <= 0 || !slot.gambleActive) return;

    state.isActionLocked = true;
    try {
        const redCards = [{ suit: '♥', color: 'red' }, { suit: '♦', color: 'red' }];
        const blackCards = [{ suit: '♠', color: 'black' }, { suit: '♣', color: 'black' }];
        const ranks = ['7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
        const isRedDraw = Math.random() < 0.5;
        const suitPick = isRedDraw
            ? redCards[Math.floor(Math.random() * 2)]
            : blackCards[Math.floor(Math.random() * 2)];
        const rank = ranks[Math.floor(Math.random() * ranks.length)];

        const won = suitPick.color === choice;
        const nextHistory = [...(slot.gambleHistory || []).slice(-5), suitPick.color];
        const cardObj = { suit: suitPick.suit, color: suitPick.color, rank, won };

        if (won) {
            const doubled = pending * 2;
            playSlotWinFanfare(false);
            await writeRoomUpdate('table_automat', {
                slotState: {
                    ...slot,
                    grid: serializeSlotGrid(slot.grid),
                    pendingWin: doubled,
                    gambleActive: true,
                    gambleStreak: (slot.gambleStreak || 0) + 1,
                    gambleHistory: nextHistory,
                    lastGambleCard: cardObj,
                    statusText: `🔥 TREFIL! Výhra zdvojnásobena na ${doubled} 🪙! Můžeš vzít nebo zdvojit znovu!`,
                    updatedAt: Date.now()
                }
            });
        } else {
            playSlotTone(180, 0.22, 'sawtooth', 0.06);
            const chat = [...(room.chat || []).slice(-38), {
                sender: 'Systém',
                text: `💥 ${state.userProfile.nickname} v Riziku 2× neuhodl barvu a přišel o ${pending} 🪙.`,
                time: Date.now(),
                system: true
            }];
            await writeRoomUpdate('table_automat', {
                slotState: {
                    ...slot,
                    grid: serializeSlotGrid(slot.grid),
                    pendingWin: 0,
                    winLines: [],
                    gambleActive: false,
                    gambleStreak: 0,
                    gambleHistory: nextHistory,
                    lastGambleCard: cardObj,
                    statusText: `❌ Vedle! Padla ${isRedDraw ? 'Červená' : 'Černá'} — výhra ${pending} 🪙 propadla.`,
                    updatedAt: Date.now()
                },
                chat
            });
        }
    } catch (err) {
        console.error("Chyba tipu v riziku:", err);
        showToast("Nepodařilo se vyhodnotit tip.", "error");
    } finally {
        state.isActionLocked = false;
    }
}
window.guessSlotGamble = guessSlotGamble;
