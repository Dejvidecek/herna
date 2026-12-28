// Katalog Daily Shopu, customizací (složky podle her) a denních/týdenních výzev

export function getLocalDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export function getPreviousDateKey(dateKey) {
    const [y, m, d] = String(dateKey || '').split('-').map(Number);
    if (!y || !m || !d) return '';
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() - 1);
    return getLocalDateKey(dt);
}

// ISO týden (pondělí = začátek týdne)
export function getWeekKey(date = new Date()) {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function getMsUntilNextMidnight() {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    return Math.max(0, next.getTime() - now.getTime());
}

// Deterministický generátor pro denní rotaci obchodu
function hashSeed(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function pickSeeded(arr, count, rng) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, Math.min(count, copy.length));
}

export const RARITY_META = {
    common: { label: 'Běžné', cls: 'bg-slate-700/70 text-slate-200 border-slate-500/40' },
    rare: { label: 'Vzácné', cls: 'bg-sky-900/70 text-sky-200 border-sky-400/50' },
    epic: { label: 'Epické', cls: 'bg-violet-900/70 text-violet-200 border-violet-400/60' },
    legendary: { label: 'Legendární', cls: 'bg-amber-900/70 text-amber-200 border-amber-400/70' }
};

export const SHOP_CATEGORIES = {
    avatar: { label: 'Avatar', icon: '😎', scope: 'general' },
    nameplateBg: { label: 'Pozadí jmenovky', icon: '🪪', scope: 'general' },
    nameColor: { label: 'Barva jména', icon: '🎨', scope: 'general' },
    diceSkin: { label: 'Skiny kostek', icon: '🎲', scope: 'dice' },
    cardSkin: { label: 'Podoba karet', icon: '🃏', scope: 'karty' },
    frameSkin: { label: 'Rámeček automatu', icon: '🎰', scope: 'automat' }
};

export const GAME_CUSTOMIZATION_FOLDERS = [
    { key: 'general', name: 'Jmenovka a profil', icon: '🪪', desc: 'Avatar, pozadí jmenovky a barva jména viditelné u všech stolů i v žebříčku.' },
    { key: 'kostky', name: 'Farkle', icon: '🎲', desc: 'Vzhled kostek při hodu ve Farkle — uvidí je i všichni ostatní hráči u stolu.' },
    { key: 'machacek', name: 'Macháček', icon: '🎲', desc: 'Vzhled kostek v Macháčkovi — při odhalení je uvidí i ostatní hráči.' },
    { key: 'karty', name: 'Karetní hry', icon: '🃏', desc: 'Rub a motiv karet připravený pro nadcházející karetní hry.' },
    { key: 'automat', name: 'Výherní automat', icon: '🎰', desc: 'Styl podsvícení a rámečku válců, když sedíš u automatu.' }
];

export const DEFAULT_CUSTOMIZATION = {
    avatar: 'avatar_default',
    nameplateBg: 'bg_default',
    nameColor: 'color_default',
    games: {
        kostky: { diceSkin: 'dice_classic' },
        machacek: { diceSkin: 'dice_classic' },
        karty: { cardSkin: 'card_classic' },
        automat: { frameSkin: 'frame_classic' }
    }
};

export const SHOP_ITEMS = [
    // --- Avatary (výchozí je pouze jeden; ostatní jen z Daily Shopu) ---
    { id: 'avatar_default', category: 'avatar', rarity: 'common', price: 0, name: 'Výchozí', desc: 'Základní smajlík.', emoji: '😊' },
    { id: 'avatar_cool', category: 'avatar', rarity: 'common', price: 25, name: 'Cool', desc: 'Klasický cool.', emoji: '😎' },
    { id: 'avatar_cowboy', category: 'avatar', rarity: 'common', price: 25, name: 'Kovboj', desc: 'Westernový.', emoji: '🤠' },
    { id: 'avatar_fox', category: 'avatar', rarity: 'common', price: 30, name: 'Liška', desc: 'Chytrá liška.', emoji: '🦊' },
    { id: 'avatar_lion', category: 'avatar', rarity: 'common', price: 30, name: 'Lev', desc: 'Král zvířat.', emoji: '🦁' },
    { id: 'avatar_panda', category: 'avatar', rarity: 'common', price: 20, name: 'Panda', desc: 'Roztomilá panda.', emoji: '🐼' },
    { id: 'avatar_frog', category: 'avatar', rarity: 'common', price: 20, name: 'Žába', desc: 'Žabák.', emoji: '🐸' },
    { id: 'avatar_robot', category: 'avatar', rarity: 'rare', price: 50, name: 'Robot', desc: 'Futuristický robot.', emoji: '🤖' },
    { id: 'avatar_ghost', category: 'avatar', rarity: 'rare', price: 50, name: 'Duch', desc: 'Strašidelný.', emoji: '👻' },
    { id: 'avatar_wizard', category: 'avatar', rarity: 'epic', price: 90, name: 'Čaroděj', desc: 'Mocný mág.', emoji: '🧙' },
    { id: 'avatar_vampire', category: 'avatar', rarity: 'epic', price: 90, name: 'Upír', desc: 'Temný upír.', emoji: '🧛' },
    { id: 'avatar_ninja', category: 'avatar', rarity: 'rare', price: 70, name: 'Ninja', desc: 'Tichý zabiják.', emoji: '🥷' },
    { id: 'avatar_crown', category: 'avatar', rarity: 'legendary', price: 160, name: 'Koruna', desc: 'Královská.', emoji: '👑' },
    { id: 'avatar_star', category: 'avatar', rarity: 'rare', price: 60, name: 'Hvězda', desc: 'Zářící hvězda.', emoji: '⭐' },
    { id: 'avatar_fire', category: 'avatar', rarity: 'epic', price: 100, name: 'Oheň', desc: 'Plamenný.', emoji: '🔥' },
    { id: 'avatar_diamond', category: 'avatar', rarity: 'legendary', price: 180, name: 'Diamant', desc: 'Drahocenný.', emoji: '💎' },
    { id: 'avatar_rocket', category: 'avatar', rarity: 'rare', price: 55, name: 'Raketa', desc: 'Rychlá raketa.', emoji: '🚀' },
    { id: 'avatar_cat', category: 'avatar', rarity: 'common', price: 20, name: 'Kočka', desc: 'Hbitá kočka.', emoji: '🐱' },
    { id: 'avatar_wolf', category: 'avatar', rarity: 'common', price: 25, name: 'Vlk', desc: 'Samotářský vlk.', emoji: '🐺' },
    { id: 'avatar_owl', category: 'avatar', rarity: 'common', price: 25, name: 'Sova', desc: 'Moudrá sova.', emoji: '🦉' },
    { id: 'avatar_tiger', category: 'avatar', rarity: 'rare', price: 55, name: 'Tygr', desc: 'Divoký tygr.', emoji: '🐯' },
    { id: 'avatar_alien', category: 'avatar', rarity: 'rare', price: 60, name: 'Mimozemšťan', desc: 'Návštěvník z vesmíru.', emoji: '👽' },
    { id: 'avatar_pirate', category: 'avatar', rarity: 'rare', price: 65, name: 'Pirát', desc: 'Lovec pokladů.', emoji: '🏴‍☠️' },
    { id: 'avatar_skull', category: 'avatar', rarity: 'rare', price: 65, name: 'Lebka', desc: 'Temná lebka.', emoji: '💀' },
    { id: 'avatar_devil', category: 'avatar', rarity: 'epic', price: 95, name: 'Ďábel', desc: 'Nezbedný ďábel.', emoji: '😈' },
    { id: 'avatar_lightning', category: 'avatar', rarity: 'epic', price: 100, name: 'Blesk', desc: 'Elektrický výboj.', emoji: '⚡' },
    { id: 'avatar_dragon', category: 'avatar', rarity: 'epic', price: 110, name: 'Drak', desc: 'Legendární drak.', emoji: '🐉' },
    { id: 'avatar_unicorn', category: 'avatar', rarity: 'legendary', price: 190, name: 'Jednorožec', desc: 'Mýtický jednorožec.', emoji: '🦄' },
    { id: 'avatar_phoenix', category: 'avatar', rarity: 'legendary', price: 210, name: 'Fénix', desc: 'Ohnivý pták.', emoji: '🦅' },

    // --- Pozadí jmenovky ---
    { id: 'bg_default', category: 'nameplateBg', rarity: 'common', price: 0, name: 'Klasické', desc: 'Výchozí tmavé pozadí.', bgStyle: 'background:linear-gradient(135deg,#1e293b,#0f172a);border-color:rgba(100,116,139,.5);' },
    { id: 'bg_emerald', category: 'nameplateBg', rarity: 'common', price: 40, name: 'Smaragd', desc: 'Zelený gradient.', bgStyle: 'background:linear-gradient(135deg,#064e3b,#022c22);border-color:rgba(52,211,153,.45);' },
    { id: 'bg_ruby', category: 'nameplateBg', rarity: 'rare', price: 80, name: 'Rubín', desc: 'Červený žár.', bgStyle: 'background:linear-gradient(135deg,#7f1d1d,#450a0a);border-color:rgba(248,113,113,.5);' },
    { id: 'bg_sapphire', category: 'nameplateBg', rarity: 'rare', price: 80, name: 'Safír', desc: 'Modrá hloubka.', bgStyle: 'background:linear-gradient(135deg,#1e3a8a,#0c1a4a);border-color:rgba(96,165,250,.5);' },
    { id: 'bg_gold', category: 'nameplateBg', rarity: 'epic', price: 150, name: 'Zlato', desc: 'Zlatý lesk.', bgStyle: 'background:linear-gradient(135deg,#78350f,#422006);border-color:rgba(251,191,36,.55);' },
    { id: 'bg_neon', category: 'nameplateBg', rarity: 'legendary', price: 250, name: 'Neon', desc: 'Růžovo-fialový neon.', bgStyle: 'background:linear-gradient(135deg,#4a044e,#1e1b4b);border-color:rgba(232,121,249,.6);box-shadow:0 0 12px rgba(232,121,249,.25);' },
    { id: 'bg_midnight', category: 'nameplateBg', rarity: 'epic', price: 140, name: 'Půlnoc', desc: 'Tmavě fialová noc.', bgStyle: 'background:linear-gradient(135deg,#312e81,#0f0a2e);border-color:rgba(129,140,248,.5);' },
    { id: 'bg_forest', category: 'nameplateBg', rarity: 'common', price: 35, name: 'Les', desc: 'Temný les.', bgStyle: 'background:linear-gradient(135deg,#14532d,#052e16);border-color:rgba(74,222,128,.4);' },
    { id: 'bg_steel', category: 'nameplateBg', rarity: 'common', price: 35, name: 'Ocel', desc: 'Chladná modrošedá ocel.', bgStyle: 'background:linear-gradient(135deg,#334155,#1e293b);border-color:rgba(148,163,184,.5);' },
    { id: 'bg_ocean', category: 'nameplateBg', rarity: 'rare', price: 75, name: 'Oceán', desc: 'Hluboké mořské vlny.', bgStyle: 'background:linear-gradient(135deg,#0e7490,#082f49);border-color:rgba(34,211,238,.5);' },
    { id: 'bg_amethyst', category: 'nameplateBg', rarity: 'rare', price: 85, name: 'Ametyst', desc: 'Křišťálová fialová.', bgStyle: 'background:linear-gradient(135deg,#581c87,#2e1065);border-color:rgba(192,132,252,.5);' },
    { id: 'bg_sunset', category: 'nameplateBg', rarity: 'epic', price: 145, name: 'Západ slunce', desc: 'Oranžovo-růžový soumrak.', bgStyle: 'background:linear-gradient(135deg,#9a3412,#831843);border-color:rgba(251,146,60,.55);' },
    { id: 'bg_lava', category: 'nameplateBg', rarity: 'epic', price: 155, name: 'Láva', desc: 'Rozžhavená magma.', bgStyle: 'background:linear-gradient(135deg,#991b1b,#431407);border-color:rgba(249,115,22,.6);box-shadow:0 0 10px rgba(249,115,22,.22);' },
    { id: 'bg_galaxy', category: 'nameplateBg', rarity: 'legendary', price: 260, name: 'Galaxie', desc: 'Hluboký vesmír plný hvězd.', bgStyle: 'background:linear-gradient(135deg,#0f172a,#3b0764,#0c4a6e);border-color:rgba(56,189,248,.65);box-shadow:0 0 14px rgba(168,85,247,.3);' },

    // --- Barva jména ---
    { id: 'color_default', category: 'nameColor', rarity: 'common', price: 0, name: 'Bílá', desc: 'Výchozí barva.', textStyle: 'color:#f8fafc;' },
    { id: 'color_amber', category: 'nameColor', rarity: 'common', price: 30, name: 'Jantar', desc: 'Teplá oranžová.', textStyle: 'color:#fbbf24;' },
    { id: 'color_cyan', category: 'nameColor', rarity: 'common', price: 30, name: 'Tyrkys', desc: 'Světle modrá.', textStyle: 'color:#22d3ee;' },
    { id: 'color_lime', category: 'nameColor', rarity: 'rare', price: 60, name: 'Limetka', desc: 'Zářivě zelená.', textStyle: 'color:#a3e635;' },
    { id: 'color_rose', category: 'nameColor', rarity: 'rare', price: 60, name: 'Růže', desc: 'Růžová.', textStyle: 'color:#fb7185;' },
    { id: 'color_violet', category: 'nameColor', rarity: 'epic', price: 100, name: 'Fialová', desc: 'Hluboká fialová.', textStyle: 'color:#c084fc;' },
    { id: 'color_gold', category: 'nameColor', rarity: 'legendary', price: 180, name: 'Zlatá', desc: 'Metalické zlato.', textStyle: 'color:#fde68a;text-shadow:0 0 8px rgba(251,191,36,.5);' },
    { id: 'color_rainbow', category: 'nameColor', rarity: 'legendary', price: 220, name: 'Duhová', desc: 'Animovaný gradient.', textStyle: 'background:linear-gradient(90deg,#f43f5e,#fbbf24,#22d3ee,#a855f7);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;' },
    { id: 'color_coral', category: 'nameColor', rarity: 'common', price: 30, name: 'Korálová', desc: 'Jemná korálová.', textStyle: 'color:#fca5a5;' },
    { id: 'color_sky', category: 'nameColor', rarity: 'common', price: 30, name: 'Nebeská', desc: 'Jasná obloha.', textStyle: 'color:#7dd3fc;' },
    { id: 'color_mint', category: 'nameColor', rarity: 'rare', price: 60, name: 'Máta', desc: 'Svěží zelenkavá.', textStyle: 'color:#6ee7b7;' },
    { id: 'color_orange', category: 'nameColor', rarity: 'rare', price: 65, name: 'Ohnivá', desc: 'Sytá oranžová.', textStyle: 'color:#fb923c;' },
    { id: 'color_magenta', category: 'nameColor', rarity: 'epic', price: 105, name: 'Purpurová', desc: 'Zářivý neonový odstín.', textStyle: 'color:#f472b6;text-shadow:0 0 8px rgba(244,114,182,.4);' },
    { id: 'color_aurora', category: 'nameColor', rarity: 'legendary', price: 230, name: 'Polární záře', desc: 'Smaragdově-modrý gradient.', textStyle: 'background:linear-gradient(90deg,#34d399,#22d3ee,#818cf8);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;' },

    // --- Skiny kostek ---
    { id: 'dice_classic', category: 'diceSkin', rarity: 'common', price: 0, name: 'Klasické', desc: 'Bílé kostky s černými tečkami.' },
    { id: 'dice_red', category: 'diceSkin', rarity: 'common', price: 50, name: 'Červené', desc: 'Červený plast.' },
    { id: 'dice_blue', category: 'diceSkin', rarity: 'common', price: 50, name: 'Modré', desc: 'Modrý plast.' },
    { id: 'dice_gold', category: 'diceSkin', rarity: 'epic', price: 160, name: 'Zlaté', desc: 'Zlatý kovový vzhled.' },
    { id: 'dice_neon', category: 'diceSkin', rarity: 'legendary', price: 280, name: 'Neonové', desc: 'Světle růžový neon.' },
    { id: 'dice_obsidian', category: 'diceSkin', rarity: 'epic', price: 150, name: 'Obsidián', desc: 'Černé s bílými tečkami.' },
    { id: 'dice_emerald', category: 'diceSkin', rarity: 'rare', price: 90, name: 'Smaragdové', desc: 'Zelený kámen.' },
    { id: 'dice_ice', category: 'diceSkin', rarity: 'rare', price: 90, name: 'Ledové', desc: 'Světle modrý led.' },
    { id: 'dice_green', category: 'diceSkin', rarity: 'common', price: 50, name: 'Zelené', desc: 'Klasický zelený plast.' },
    { id: 'dice_orange', category: 'diceSkin', rarity: 'common', price: 55, name: 'Oranžové', desc: 'Veselé oranžové kostky.' },
    { id: 'dice_purple', category: 'diceSkin', rarity: 'rare', price: 85, name: 'Fialové', desc: 'Královská fialová.' },
    { id: 'dice_copper', category: 'diceSkin', rarity: 'rare', price: 95, name: 'Měděné', desc: 'Teplý měděný kov.' },
    { id: 'dice_ruby', category: 'diceSkin', rarity: 'epic', price: 155, name: 'Rubínové', desc: 'Tmavě červený drahokam.' },
    { id: 'dice_galaxy', category: 'diceSkin', rarity: 'legendary', price: 290, name: 'Galaktické', desc: 'Vesmírné s tyrkysovými tečkami.' },

    // --- Karty ---
    { id: 'card_classic', category: 'cardSkin', rarity: 'common', price: 0, name: 'Klasické', desc: 'Standardní rub.', previewStyle: 'background:linear-gradient(145deg,#1e3a8a,#1e40af);border-color:#3b82f6;' },
    { id: 'card_red', category: 'cardSkin', rarity: 'common', price: 45, name: 'Červený rub', desc: 'Červený vzor.', previewStyle: 'background:linear-gradient(145deg,#7f1d1d,#991b1b);border-color:#ef4444;' },
    { id: 'card_gold', category: 'cardSkin', rarity: 'epic', price: 140, name: 'Zlatý rub', desc: 'Zlatý motiv.', previewStyle: 'background:linear-gradient(145deg,#78350f,#a16207);border-color:#fbbf24;' },
    { id: 'card_neon', category: 'cardSkin', rarity: 'legendary', price: 240, name: 'Neonový rub', desc: 'Fialový neon.', previewStyle: 'background:linear-gradient(145deg,#4a044e,#7e22ce);border-color:#e879f9;box-shadow:0 0 10px rgba(232,121,249,.35);' },
    { id: 'card_emerald', category: 'cardSkin', rarity: 'common', price: 45, name: 'Smaragdový rub', desc: 'Zelený klubový vzor.', previewStyle: 'background:linear-gradient(145deg,#064e3b,#047857);border-color:#34d399;' },
    { id: 'card_ice', category: 'cardSkin', rarity: 'rare', price: 85, name: 'Ledový rub', desc: 'Chladný modrý lesk.', previewStyle: 'background:linear-gradient(145deg,#0e7490,#0369a1);border-color:#22d3ee;' },
    { id: 'card_obsidian', category: 'cardSkin', rarity: 'epic', price: 145, name: 'Obsidiánový rub', desc: 'Tmavý luxusní motiv.', previewStyle: 'background:linear-gradient(145deg,#0f172a,#334155);border-color:#94a3b8;box-shadow:0 0 10px rgba(148,163,184,.25);' },
    { id: 'card_galaxy', category: 'cardSkin', rarity: 'legendary', price: 250, name: 'Galaktický rub', desc: 'Hvězdná mlhovina.', previewStyle: 'background:linear-gradient(145deg,#1e1b4b,#581c87,#0c4a6e);border-color:#38bdf8;box-shadow:0 0 12px rgba(56,189,248,.35);' },

    // --- Rámeček automatu ---
    {
        id: 'frame_classic',
        category: 'frameSkin',
        rarity: 'common',
        price: 0,
        name: 'Klasický',
        desc: 'Výchozí rámeček.',
        frameStyle: 'border-color:#475569;box-shadow:inset 0 0 20px rgba(0,0,0,.5);',
        cabinetStyle: ''
    },
    {
        id: 'frame_gold',
        category: 'frameSkin',
        rarity: 'epic',
        price: 130,
        name: 'Zlatý',
        desc: 'Zlaté podsvícení celého automatu.',
        frameStyle: 'border-color:#fbbf24;box-shadow:0 0 22px rgba(251,191,36,.45),inset 0 0 20px rgba(0,0,0,.4);',
        cabinetStyle: 'background:radial-gradient(circle at 50% 0%, #5c3d08 0%, #1c1608 55%, #090d16 100%);border:4px solid #fbbf24;box-shadow:0 0 48px rgba(251,191,36,.48),0 0 18px rgba(253,224,71,.28),inset 0 0 45px rgba(0,0,0,.8);'
    },
    {
        id: 'frame_neon',
        category: 'frameSkin',
        rarity: 'legendary',
        price: 220,
        name: 'Neonový',
        desc: 'Růžový neon celého automatu.',
        frameStyle: 'border-color:#e879f9;box-shadow:0 0 24px rgba(232,121,249,.5),inset 0 0 20px rgba(0,0,0,.4);',
        cabinetStyle: 'background:radial-gradient(circle at 50% 0%, #581c87 0%, #200a35 55%, #090d16 100%);border:4px solid #e879f9;box-shadow:0 0 52px rgba(232,121,249,.55),0 0 22px rgba(192,132,252,.35),inset 0 0 45px rgba(0,0,0,.8);'
    },
    {
        id: 'frame_ice',
        category: 'frameSkin',
        rarity: 'rare',
        price: 85,
        name: 'Ledový',
        desc: 'Modré podsvícení celého automatu.',
        frameStyle: 'border-color:#22d3ee;box-shadow:0 0 22px rgba(34,211,238,.45),inset 0 0 20px rgba(0,0,0,.4);',
        cabinetStyle: 'background:radial-gradient(circle at 50% 0%, #0e4f66 0%, #081e2b 55%, #090d16 100%);border:4px solid #22d3ee;box-shadow:0 0 48px rgba(34,211,238,.48),0 0 18px rgba(103,232,249,.28),inset 0 0 45px rgba(0,0,0,.8);'
    },
    {
        id: 'frame_emerald',
        category: 'frameSkin',
        rarity: 'common',
        price: 55,
        name: 'Smaragdový',
        desc: 'Zelené kasinové podsvícení.',
        frameStyle: 'border-color:#34d399;box-shadow:0 0 18px rgba(52,211,153,.4),inset 0 0 20px rgba(0,0,0,.45);',
        cabinetStyle: 'background:radial-gradient(circle at 50% 0%, #065f46 0%, #05261e 55%, #090d16 100%);border:4px solid #34d399;box-shadow:0 0 44px rgba(52,211,153,.4),0 0 16px rgba(110,231,183,.22),inset 0 0 45px rgba(0,0,0,.8);'
    },
    {
        id: 'frame_ruby',
        category: 'frameSkin',
        rarity: 'rare',
        price: 90,
        name: 'Rubínový',
        desc: 'Ohnivě červené podsvícení automatu.',
        frameStyle: 'border-color:#f87171;box-shadow:0 0 22px rgba(248,113,113,.45),inset 0 0 20px rgba(0,0,0,.4);',
        cabinetStyle: 'background:radial-gradient(circle at 50% 0%, #7f1d1d 0%, #2b0909 55%, #090d16 100%);border:4px solid #f87171;box-shadow:0 0 48px rgba(248,113,113,.48),0 0 18px rgba(252,165,165,.24),inset 0 0 45px rgba(0,0,0,.8);'
    },
    {
        id: 'frame_violet',
        category: 'frameSkin',
        rarity: 'epic',
        price: 135,
        name: 'Fialový',
        desc: 'Ametystové světlo kolem válců.',
        frameStyle: 'border-color:#a78bfa;box-shadow:0 0 24px rgba(167,139,250,.48),inset 0 0 20px rgba(0,0,0,.4);',
        cabinetStyle: 'background:radial-gradient(circle at 50% 0%, #4c1d95 0%, #170d33 55%, #090d16 100%);border:4px solid #a78bfa;box-shadow:0 0 48px rgba(167,139,250,.5),0 0 18px rgba(196,181,253,.28),inset 0 0 45px rgba(0,0,0,.8);'
    },
    {
        id: 'frame_rainbow',
        category: 'frameSkin',
        rarity: 'legendary',
        price: 260,
        name: 'Duhový',
        desc: 'Zářivý vícebarevný VIP kabinet.',
        frameStyle: 'border-color:#fbbf24;box-shadow:0 0 24px rgba(34,211,238,.45),0 0 36px rgba(232,121,249,.35),inset 0 0 20px rgba(0,0,0,.4);',
        cabinetStyle: 'background:radial-gradient(circle at 50% 0%, #312e81 0%, #4a044e 38%, #0c4a6e 72%, #090d16 100%);border:4px solid #38bdf8;box-shadow:0 0 54px rgba(56,189,248,.5),0 0 26px rgba(232,121,249,.42),inset 0 0 45px rgba(0,0,0,.78);'
    }
];

export const SHOP_ITEM_MAP = Object.fromEntries(SHOP_ITEMS.map(i => [i.id, i]));

export const CATEGORY_ORDER = Object.fromEntries(Object.keys(SHOP_CATEGORIES).map((k, idx) => [k, idx]));
export const RARITY_ORDER = { common: 0, rare: 1, epic: 2, legendary: 3 };

export function sortCosmetics(items) {
    return [...(Array.isArray(items) ? items : [])].sort((a, b) => {
        const catA = Object.prototype.hasOwnProperty.call(CATEGORY_ORDER, a?.category) ? CATEGORY_ORDER[a.category] : 99;
        const catB = Object.prototype.hasOwnProperty.call(CATEGORY_ORDER, b?.category) ? CATEGORY_ORDER[b.category] : 99;
        if (catA !== catB) return catA - catB;
        const rarA = Object.prototype.hasOwnProperty.call(RARITY_ORDER, a?.rarity) ? RARITY_ORDER[a.rarity] : 99;
        const rarB = Object.prototype.hasOwnProperty.call(RARITY_ORDER, b?.rarity) ? RARITY_ORDER[b.rarity] : 99;
        if (rarA !== rarB) return rarA - rarB;
        const priceDiff = (Number(a?.price) || 0) - (Number(b?.price) || 0);
        if (priceDiff !== 0) return priceDiff;
        return String(a?.name || '').localeCompare(String(b?.name || ''), 'cs');
    });
}

export function getItemsByCategory(category) {
    return SHOP_ITEMS.filter(i => i.category === category);
}

/** Denní rotace – každý den jiná nabídka (deterministicky podle data). */
export function getDailyShopItems(dateKey = getLocalDateKey()) {
    const seed = hashSeed(`shop-${dateKey}`);
    const rng = mulberry32(seed);

    const pools = {
        avatar: getItemsByCategory('avatar').filter(i => i.price > 0),
        nameplateBg: getItemsByCategory('nameplateBg').filter(i => i.price > 0),
        nameColor: getItemsByCategory('nameColor').filter(i => i.price > 0),
        diceSkin: getItemsByCategory('diceSkin').filter(i => i.price > 0),
        cardSkin: getItemsByCategory('cardSkin').filter(i => i.price > 0),
        frameSkin: getItemsByCategory('frameSkin').filter(i => i.price > 0)
    };

    const selected = [
        ...pickSeeded(pools.avatar, 1, rng),
        ...pickSeeded(pools.nameplateBg, 1, rng),
        ...pickSeeded(pools.nameColor, 1, rng),
        ...pickSeeded(pools.diceSkin, 1, rng),
        ...pickSeeded(pools.cardSkin, 1, rng),
        ...pickSeeded(pools.frameSkin, 1, rng)
    ];

    return selected;
}

export function resolveUserCustomization(userProfile) {
    const inv = new Set(Array.isArray(userProfile?.inventory) ? userProfile.inventory : []);
    const raw = (userProfile?.customization && typeof userProfile.customization === 'object')
        ? userProfile.customization
        : {};

    const pick = (id, fallback) => {
        if (!id) return fallback;
        const item = SHOP_ITEM_MAP[id];
        if (item && (item.price === 0 || inv.has(id))) return id;
        if (id.endsWith('_default')) return id;
        return fallback;
    };

    const games = {
        kostky: {
            diceSkin: pick(raw.games?.kostky?.diceSkin, DEFAULT_CUSTOMIZATION.games.kostky.diceSkin)
        },
        machacek: {
            diceSkin: pick(raw.games?.machacek?.diceSkin, DEFAULT_CUSTOMIZATION.games.machacek.diceSkin)
        },
        karty: {
            cardSkin: pick(raw.games?.karty?.cardSkin, DEFAULT_CUSTOMIZATION.games.karty.cardSkin)
        },
        automat: {
            frameSkin: pick(raw.games?.automat?.frameSkin, DEFAULT_CUSTOMIZATION.games.automat.frameSkin)
        }
    };

    return {
        avatar: pick(raw.avatar, DEFAULT_CUSTOMIZATION.avatar),
        nameplateBg: pick(raw.nameplateBg, DEFAULT_CUSTOMIZATION.nameplateBg),
        nameColor: pick(raw.nameColor, DEFAULT_CUSTOMIZATION.nameColor),
        games
    };
}

/** Vybavený skin kostek pro danou hru (kostky / machacek). */
export function getUserEquippedDiceSkin(userProfile, gameType = 'kostky') {
    const resolved = resolveUserCustomization(userProfile);
    const skin = resolved?.games?.[gameType]?.diceSkin;
    return skin || DEFAULT_CUSTOMIZATION.games?.[gameType]?.diceSkin || 'dice_classic';
}

/** Emoji aktuálně vybaveného avataru. */
export function getEquippedAvatarEmoji(userProfile) {
    const resolved = resolveUserCustomization(userProfile);
    const item = SHOP_ITEM_MAP[resolved.avatar];
    return item?.emoji || '😊';
}

export function getNameplateStyles(customization) {
    const bg = SHOP_ITEM_MAP[customization?.nameplateBg] || SHOP_ITEM_MAP.bg_default;
    const color = SHOP_ITEM_MAP[customization?.nameColor] || SHOP_ITEM_MAP.color_default;
    return {
        bgStyle: bg.bgStyle || '',
        textStyle: color.textStyle || ''
    };
}

export function getCardSkinPreviewStyle(skinId) {
    const item = SHOP_ITEM_MAP[skinId] || SHOP_ITEM_MAP.card_classic;
    return item.previewStyle || SHOP_ITEM_MAP.card_classic.previewStyle;
}

/** SVG kostka se skinem – viditelné i ostatním hráčům. */
export function renderStyledDiceSVG(value, skinId = 'dice_classic', selected = false, sizeClass = 'w-12 h-12') {
    const v = Math.max(1, Math.min(6, Math.floor(Number(value) || 1)));
    const skin = String(skinId || 'dice_classic');

    const palettes = {
        dice_classic: { face: '#f8fafc', pip: '#0f172a', edge: '#94a3b8' },
        dice_red: { face: '#ef4444', pip: '#fff', edge: '#b91c1c' },
        dice_blue: { face: '#3b82f6', pip: '#fff', edge: '#1d4ed8' },
        dice_gold: { face: '#fbbf24', pip: '#422006', edge: '#b45309' },
        dice_neon: { face: '#f0abfc', pip: '#4a044e', edge: '#e879f9' },
        dice_obsidian: { face: '#1e293b', pip: '#e2e8f0', edge: '#0f172a' },
        dice_emerald: { face: '#10b981', pip: '#022c22', edge: '#047857' },
        dice_ice: { face: '#a5f3fc', pip: '#0e7490', edge: '#22d3ee' },
        dice_green: { face: '#22c55e', pip: '#f0fdf4', edge: '#15803d' },
        dice_orange: { face: '#f97316', pip: '#fff7ed', edge: '#c2410c' },
        dice_purple: { face: '#9333ea', pip: '#faf5ff', edge: '#6b21a8' },
        dice_copper: { face: '#d97706', pip: '#451a03', edge: '#92400e' },
        dice_ruby: { face: '#be123c', pip: '#ffe4e6', edge: '#881337' },
        dice_galaxy: { face: '#1e1b4b', pip: '#38bdf8', edge: '#a855f7' }
    };
    const p = palettes[skin] || palettes.dice_classic;

    const pipPositions = {
        1: [[50, 50]],
        2: [[28, 28], [72, 72]],
        3: [[28, 28], [50, 50], [72, 72]],
        4: [[28, 28], [72, 28], [28, 72], [72, 72]],
        5: [[28, 28], [72, 28], [50, 50], [28, 72], [72, 72]],
        6: [[28, 28], [72, 28], [28, 50], [72, 50], [28, 72], [72, 72]]
    };

    const pips = (pipPositions[v] || pipPositions[1])
        .map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="8" fill="${p.pip}"/>`)
        .join('');

    const selRing = selected
        ? `<rect x="2" y="2" width="96" height="96" rx="16" fill="none" stroke="#fbbf24" stroke-width="4"/>`
        : '';

    return `
        <svg class="${sizeClass}" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <rect x="6" y="6" width="88" height="88" rx="14" fill="${p.face}" stroke="${p.edge}" stroke-width="3"/>
            ${pips}
            ${selRing}
        </svg>
    `;
}

// ========== VÝZVY ==========

export const CHALLENGES_DAILY = [
    {
        id: 'daily_claim_credits',
        period: 'daily',
        icon: '🎁',
        title: 'Denní kredity',
        desc: 'Vyzvedni si denní kredity.',
        target: 1,
        reward: 10,
        metric: 'daily_claim'
    },
    {
        id: 'daily_play_2',
        period: 'daily',
        icon: '🎮',
        title: 'Dvě partie',
        desc: 'Dohraj 2 libovolné hry (Farkle / Macháček / Automat).',
        target: 2,
        reward: 15,
        metric: 'play_game'
    },
    {
        id: 'daily_farkle_win',
        period: 'daily',
        icon: '🎲',
        title: 'Farkle vítěz',
        desc: 'Vyhraj 1 hru Farkle.',
        target: 1,
        reward: 20,
        metric: 'farkle_win'
    },
    {
        id: 'daily_farkle_bust_streak',
        period: 'daily',
        icon: '💥',
        title: 'Série nic',
        desc: '3× po sobě nehodit nic ve Farkle (bust).',
        target: 3,
        reward: 50,
        metric: 'farkle_bust_streak'
    },
    {
        id: 'daily_machacek_win',
        period: 'daily',
        icon: '🃏',
        title: 'Macháček mistr',
        desc: 'Vyhraj 1 hru Macháček.',
        target: 1,
        reward: 20,
        metric: 'machacek_win'
    }
];

export const CHALLENGES_WEEKLY = [
    {
        id: 'weekly_claim_streak_7',
        period: 'weekly',
        icon: '📅',
        title: '7 dní v řadě',
        desc: '7 dní po sobě vyzvedni denní kredity.',
        target: 7,
        reward: 50,
        metric: 'daily_claim_streak'
    },
    {
        id: 'weekly_farkle_wins_3',
        period: 'weekly',
        icon: '🎲',
        title: 'Farkle dominátor',
        desc: 'Vyhraj 3 hry Farkle.',
        target: 3,
        reward: 40,
        metric: 'farkle_win'
    },
    {
        id: 'weekly_play_10',
        period: 'weekly',
        icon: '🏆',
        title: 'Hráč týdne',
        desc: 'Dohraj 10 her (jakýchkoli).',
        target: 10,
        reward: 35,
        metric: 'play_game'
    },
    {
        id: 'weekly_machacek_reveal',
        period: 'weekly',
        icon: '👀',
        title: 'Odhalovač',
        desc: 'Vyhraj 2 hry Macháček odhalením.',
        target: 2,
        reward: 30,
        metric: 'machacek_reveal_win'
    },
    {
        id: 'weekly_slot_win_5',
        period: 'weekly',
        icon: '⭐',
        title: 'Štěstěna u válců',
        desc: 'Získej 5 výherních otoček na automatu.',
        target: 5,
        reward: 25,
        metric: 'slot_win'
    },
    {
        id: 'weekly_slot_spins_30',
        period: 'weekly',
        icon: '🎰',
        title: 'Automatový maraton',
        desc: 'Proveď 30 otoček na automatu.',
        target: 30,
        reward: 30,
        metric: 'slot_spin'
    },
    {
        id: 'weekly_farkle_bust_8',
        period: 'weekly',
        icon: '💥',
        title: 'Bust mistr',
        desc: 'Zaznamenej 8 bustů ve Farkle.',
        target: 8,
        reward: 35,
        metric: 'farkle_bust_streak'
    },
    {
        id: 'weekly_play_15',
        period: 'weekly',
        icon: '🎮',
        title: 'Aktivní hráč',
        desc: 'Dohraj 15 her.',
        target: 15,
        reward: 40,
        metric: 'play_game'
    },
    {
        id: 'weekly_machacek_win_3',
        period: 'weekly',
        icon: '🃏',
        title: 'Macháček šampion',
        desc: 'Vyhraj 3 hry Macháček.',
        target: 3,
        reward: 35,
        metric: 'machacek_win'
    }
];

export const CHALLENGES_EXTRA = [
    {
        id: 'extra_play_1',
        period: 'daily',
        icon: '🕹️',
        title: 'Rychlá rozehra',
        desc: 'Dohraj 1 libovolnou hru.',
        target: 1,
        reward: 10,
        metric: 'play_game'
    },
    {
        id: 'extra_play_4',
        period: 'daily',
        icon: '🔥',
        title: 'Herní tempo',
        desc: 'Dohraj 4 libovolné hry.',
        target: 4,
        reward: 25,
        metric: 'play_game'
    },
    {
        id: 'extra_play_25',
        period: 'weekly',
        icon: '👑',
        title: 'Legenda klubu',
        desc: 'Dohraj 25 her (jakýchkoli).',
        target: 25,
        reward: 65,
        metric: 'play_game'
    },
    {
        id: 'extra_farkle_hot_dice_1',
        period: 'daily',
        icon: '🌋',
        title: 'Horká ruka',
        desc: 'Získej 1× Horké kostky ve Farkle.',
        target: 1,
        reward: 20,
        metric: 'farkle_hot_dice'
    },
    {
        id: 'extra_farkle_hot_dice_3',
        period: 'weekly',
        icon: '☄️',
        title: 'Série horkých kostek',
        desc: 'Získej 3× Horké kostky ve Farkle.',
        target: 3,
        reward: 40,
        metric: 'farkle_hot_dice'
    },
    {
        id: 'extra_farkle_win_2',
        period: 'daily',
        icon: '🎯',
        title: 'Dvojitý zásah Farkle',
        desc: 'Vyhraj 2 hry Farkle.',
        target: 2,
        reward: 35,
        metric: 'farkle_win'
    },
    {
        id: 'extra_farkle_win_6',
        period: 'weekly',
        icon: '🥇',
        title: 'Král kostek',
        desc: 'Vyhraj 6 her Farkle.',
        target: 6,
        reward: 70,
        metric: 'farkle_win'
    },
    {
        id: 'extra_farkle_bust_2',
        period: 'daily',
        icon: '😅',
        title: 'Smolný den',
        desc: '2× po sobě nehodit nic ve Farkle (bust).',
        target: 2,
        reward: 25,
        metric: 'farkle_bust_streak'
    },
    {
        id: 'extra_machacek_reveal_1',
        period: 'daily',
        icon: '🕵️',
        title: 'Bystré oko',
        desc: 'Vyhraj 1 hru Macháček odhalením.',
        target: 1,
        reward: 20,
        metric: 'machacek_reveal_win'
    },
    {
        id: 'extra_machacek_reveal_5',
        period: 'weekly',
        icon: '🔍',
        title: 'Detektiv blafů',
        desc: 'Vyhraj 5 her Macháček odhalením.',
        target: 5,
        reward: 55,
        metric: 'machacek_reveal_win'
    },
    {
        id: 'extra_machacek_win_2',
        period: 'daily',
        icon: '🎭',
        title: 'Mistr blafu',
        desc: 'Vyhraj 2 hry Macháček.',
        target: 2,
        reward: 35,
        metric: 'machacek_win'
    },
    {
        id: 'extra_machacek_win_6',
        period: 'weekly',
        icon: '🎩',
        title: 'Velmistr Macháčka',
        desc: 'Vyhraj 6 her Macháček.',
        target: 6,
        reward: 65,
        metric: 'machacek_win'
    },
    {
        id: 'extra_slot_spin_10',
        period: 'daily',
        icon: '🎰',
        title: 'Deset otoček',
        desc: 'Proveď 10 otoček na automatu.',
        target: 10,
        reward: 15,
        metric: 'slot_spin'
    },
    {
        id: 'extra_slot_spin_60',
        period: 'weekly',
        icon: '💫',
        title: 'Válcový expert',
        desc: 'Proveď 60 otoček na automatu.',
        target: 60,
        reward: 55,
        metric: 'slot_spin'
    },
    {
        id: 'extra_slot_win_2',
        period: 'daily',
        icon: '✨',
        title: 'Malé štěstí',
        desc: 'Získej 2 výherní otočky na automatu.',
        target: 2,
        reward: 20,
        metric: 'slot_win'
    },
    {
        id: 'extra_slot_win_12',
        period: 'weekly',
        icon: '💎',
        title: 'Zlatá horečka',
        desc: 'Získej 12 výherních otoček na automatu.',
        target: 12,
        reward: 60,
        metric: 'slot_win'
    },
    {
        id: 'extra_streak_3',
        period: 'weekly',
        icon: '📆',
        title: '3 dny v řadě',
        desc: '3 dny po sobě vyzvedni denní kredity.',
        target: 3,
        reward: 25,
        metric: 'daily_claim_streak'
    },
    {
        id: 'extra_daily_claim_alt',
        period: 'daily',
        icon: '🪙',
        title: 'Ranní bonus',
        desc: 'Vyzvedni si dnešní kredity z klubu.',
        target: 1,
        reward: 15,
        metric: 'daily_claim'
    }
];

export const ALL_CHALLENGES = [...CHALLENGES_DAILY, ...CHALLENGES_WEEKLY, ...CHALLENGES_EXTRA];
export const CHALLENGE_MAP = Object.fromEntries(ALL_CHALLENGES.map(c => [c.id, c]));