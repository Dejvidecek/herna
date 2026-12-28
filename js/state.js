export const state = {
    currentUser: null,
    userProfile: null,
    hasLoadedProfileOnce: false,
    isAdmin: false,
    adminUids: new Set(),
    allUsersMap: {},
    currentRoomId: null,
    currentRoomData: null,
    unsubscribeRoom: null,
    unsubscribeUsers: null,
    unsubscribeRooms: null,
    unsubscribeAdmins: null,
    selectedAvatar: '😊',
    profileSelectedAvatar: '😊',
    isActionLocked: false,
    pendingLeavePromise: null,
    fixedTablesMap: {},
    countdownInterval: null,
    adminActiveTab: 'users',
    pendingAdminConfirmHandler: null,

    // Duely / presence
    pendingDuelTargetUid: null,
    unsubscribeDuels: null,

    // Stav animace a zvuku Výherního automatu
    slotSoundEnabled: true,
    slotAudioCtx: null,
    isSlotAnimating: false,
    lastRenderedSlotSpinId: null,
    lastRenderedGambleSeq: null,
    slotLostCardUntil: 0,
    slotLostCardTimer: null,
    slotAnimTimers: []
};

export const AVATARS = ['😊'];

// Pravidla Farkle (původně Souboj kostek)
export const FARKLE_BETS = [2, 5, 10, 20];
export const FARKLE_TARGET = 4000;

export function normalizeFarkleBet(bet) {
    const num = Number(bet);
    return FARKLE_BETS.includes(num) ? num : 2;
}

// Pořadí hodnot v českém Macháčkovi od nejnižší (31) po nejvyšší (21 = Macháček)
export const MACHACEK_ORDER = [
    31, 32,
    41, 42, 43,
    51, 52, 53, 54,
    61, 62, 63, 64, 65,
    11, 22, 33, 44, 55, 66,
    21
];

export const FIXED_TABLES_CONFIG = [
    {
        id: 'table_kostky',
        name: 'Farkle',
        gameType: 'kostky',
        icon: '🎲',
        desc: '6 kostek do 4000 bodů — 1/5, postupky, trojice i horké kostky. Každý sází za své (boční banky).',
        defaultBet: 2,
        accent: 'emerald'
    },
    {
        id: 'table_machacek',
        name: 'Macháček',
        gameType: 'machacek',
        icon: '🃏',
        desc: 'Klasická česká blafovací hra se 2 kostkami na vyřazování.',
        defaultBet: 2,
        accent: 'amber'
    },
    {
        id: 'table_automat',
        name: 'Výherní automat',
        gameType: 'automat',
        icon: '🎰',
        desc: '3 válce, 5 linií, zamčení 2 válců a Riziko 2×. Hraje 1 hráč, ostatní sledují živě!',
        defaultBet: 2,
        accent: 'violet'
    }
];

export const SLOT_BETS = [2, 5];

export const SLOT_SYMBOLS = [
    { id: 'cherry', name: 'Třešně',    icon: '🍒',       baseWin: 5,   win5: 10,   rtpShare: 0.24, fillerWeight: 24 },
    { id: 'lemon',  name: 'Citrony',   icon: '🍋',       baseWin: 10,  win5: 20,   rtpShare: 0.19, fillerWeight: 20 },
    { id: 'orange', name: 'Pomeranče', icon: '🍊',       baseWin: 20,  win5: 40,   rtpShare: 0.15, fillerWeight: 16 },
    { id: 'plum',   name: 'Švestky',   icon: 'PLUM_SVG', baseWin: 30,  win5: 60,   rtpShare: 0.11, fillerWeight: 13 },
    { id: 'bell',   name: 'Zvonky',    icon: '🔔',       baseWin: 40,  win5: 80,   rtpShare: 0.09, fillerWeight: 10 },
    { id: 'grape',  name: 'Hrozny',    icon: '🍇',       baseWin: 50,  win5: 100,  rtpShare: 0.07, fillerWeight: 8  },
    { id: 'seven',  name: 'Sedmičky',  icon: '7️⃣',       baseWin: 80,  win5: 160,  rtpShare: 0.06, fillerWeight: 5  },
    { id: 'melon',  name: 'Melouny',   icon: '🍉',       baseWin: 150, win5: 300,  rtpShare: 0.05, fillerWeight: 3  },
    { id: 'star',   name: 'Hvězdy',    icon: '⭐',       baseWin: 500, win5: 1000, rtpShare: 0.04, fillerWeight: 1  }
];

export const SLOT_SYMBOL_MAP = Object.fromEntries(SLOT_SYMBOLS.map(s => [s.id, s]));

export function normalizeSlotBet(bet) {
    return Number(bet) === 5 ? 5 : 2;
}

export function getSlotSymbolPayout(symbolId, bet = 2) {
    const safeBet = normalizeSlotBet(bet);
    const sym = Object.prototype.hasOwnProperty.call(SLOT_SYMBOL_MAP, symbolId)
        ? SLOT_SYMBOL_MAP[symbolId]
        : null;
    if (!sym) return safeBet === 5 ? 10 : 5;
    return safeBet === 5 ? sym.win5 : sym.baseWin;
}

// 5 linií: [válec, řádek] — 3 rovně + 2 šikmo
export const SLOT_PAYLINES = [
    { index: 0, name: 'Horní řada',   cells: [[0, 0], [1, 0], [2, 0]], color: '#fbbf24' },
    { index: 1, name: 'Střední řada', cells: [[0, 1], [1, 1], [2, 1]], color: '#34d399' },
    { index: 2, name: 'Spodní řada',  cells: [[0, 2], [1, 2], [2, 2]], color: '#60a5fa' },
    { index: 3, name: 'Šikmo ↘',      cells: [[0, 0], [1, 1], [2, 2]], color: '#f472b6' },
    { index: 4, name: 'Šikmo ↗',      cells: [[0, 2], [1, 1], [2, 0]], color: '#c084fc' }
];

export const DEFAULT_SLOT_GRID = [
    ['cherry', 'seven', 'lemon'],
    ['orange', 'star', 'plum'],
    ['bell', 'seven', 'grape']
];

function isValidSlotGridColumn(col) {
    return Array.isArray(col)
        && col.length === 3
        && col.every(id => typeof id === 'string' && Object.prototype.hasOwnProperty.call(SLOT_SYMBOL_MAP, id));
}

// Převede 3×3 pole válců na objekt kompatibilní s Firestore (bez vnořených polí)
export function serializeSlotGrid(grid) {
    const safe = deserializeSlotGrid(grid);
    return {
        col0: [...safe[0]],
        col1: [...safe[1]],
        col2: [...safe[2]]
    };
}

// Převede mřížku z Firestore (objekt col0/col1/col2) zpět na 3×3 pole pro herní logiku
export function deserializeSlotGrid(rawGrid) {
    if (Array.isArray(rawGrid) && rawGrid.length === 3 && rawGrid.every(isValidSlotGridColumn)) {
        return rawGrid.map(col => [...col]);
    }
    if (rawGrid && typeof rawGrid === 'object') {
        const c0 = rawGrid.col0 ?? rawGrid[0];
        const c1 = rawGrid.col1 ?? rawGrid[1];
        const c2 = rawGrid.col2 ?? rawGrid[2];
        if (isValidSlotGridColumn(c0) && isValidSlotGridColumn(c1) && isValidSlotGridColumn(c2)) {
            return [[...c0], [...c1], [...c2]];
        }
    }
    return DEFAULT_SLOT_GRID.map(col => [...col]);
}

export function createDefaultSlotState(bet = 2) {
    return {
        spinId: 0,
        gambleSeq: 0,
        grid: serializeSlotGrid(DEFAULT_SLOT_GRID),
        lockedReels: [],
        lockLineIndex: null,
        lockSymbolId: null,
        lastSpinLockedReels: [],
        bet: normalizeSlotBet(bet),
        pendingWin: 0,
        winLines: [],
        gambleActive: false,
        gambleStreak: 0,
        gambleHistory: [],
        lastGambleCard: null,
        statusText: 'Automat je volný — sedni si a roztoč válce!',
        updatedAt: Date.now()
    };
}

export function createDefaultTableData(cfg) {
    if (cfg.gameType === 'automat') {
        const safeBet = normalizeSlotBet(cfg.defaultBet);
        return {
            name: cfg.name,
            gameType: 'automat',
            bet: safeBet,
            rtpPercent: 80,
            totalIn: 0,
            totalOut: 0,
            hostUid: null,
            status: 'waiting',
            pot: 0,
            players: [],
            spectators: [],
            gameState: null,
            slotState: createDefaultSlotState(safeBet),
            chat: [{
                sender: 'Systém',
                text: 'Vítejte u Výherního automatu! Hrát může vždy 1 hráč, ostatní mohou sledovat živě.',
                time: Date.now(),
                system: true
            }],
            createdAt: Date.now()
        };
    }
    const base = {
        name: cfg.name,
        gameType: cfg.gameType,
        bet: cfg.gameType === 'kostky' ? normalizeFarkleBet(cfg.defaultBet) : cfg.defaultBet,
        hostUid: null,
        status: 'waiting',
        pot: 0,
        players: [],
        spectators: [],
        gameState: null,
        chat: [{
            sender: 'Systém',
            text: `Vítejte u stálého stolu hry ${cfg.name}!`,
            time: Date.now(),
            system: true
        }],
        createdAt: Date.now()
    };
    if (cfg.gameType === 'kostky') {
        base.playerBets = {};
        base.readyUids = [];
    }
    return base;
}