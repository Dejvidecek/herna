import { state, AVATARS, MACHACEK_ORDER } from './state.js';
import {
    renderStyledDiceSVG,
    getNameplateStyles,
    getEquippedAvatarEmoji,
    getUserEquippedDiceSkin,
    resolveUserCustomization
} from './catalog.js';

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function escapeJsAttr(str) {
    return escapeHtml(
        String(str ?? '')
            .replace(/\\/g, '\\\\')
            .replace(/'/g, "\\'")
            .replace(/\r/g, '\\r')
            .replace(/\n/g, '\\n')
    );
}

export function getTodayStr() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export function getTimeUntilMidnightStr() {
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    const diff = Math.max(0, Math.floor((midnight - now) / 1000));
    const h = String(Math.floor(diff / 3600)).padStart(2, '0');
    const m = String(Math.floor((diff % 3600) / 60)).padStart(2, '0');
    const s = String(diff % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
}

export function formatRelativeTime(ts) {
    const num = Number(ts);
    if (!Number.isFinite(num) || num <= 0) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - num) / 1000));
    if (diffSec < 60) return 'právě teď';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `před ${diffMin} min`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return `před ${diffH} hod`;
    const d = new Date(num);
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${day}.${month}. ${hh}:${mm}`;
}

export function updateDailyRewardButton() {
    const btn = document.getElementById('daily-reward-btn');
    if (!btn || !state.userProfile) return;
    const today = getTodayStr();
    const canClaim = state.userProfile.lastDailyClaim !== today;
    if (canClaim) {
        btn.disabled = false;
        btn.className = 'px-3 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 transition bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-slate-950 shadow-lg animate-pulse';
        btn.innerHTML = '<span>🎁</span><span>+10 denních kreditů</span>';
    } else {
        btn.disabled = true;
        btn.className = 'px-3 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 transition bg-slate-900 border border-slate-800 text-slate-400 cursor-default';
        btn.innerHTML = `<span>⏳</span><span>Další za ${getTimeUntilMidnightStr()}</span>`;
    }
}

export function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const styles = {
        info: 'bg-slate-900 border-slate-700 text-slate-100',
        success: 'bg-emerald-950/95 border-emerald-600 text-emerald-100',
        gold: 'bg-amber-950/95 border-amber-500 text-amber-100',
        error: 'bg-rose-950/95 border-rose-600 text-rose-100'
    };
    const el = document.createElement('div');
    el.className = `pointer-events-auto px-4 py-3 rounded-xl border shadow-2xl text-sm font-semibold transition-all duration-300 ${styles[type] || styles.info}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
        el.style.opacity = '0';
        el.style.transform = 'translateY(-6px)';
        setTimeout(() => el.remove(), 300);
    }, 3400);
}

// ---------- Pomocníci pro uživatelské customizace (viditelné všem) ----------

export function getUserByUid(uid, fallbackUser = null) {
    if (uid && state.allUsersMap?.[uid]) return state.allUsersMap[uid];
    if (uid && state.currentUser?.uid === uid && state.userProfile) return state.userProfile;
    return fallbackUser;
}

export function getPlayerDiceSkin(uid, gameType = 'kostky', fallbackSkin = 'dice_classic') {
    const userObj = getUserByUid(uid);
    if (!userObj) return fallbackSkin;
    return getUserEquippedDiceSkin(userObj, gameType) || fallbackSkin;
}

export function renderStyledName(userOrUid, fallbackName = 'Hráč') {
    const userObj = typeof userOrUid === 'string'
        ? getUserByUid(userOrUid)
        : (userOrUid?.uid ? getUserByUid(userOrUid.uid, userOrUid) : userOrUid);
    const name = escapeHtml(userObj?.nickname || fallbackName);
    const np = getNameplateStyles(resolveUserCustomization(userObj));
    return `<span style="${np.textStyle}">${name}</span>`;
}

export function renderPlayerNameplate(userOrUid, {
    fallbackName = 'Hráč',
    fallbackAvatar = '😎',
    subtitleHtml = '',
    rightHtml = '',
    extraClasses = '',
    showAdminShield = false,
    showMeTag = false
} = {}) {
    const uid = typeof userOrUid === 'string' ? userOrUid : userOrUid?.uid;
    const userObj = getUserByUid(uid, typeof userOrUid === 'object' ? userOrUid : null);
    const np = getNameplateStyles(resolveUserCustomization(userObj));
    const avatar = escapeHtml(userObj ? getEquippedAvatarEmoji(userObj) : fallbackAvatar);
    const name = escapeHtml(userObj?.nickname || fallbackName);
    const isAdmin = Boolean(showAdminShield && uid && state.adminUids?.has(uid));
    const isMe = Boolean(showMeTag && uid && state.currentUser?.uid === uid);

    return `
        <div class="rounded-xl border px-3 py-2 flex items-center justify-between gap-2 ${extraClasses}" style="${np.bgStyle}">
            <div class="flex items-center gap-2 min-w-0">
                <span class="text-lg shrink-0">${avatar}</span>
                <div class="min-w-0">
                    <p class="text-sm font-extrabold truncate flex items-center gap-1">
                        <span class="truncate" style="${np.textStyle}">${name}</span>
                        ${isAdmin ? '<span title="Správce Doupěte" class="text-[11px] text-violet-300 shrink-0">🛡️</span>' : ''}
                        ${isMe ? '<span class="text-[10px] text-emerald-300 shrink-0">(ty)</span>' : ''}
                    </p>
                    ${subtitleHtml ? `<div class="text-[11px] text-slate-300/80">${subtitleHtml}</div>` : ''}
                </div>
            </div>
            ${rightHtml ? `<div class="shrink-0">${rightHtml}</div>` : ''}
        </div>
    `;
}

// ---------- Vykreslování kostek (se skiny z Daily Shopu) ----------

export function renderDiceSVG(value, animate = false, sizeClass = 'w-16 h-16 sm:w-20 sm:h-20', skinId = 'dice_classic') {
    const svg = renderStyledDiceSVG(value, skinId, false, sizeClass);
    return animate ? svg.replace('select-none', 'select-none animate-dice') : svg;
}

export function formatMachacekValue(d1, d2) {
    const high = Math.max(d1, d2);
    const low = Math.min(d1, d2);
    return high * 10 + low;
}

export function getMachacekRank(val) {
    return MACHACEK_ORDER.indexOf(Number(val));
}

export function getMachacekLabel(val) {
    if (val === null || val === undefined || val === '') return '—';
    const n = Number(val);
    if (!Number.isFinite(n)) return '—';
    if (n === 21) return '21 (MACHÁČEK!)';
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    if (getMachacekRank(n) !== -1 && tens === ones) return `${n} (Indián ${ones})`;
    return String(n);
}

export function togglePasswordVisibility(inputId, btn) {
    const input = document.getElementById(inputId);
    if (!input || !btn) return;
    if (input.type === 'password') {
        input.type = 'text';
        btn.textContent = '🙈';
    } else {
        input.type = 'password';
        btn.textContent = '👁️';
    }
}
window.togglePasswordVisibility = togglePasswordVisibility;

export function renderAvatarPicker(containerId, activeAvatar, onSelect) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = AVATARS.map(av => {
        const safeAv = escapeHtml(av);
        return `
            <button type="button" data-avatar="${safeAv}"
                class="h-10 rounded-xl text-xl flex items-center justify-center border transition ${av === activeAvatar
                    ? 'bg-amber-500/25 border-amber-400 scale-105'
                    : 'bg-slate-950 border-slate-800 hover:border-slate-600'}">
                ${safeAv}
            </button>
        `;
    }).join('');
    container.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
            if (typeof onSelect === 'function') onSelect(btn.dataset.avatar);
            renderAvatarPicker(containerId, btn.dataset.avatar, onSelect);
        });
    });
}