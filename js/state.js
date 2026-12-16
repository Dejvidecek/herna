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
    selectedAvatar: '😎',
    profileSelectedAvatar: '😎',
    isActionLocked: false,
    fixedTablesMap: {},
    countdownInterval: null,
    adminActiveTab: 'users',
    pendingAdminConfirmHandler: null,

    // Stav animace a zvuku Výherního automatu
    slotSoundEnabled: true,
    slotAudioCtx: null,
    isSlotAnimating: false,
    lastRenderedSlotSpinId: null,
    slotAnimTimers: []
};

export const AVATARS = ['😎', '🤠', '🦊', '🦁', '🐼', '🐸', '🤖', '👻', '🧙', '🧛', '🥷', '👑'];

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
        name: 'Souboj kostek',
        gameType: 'kostky',
        icon: '🎲',
        desc: 'Hoď 3 kostkami, nejvyšší součet bere celý bank.',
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

export const SLOT_BETS = [2, 4, 10, 20, 50];

export const SLOT_SYMBOLS = [
    { id: 'cherry', name: 'Třešně',    icon: '🍒',       baseWin: 5,   rtpShare: 0.24, fillerWeight: 24 },
    { id: 'lemon',  name: 'Citrony',   icon: '🍋',       baseWin: 10,  rtpShare: 0.19, fillerWeight: 20 },
    { id: 'orange', name: 'Pomeranče', icon: '🍊',       baseWin: 20,  rtpShare: 0.15, fillerWeight: 16 },
    { id: 'plum',   name: 'Švestky',   icon: 'PLUM_SVG', baseWin: 30,  rtpShare: 0.11, fillerWeight: 13 },
    { id: 'bell',   name: 'Zvonky',    icon: '🔔',       baseWin: 40,  rtpShare: 0.09, fillerWeight: 10 },
    { id: 'grape',  name: 'Hrozny',    icon: '🍇',       baseWin: 50,  rtpShare: 0.07, fillerWeight: 8  },
    { id: 'seven',  name: 'Sedmičky',  icon: '7️⃣',       baseWin: 80,  rtpShare: 0.06, fillerWeight: 5  },
    { id: 'melon',  name: 'Melouny',   icon: '🍉',       baseWin: 150, rtpShare: 0.05, fillerWeight: 3  },
    { id: 'star',   name: 'Hvězdy',    icon: '⭐',       baseWin: 500, rtpShare: 0.04, fillerWeight: 1  }
];

export const SLOT_SYMBOL_MAP = Object.fromEntries(SLOT_SYMBOLS.map(s => [s.id, s]));

// 5 linií: [válec, řádek] — 3 rovně + 2 šikmo
export const SLOT_PAYLINES = [
    { index: 0, name: 'Horní řada',   cells: [[0, 0], [1, 0], [2, 0]], color: '#fbbf24' },
    { index: 1, name: 'Střední řada', cells: [[0, 1], [1, 1], [2, 1]], color: '#34d399' },
    { index: 2, name: 'Spodní řada',  cells: [[0, 2], [1, 2], [2, 2]], color: '#60a5fa' },
    { index: 3, name: 'Šikmo ↘',      cells: [[0, 0], [1, 1], [2, 2]], color: '#f472b6' },
    { index: 4, name: 'Šikmo ↗',      cells: [[0, 2], [1, 1], [2, 0]], color: '#c084fc' }
];

export function createDefaultSlotState(bet = 2) {
    return {
        spinId: 0,
        grid: [
            ['cherry', 'seven', 'lemon'],
            ['orange', 'star', 'plum'],
            ['bell', 'seven', 'grape']
        ],
        lockedReels: [],
        lockLineIndex: null,
        lockSymbolId: null,
        lastSpinLockedReels: [],
        bet,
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
        return {
            name: cfg.name,
            gameType: 'automat',
            bet: cfg.defaultBet,
            rtpPercent: 80,
            totalIn: 0,
            totalOut: 0,
            hostUid: null,
            status: 'waiting',
            pot: 0,
            players: [],
            spectators: [],
            gameState: null,
            slotState: createDefaultSlotState(cfg.defaultBet),
            chat: [{
                sender: 'Systém',
                text: 'Vítejte u Výherního automatu! Hrát může vždy 1 hráč, ostatní mohou sledovat živě.',
                time: Date.now(),
                system: true
            }],
            createdAt: Date.now()
        };
    }
    return {
        name: cfg.name,
        gameType: cfg.gameType,
        bet: cfg.defaultBet,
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
}
