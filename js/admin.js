import {
    auth,
    db,
    runTransaction,
    sendPasswordResetEmail,
    roomDoc,
    userDoc,
    readRoom,
    writeRoomUpdate,
    writeUserUpdate,
    deleteUserRecord
} from './firebase.js';
import {
    state,
    FIXED_TABLES_CONFIG,
    createDefaultSlotState
} from './state.js';
import { escapeHtml, showToast } from './utils.js';
import { removePlayerFromTableById } from './room.js';

const chatDeleteTargets = new Map();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function usesPokerBets(gameType) {
    return gameType === 'kostky' || gameType === 'machacek';
}

export function openAdminModal() {
    if (!state.isAdmin) {
        showToast('Přístup do Admin Panelu mají pouze správci.', 'error');
        return;
    }
    document.getElementById('admin-modal')?.classList.remove('hidden');
    switchAdminTab(state.adminActiveTab || 'users');
}

export function closeAdminModal() {
    document.getElementById('admin-modal')?.classList.add('hidden');
}

export function switchAdminTab(tab) {
    state.adminActiveTab = tab === 'tables' ? 'tables' : 'users';
    const usersBtn = document.getElementById('admin-tab-users-btn');
    const tablesBtn = document.getElementById('admin-tab-tables-btn');
    const usersPanel = document.getElementById('admin-panel-users');
    const tablesPanel = document.getElementById('admin-panel-tables');

    if (state.adminActiveTab === 'users') {
        if (usersBtn) usersBtn.className = 'px-4 py-2.5 text-sm font-bold border-b-2 border-violet-400 text-violet-300 transition';
        if (tablesBtn) tablesBtn.className = 'px-4 py-2.5 text-sm font-bold border-b-2 border-transparent text-slate-400 hover:text-white transition';
        usersPanel?.classList.remove('hidden');
        tablesPanel?.classList.add('hidden');
        renderAdminUsersList();
    } else {
        if (tablesBtn) tablesBtn.className = 'px-4 py-2.5 text-sm font-bold border-b-2 border-violet-400 text-violet-300 transition';
        if (usersBtn) usersBtn.className = 'px-4 py-2.5 text-sm font-bold border-b-2 border-transparent text-slate-400 hover:text-white transition';
        tablesPanel?.classList.remove('hidden');
        usersPanel?.classList.add('hidden');
        renderAdminTablesList();
    }
}

export function refreshAdminPanelIfOpen() {
    const modal = document.getElementById('admin-modal');
    if (!modal || modal.classList.contains('hidden') || !state.isAdmin) return;
    if (state.adminActiveTab === 'tables') {
        renderAdminTablesList();
    } else {
        renderAdminUsersList();
    }
}

function openAdminActionModal({
    title = 'Potvrzení akce',
    desc = '',
    showInput = false,
    inputLabel = '',
    inputPlaceholder = '',
    inputValue = '',
    showCheckbox = false,
    checkboxLabel = '',
    checkboxChecked = true,
    confirmText = 'Potvrdit',
    confirmClass = 'bg-violet-600 hover:bg-violet-500 text-white',
    onConfirm = null
}) {
    const titleEl = document.getElementById('admin-action-title');
    const descEl = document.getElementById('admin-action-desc');
    if (titleEl) titleEl.textContent = title;
    if (descEl) descEl.textContent = desc;

    const inputWrap = document.getElementById('admin-action-input-wrap');
    const inputEl = document.getElementById('admin-action-input');
    const inputLabelEl = document.getElementById('admin-action-input-label');
    if (showInput) {
        inputWrap?.classList.remove('hidden');
        if (inputLabelEl) inputLabelEl.textContent = inputLabel;
        if (inputEl) {
            inputEl.placeholder = inputPlaceholder;
            inputEl.value = inputValue;
        }
    } else {
        inputWrap?.classList.add('hidden');
        if (inputEl) inputEl.value = '';
    }

    const cbWrap = document.getElementById('admin-action-checkbox-wrap');
    const cbEl = document.getElementById('admin-action-checkbox');
    const cbLabelEl = document.getElementById('admin-action-checkbox-label');
    if (showCheckbox) {
        cbWrap?.classList.remove('hidden');
        if (cbLabelEl) cbLabelEl.textContent = checkboxLabel;
        if (cbEl) cbEl.checked = checkboxChecked;
    } else {
        cbWrap?.classList.add('hidden');
        if (cbEl) cbEl.checked = false;
    }

    const confirmBtn = document.getElementById('confirm-admin-action-btn');
    if (confirmBtn) {
        confirmBtn.textContent = confirmText;
        confirmBtn.disabled = false;
        confirmBtn.className = `flex-1 py-2.5 rounded-xl font-bold text-sm transition shadow-lg ${confirmClass}`;
    }

    state.pendingAdminConfirmHandler = onConfirm;
    document.getElementById('admin-action-modal')?.classList.remove('hidden');
    if (showInput && inputEl) {
        setTimeout(() => inputEl.focus(), 50);
    }
}

export function closeAdminActionModal() {
    state.pendingAdminConfirmHandler = null;
    const confirmBtn = document.getElementById('confirm-admin-action-btn');
    if (confirmBtn) confirmBtn.disabled = false;
    document.getElementById('admin-action-modal')?.classList.add('hidden');
}

function findUserCurrentTables(uid) {
    const tables = [];
    for (const cfg of FIXED_TABLES_CONFIG) {
        const room = state.fixedTablesMap?.[cfg.id];
        if (!room) continue;
        const players = Array.isArray(room.players) ? room.players : [];
        const spectators = Array.isArray(room.spectators) ? room.spectators : [];
        if (players.some(p => p?.uid === uid)) {
            tables.push({ tableId: cfg.id, name: cfg.name, role: 'Hráč' });
        } else if (spectators.some(s => s?.uid === uid)) {
            tables.push({ tableId: cfg.id, name: cfg.name, role: 'Divák' });
        }
    }
    return tables;
}

function bindAdminUsersEvents(list) {
    if (list.dataset.adminUsersBound === '1') return;
    list.dataset.adminUsersBound = '1';

    list.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-admin-action]');
        if (!btn || !list.contains(btn)) return;

        const action = btn.dataset.adminAction;
        const uid = btn.dataset.uid;
        const tableId = btn.dataset.tableId;

        if (action === 'adjust-credits') {
            adminAdjustUserCredits(uid, Number(btn.dataset.delta));
        } else if (action === 'set-credits') {
            const card = btn.closest('[data-user-card]');
            const input = card?.querySelector('input[data-credits-input]');
            adminSetUserCredits(uid, input?.value);
        } else if (action === 'edit-nickname') {
            openAdminEditNicknameModal(uid);
        } else if (action === 'edit-email') {
            openAdminEditEmailModal(uid);
        } else if (action === 'reset-password') {
            openAdminResetPasswordModal(uid);
        } else if (action === 'copy-uid') {
            adminCopyUid(uid);
        } else if (action === 'kick') {
            adminKickFromTable(tableId, uid);
        } else if (action === 'unban') {
            adminUnbanUser(uid);
        } else if (action === 'ban') {
            openAdminBanModal(uid);
        } else if (action === 'delete-user') {
            openAdminDeleteUserModal(uid);
        }
    });
}

function bindAdminTablesEvents(container) {
    if (container.dataset.adminTablesBound === '1') return;
    container.dataset.adminTablesBound = '1';

    container.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-admin-table-action]');
        if (!btn || !container.contains(btn)) return;

        const action = btn.dataset.adminTableAction;
        const tableId = btn.dataset.tableId;
        const uid = btn.dataset.uid;

        if (action === 'reset') {
            openAdminResetModal(tableId);
        } else if (action === 'clear-chat') {
            adminClearChat(tableId);
        } else if (action === 'save-rtp') {
            adminSaveSlotRtp();
        } else if (action === 'kick') {
            adminKickFromTable(tableId, uid);
        } else if (action === 'delete-chat') {
            const target = chatDeleteTargets.get(btn.dataset.delKey);
            if (target) {
                adminDeleteChatMessage(target.tableId, target.index, {
                    time: target.time,
                    sender: target.sender,
                    text: target.text
                });
            }
        }
    });
}

export function renderAdminUsersList() {
    const list = document.getElementById('admin-users-list');
    const countEl = document.getElementById('admin-users-count');
    if (!list || !state.isAdmin) return;

    bindAdminUsersEvents(list);

    const allUsers = Object.values(state.allUsersMap || {});
    if (countEl) countEl.textContent = String(allUsers.length);

    const query = (document.getElementById('admin-user-search')?.value || '').trim().toLowerCase();
    const filter = document.getElementById('admin-user-filter')?.value || 'all';

    const filtered = allUsers.filter(u => {
        if (!u || !u.uid) return false;
        const userTables = findUserCurrentTables(u.uid);
        const atTable = userTables.length > 0;
        if (filter === 'active' && u.banned) return false;
        if (filter === 'banned' && !u.banned) return false;
        if (filter === 'at_table' && !atTable) return false;

        if (!query) return true;
        return String(u.nickname || '').toLowerCase().includes(query)
            || String(u.email || '').toLowerCase().includes(query)
            || String(u.uid || '').toLowerCase().includes(query);
    }).sort((a, b) => {
        const aAdmin = state.adminUids?.has(a.uid) ? 1 : 0;
        const bAdmin = state.adminUids?.has(b.uid) ? 1 : 0;
        if (aAdmin !== bAdmin) return bAdmin - aAdmin;
        return ((Number(b.credits) || 0) - (Number(a.credits) || 0))
            || String(a.nickname || '').localeCompare(String(b.nickname || ''), 'cs');
    });

    if (filtered.length === 0) {
        list.innerHTML = '<p class="text-sm text-slate-500 text-center py-8 bg-slate-950/60 border border-slate-800 rounded-2xl">Žádní hráči neodpovídají zvolenému filtru.</p>';
        return;
    }

    list.innerHTML = filtered.map(u => {
        const safeUid = escapeHtml(u.uid);
        const isUserAdmin = Boolean(state.adminUids?.has(u.uid));
        const isMe = state.currentUser?.uid === u.uid;
        const userTables = findUserCurrentTables(u.uid);
        const credits = Number(u.credits) || 0;
        const wins = Number(u.wins) || 0;
        const gamesPlayed = Number(u.gamesPlayed) || 0;

        return `
            <div data-user-card class="bg-slate-950/80 border ${u.banned ? 'border-rose-700/70' : 'border-slate-800'} rounded-2xl p-4 space-y-3">
                <div class="flex flex-wrap items-start justify-between gap-3">
                    <div class="flex items-center gap-3 min-w-0">
                        <span class="w-11 h-11 rounded-xl bg-slate-900 border border-slate-700 flex items-center justify-center text-2xl shrink-0">
                            ${escapeHtml(u.avatar || '😊')}
                        </span>
                        <div class="min-w-0">
                            <div class="flex items-center gap-1.5 flex-wrap">
                                <h4 class="font-extrabold text-white text-sm sm:text-base truncate">${escapeHtml(u.nickname || 'Hráč')}</h4>
                                ${isUserAdmin ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-violet-600/30 border border-violet-500/50 text-violet-200">🛡️ Admin</span>' : ''}
                                ${isMe ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-600/20 border border-emerald-500/40 text-emerald-300">Ty</span>' : ''}
                                ${u.banned ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-900/70 border border-rose-500/60 text-rose-200">🚫 Zabanován</span>' : ''}
                                ${userTables.map(t => `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 border border-amber-500/40 text-amber-200">${escapeHtml(t.name)} (${escapeHtml(t.role)})</span>`).join('')}
                            </div>
                            <p class="text-[11px] text-slate-400 truncate mt-0.5 flex items-center gap-1 flex-wrap">
                                <span>${u.email ? `${escapeHtml(u.email)} • ` : 'E-mail neuveden • '}UID:</span>
                                <span class="font-mono text-slate-500">${safeUid}</span>
                                <button type="button" data-admin-action="copy-uid" data-uid="${safeUid}" title="Zkopírovat UID"
                                    class="px-1 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[10px] transition">📋</button>
                            </p>
                            <p class="text-[11px] text-slate-500 mt-0.5">
                                Výhry: <strong class="text-slate-300">${wins}</strong> • Odehráno: <strong class="text-slate-300">${gamesPlayed}</strong>
                                ${u.banned && u.banReason ? ` • <span class="text-rose-300">Důvod: ${escapeHtml(u.banReason)}</span>` : ''}
                            </p>
                        </div>
                    </div>

                    <div class="px-3 py-1.5 rounded-xl bg-slate-900 border border-amber-500/40 text-amber-300 font-black text-sm shrink-0">
                        🪙 ${credits}
                    </div>
                </div>

                <!-- Rychlá úprava kreditů -->
                <div class="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-800/80">
                    <div class="flex flex-wrap items-center gap-1.5">
                        <span class="text-[11px] text-slate-500 font-bold uppercase mr-1">Kredity:</span>
                        <button type="button" data-admin-action="adjust-credits" data-uid="${safeUid}" data-delta="-10"
                            class="px-2.5 py-1 rounded-lg bg-rose-950/70 hover:bg-rose-900 border border-rose-700/50 text-rose-200 text-xs font-bold transition">-10</button>
                        <button type="button" data-admin-action="adjust-credits" data-uid="${safeUid}" data-delta="10"
                            class="px-2.5 py-1 rounded-lg bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-700/50 text-emerald-200 text-xs font-bold transition">+10</button>
                        <button type="button" data-admin-action="adjust-credits" data-uid="${safeUid}" data-delta="50"
                            class="px-2.5 py-1 rounded-lg bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-700/50 text-emerald-200 text-xs font-bold transition">+50</button>
                        <button type="button" data-admin-action="adjust-credits" data-uid="${safeUid}" data-delta="100"
                            class="px-2.5 py-1 rounded-lg bg-amber-950/70 hover:bg-amber-900 border border-amber-600/50 text-amber-200 text-xs font-bold transition">+100</button>
                        <div class="flex items-center gap-1 ml-1">
                            <input type="number" min="0" value="${credits}" data-credits-input id="admin-credits-input-${safeUid}"
                                class="w-20 px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-violet-400">
                            <button type="button" data-admin-action="set-credits" data-uid="${safeUid}"
                                class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition">Nastavit</button>
                        </div>
                    </div>

                    <div class="flex flex-wrap items-center gap-1.5">
                        <button type="button" data-admin-action="edit-nickname" data-uid="${safeUid}"
                            class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition">
                            ✏️ Přezdívka
                        </button>
                        <button type="button" data-admin-action="edit-email" data-uid="${safeUid}"
                            class="px-2.5 py-1.5 rounded-lg bg-sky-950/80 hover:bg-sky-900 border border-sky-700/50 text-sky-200 text-xs font-semibold transition">
                            📧 E-mail
                        </button>
                        <button type="button" data-admin-action="reset-password" data-uid="${safeUid}"
                            class="px-2.5 py-1.5 rounded-lg bg-violet-950/80 hover:bg-violet-900 border border-violet-600/50 text-violet-200 text-xs font-semibold transition">
                            🔑 Reset hesla
                        </button>
                        ${userTables.map(t => `
                            <button type="button" data-admin-action="kick" data-table-id="${escapeHtml(t.tableId)}" data-uid="${safeUid}"
                                class="px-2.5 py-1.5 rounded-lg bg-amber-950/80 hover:bg-amber-900 border border-amber-600/50 text-amber-200 text-xs font-semibold transition">
                                👢 Vyhodit (${escapeHtml(t.name)})
                            </button>
                        `).join('')}
                        ${!isMe && !isUserAdmin ? (
                            u.banned
                                ? `<button type="button" data-admin-action="unban" data-uid="${safeUid}"
                                    class="px-2.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold transition">
                                    ✅ Odbanovat
                                </button>`
                                : `<button type="button" data-admin-action="ban" data-uid="${safeUid}"
                                    class="px-2.5 py-1.5 rounded-lg bg-rose-700/80 hover:bg-rose-600 text-white text-xs font-bold transition">
                                    🚫 Ban
                                </button>`
                        ) : ''}
                        ${!isMe && !isUserAdmin ? `
                            <button type="button" data-admin-action="delete-user" data-uid="${safeUid}"
                                class="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-rose-950 border border-slate-700 hover:border-rose-700 text-rose-300 text-xs font-semibold transition" title="Smazat profil z databáze">
                                🗑️
                            </button>
                        ` : ''}
                    </div>
                </div>
            </div>
        `;
    }).join('');
}

export function renderAdminTablesList() {
    const container = document.getElementById('admin-tables-list');
    if (!container || !state.isAdmin) return;

    bindAdminTablesEvents(container);
    chatDeleteTargets.clear();
    let delSeq = 0;

    container.innerHTML = FIXED_TABLES_CONFIG.map(cfg => {
        const room = state.fixedTablesMap?.[cfg.id];
        const safeTableId = escapeHtml(cfg.id);
        const safeIcon = escapeHtml(cfg.icon);
        const safeName = escapeHtml(cfg.name);

        if (!room) {
            return `
                <div class="bg-slate-950/70 border border-slate-800 rounded-2xl p-4">
                    <h4 class="font-bold text-white">${safeIcon} ${safeName}</h4>
                    <p class="text-xs text-slate-500 mt-1">Stůl se zatím inicializuje...</p>
                </div>
            `;
        }

        const players = Array.isArray(room.players) ? room.players : [];
        const spectators = Array.isArray(room.spectators) ? room.spectators : [];
        const chat = Array.isArray(room.chat) ? room.chat : [];
        const statusLabel = room.status === 'playing'
            ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">Probíhá hra</span>'
            : room.status === 'round_end'
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-violet-500/20 text-violet-300 border border-violet-500/40">Konec kola</span>'
                : '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Čeká / volno</span>';

        const isSlot = cfg.gameType === 'automat';
        const rtpPercent = Number(room.rtpPercent) || 80;
        const totalIn = Number(room.totalIn) || 0;
        const totalOut = Number(room.totalOut) || 0;
        const actualRtp = totalIn > 0 ? Math.round((totalOut / totalIn) * 100) : 0;
        const pot = Number(room.pot) || 0;
        const pendingWin = Number(room.slotState?.pendingWin) || 0;
        const bet = Number(room.bet ?? cfg.defaultBet) || 0;

        return `
            <div class="bg-slate-950/85 border border-slate-800 rounded-2xl p-4 space-y-3.5">
                <div class="flex flex-wrap items-center justify-between gap-3">
                    <div class="flex items-center gap-2.5 flex-wrap">
                        <span class="text-2xl">${safeIcon}</span>
                        <div>
                            <div class="flex items-center gap-2 flex-wrap">
                                <h4 class="font-extrabold text-white text-base">${safeName}</h4>
                                ${statusLabel}
                            </div>
                            <p class="text-xs text-slate-400 mt-0.5">
                                Sázka: <strong class="text-amber-300">${usesPokerBets(cfg.gameType) ? '2–20 (vlastní)' : bet} 🪙</strong>
                                ${isSlot
                                    ? ` • Aktuální výhra: <strong class="text-amber-300">${pendingWin} 🪙</strong>`
                                    : ` • Bank: <strong class="text-amber-300">${pot} 🪙</strong>`}
                                • Hráčů: <strong class="text-white">${players.length}</strong>
                                • Diváků: <strong class="text-white">${spectators.length}</strong>
                            </p>
                        </div>
                    </div>

                    <div class="flex items-center gap-2 flex-wrap">
                        <button type="button" data-admin-table-action="reset" data-table-id="${safeTableId}"
                            class="px-3 py-1.5 rounded-xl bg-amber-600/85 hover:bg-amber-500 text-white text-xs font-bold transition">
                            🔄 ${isSlot ? 'Reset automatu' : 'Reset stolu'}
                        </button>
                        <button type="button" data-admin-table-action="clear-chat" data-table-id="${safeTableId}"
                            class="px-3 py-1.5 rounded-xl bg-rose-950/80 hover:bg-rose-900 border border-rose-700/50 text-rose-200 text-xs font-bold transition">
                            🧹 Smazat chat
                        </button>
                    </div>
                </div>

                ${isSlot ? `
                    <div class="bg-slate-900/90 border border-violet-500/30 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
                        <div class="text-xs text-slate-300 space-y-0.5">
                            <p class="font-bold text-violet-300">⚙️ Nastavení návratnosti bodů (RTP %)</p>
                            <p class="text-slate-400">
                                Vloženo: <strong class="text-white">${totalIn} 🪙</strong> •
                                Vyplaceno: <strong class="text-white">${totalOut} 🪙</strong> •
                                Reálný poměr: <strong class="text-amber-300">${totalIn > 0 ? `${actualRtp} %` : '—'}</strong>
                            </p>
                        </div>
                        <div class="flex items-center gap-2">
                            <input type="number" id="admin-slot-rtp-input" min="10" max="200" value="${rtpPercent}"
                                class="w-20 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-bold text-center focus:outline-none focus:border-violet-400">
                            <span class="text-xs text-slate-400 font-bold">%</span>
                            <button type="button" data-admin-table-action="save-rtp" data-table-id="${safeTableId}"
                                class="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold transition">
                                Uložit
                            </button>
                        </div>
                    </div>
                ` : ''}

                <!-- Seznam hráčů a diváků -->
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div class="bg-slate-900/70 border border-slate-800 rounded-xl p-3 space-y-2">
                        <p class="font-bold text-slate-400 uppercase tracking-wider text-[10px]">Hráči (${players.length})</p>
                        ${players.length === 0
                            ? '<p class="text-slate-500 italic">Nikdo nesedí u stolu.</p>'
                            : `<div class="flex flex-wrap gap-1.5">${players.map(p => {
                                const liveUser = state.allUsersMap?.[p.uid];
                                const liveName = liveUser?.nickname || p.nickname || 'Hráč';
                                const liveAvatar = liveUser?.avatar || p.avatar || '😊';
                                return `
                                    <span class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 inline-flex items-center gap-1.5">
                                        ${escapeHtml(liveAvatar)} ${escapeHtml(liveName)}
                                        <button type="button" data-admin-table-action="kick" data-table-id="${safeTableId}" data-uid="${escapeHtml(p.uid)}" title="Vyhodit ze stolu" class="text-rose-400 hover:text-rose-200 font-bold">✕</button>
                                    </span>
                                `;
                            }).join('')}</div>`
                        }
                    </div>
                    <div class="bg-slate-900/70 border border-slate-800 rounded-xl p-3 space-y-2">
                        <p class="font-bold text-slate-400 uppercase tracking-wider text-[10px]">Diváci (${spectators.length})</p>
                        ${spectators.length === 0
                            ? '<p class="text-slate-500 italic">Žádní diváci.</p>'
                            : `<div class="flex flex-wrap gap-1.5">${spectators.map(s => {
                                const liveUser = state.allUsersMap?.[s.uid];
                                const liveName = liveUser?.nickname || s.nickname || 'Divák';
                                const liveAvatar = liveUser?.avatar || s.avatar || '👀';
                                return `
                                    <span class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 inline-flex items-center gap-1.5">
                                        ${escapeHtml(liveAvatar)} ${escapeHtml(liveName)}
                                        <button type="button" data-admin-table-action="kick" data-table-id="${safeTableId}" data-uid="${escapeHtml(s.uid)}" title="Vyhodit diváka" class="text-rose-400 hover:text-rose-200 font-bold">✕</button>
                                    </span>
                                `;
                            }).join('')}</div>`
                        }
                    </div>
                </div>

                <!-- Poslední zprávy chatu -->
                <div class="bg-slate-900/60 border border-slate-800 rounded-xl p-3 space-y-2">
                    <p class="font-bold text-slate-400 uppercase tracking-wider text-[10px]">Poslední zprávy chatu (${chat.length})</p>
                    <div class="max-h-36 overflow-y-auto space-y-1 pr-1">
                        ${chat.length === 0
                            ? '<p class="text-xs text-slate-500 italic">Chat je prázdný.</p>'
                            : chat.slice(-8).map((msg, i) => {
                                const realIdx = Math.max(0, chat.length - 8) + i;
                                const delKey = String(delSeq++);
                                chatDeleteTargets.set(delKey, {
                                    tableId: cfg.id,
                                    index: realIdx,
                                    time: msg?.time,
                                    sender: msg?.sender,
                                    text: msg?.text
                                });
                                return `
                                    <div class="flex items-center justify-between gap-2 text-xs bg-slate-950/70 rounded-lg px-2.5 py-1.5">
                                        <p class="truncate text-slate-300">
                                            <strong class="${msg?.system ? 'text-slate-500' : 'text-emerald-400'}">${escapeHtml(msg?.sender || 'Systém')}:</strong>
                                            ${escapeHtml(msg?.text || '')}
                                        </p>
                                        <button type="button" data-admin-table-action="delete-chat" data-del-key="${delKey}" title="Smazat zprávu"
                                            class="text-slate-500 hover:text-rose-400 shrink-0 transition">🗑️</button>
                                    </div>
                                `;
                            }).join('')
                        }
                    </div>
                </div>
            </div>
        `;
    }).join('');
}

export async function adminCopyUid(uid) {
    if (!uid) return;
    try {
        await navigator.clipboard.writeText(uid);
        showToast('UID zkopírováno do schránky.', 'success');
    } catch (_) {
        showToast(`UID: ${uid}`, 'info');
    }
}
window.adminCopyUid = adminCopyUid;

export async function adminAdjustUserCredits(uid, delta) {
    if (!state.isAdmin || !uid) return;
    const numericDelta = Number(delta);
    if (!Number.isFinite(numericDelta)) return;

    try {
        let updatedNick = null;
        let nextCredits = 0;
        await runTransaction(db, async (tx) => {
            const uRef = userDoc(uid);
            const uSnap = await tx.get(uRef);
            if (!uSnap.exists()) return;
            const uData = uSnap.data();
            updatedNick = uData.nickname || 'Hráč';
            nextCredits = Math.max(0, Math.floor((Number(uData.credits) || 0) + numericDelta));
            tx.update(uRef, { credits: nextCredits });
        });
        if (updatedNick !== null) {
            showToast(`Kredity hráče ${updatedNick} upraveny na ${nextCredits} 🪙.`, 'success');
        } else {
            showToast('Hráč nebyl v databázi nalezen.', 'error');
        }
    } catch (err) {
        console.error('Chyba úpravy kreditů:', err);
        showToast('Nepodařilo se upravit kredity.', 'error');
    }
}
window.adminAdjustUserCredits = adminAdjustUserCredits;

export async function adminSetUserCredits(uid, explicitValue) {
    if (!state.isAdmin || !uid) return;
    const raw = explicitValue !== undefined
        ? String(explicitValue).trim()
        : (document.getElementById(`admin-credits-input-${uid}`)?.value || '').trim();
    if (raw === '') {
        showToast('Zadej nezáporné číslo kreditů.', 'error');
        return;
    }

    const val = Math.floor(Number(raw));
    if (!Number.isFinite(val) || val < 0) {
        showToast('Zadej nezáporné číslo kreditů.', 'error');
        return;
    }

    try {
        let updatedNick = null;
        await runTransaction(db, async (tx) => {
            const uRef = userDoc(uid);
            const uSnap = await tx.get(uRef);
            if (!uSnap.exists()) return;
            updatedNick = uSnap.data().nickname || 'Hráč';
            tx.update(uRef, { credits: val });
        });
        if (updatedNick !== null) {
            showToast(`Kredity hráče ${updatedNick} nastaveny na ${val} 🪙.`, 'success');
        } else {
            showToast('Hráč nebyl v databázi nalezen.', 'error');
        }
    } catch (err) {
        console.error('Chyba nastavení kreditů:', err);
        showToast('Nepodařilo se nastavit kredity.', 'error');
    }
}
window.adminSetUserCredits = adminSetUserCredits;

export function openAdminEditNicknameModal(uid) {
    if (!state.isAdmin || !uid) return;
    const u = state.allUsersMap?.[uid];
    if (!u) return;

    openAdminActionModal({
        title: `Změnit přezdívku (${u.nickname || 'Hráč'})`,
        desc: 'Zadej novou přezdívku hráče (3–20 znaků). Změna se projeví okamžitě v lobby i u stolů.',
        showInput: true,
        inputLabel: 'Nová přezdívka',
        inputPlaceholder: 'Např. Petr99',
        inputValue: u.nickname || '',
        confirmText: 'Uložit přezdívku',
        confirmClass: 'bg-emerald-600 hover:bg-emerald-500 text-white',
        onConfirm: async (newNick) => {
            if (!state.isAdmin) return true;
            const trimmed = (newNick || '').trim();
            if (trimmed.length < 3 || trimmed.length > 20) {
                showToast('Přezdívka musí mít 3 až 20 znaků.', 'error');
                return false;
            }
            await writeUserUpdate(uid, { nickname: trimmed });
            showToast(`Přezdívka změněna na „${trimmed}“.`, 'success');
            return true;
        }
    });
}
window.openAdminEditNicknameModal = openAdminEditNicknameModal;

export function openAdminEditEmailModal(uid) {
    if (!state.isAdmin || !uid) return;
    const u = state.allUsersMap?.[uid];
    if (!u) return;

    openAdminActionModal({
        title: `📧 Upravit e-mail (${u.nickname || 'Hráč'})`,
        desc: 'Pozor: bez backend serveru (Cloud Functions) se tímto změní pouze e-mail zobrazený ve Firestore. Přihlašovací e-mail změň také ve Firebase Console → Authentication → Users (UID si zkopíruješ ikonou 📋).',
        showInput: true,
        inputLabel: 'E-mail hráče',
        inputPlaceholder: 'napr. hrac@seznam.cz',
        inputValue: u.email || '',
        confirmText: 'Uložit e-mail v databázi',
        confirmClass: 'bg-sky-600 hover:bg-sky-500 text-white',
        onConfirm: async (newEmail) => {
            if (!state.isAdmin) return true;
            const clean = (newEmail || '').trim().toLowerCase();
            if (!EMAIL_RE.test(clean)) {
                showToast('Zadej platnou e-mailovou adresu.', 'error');
                return false;
            }
            await writeUserUpdate(uid, { email: clean });
            showToast(`E-mail v databázi upraven na „${clean}“. Pro přihlášení ho změň i ve Firebase Authentication.`, 'info');
            return true;
        }
    });
}
window.openAdminEditEmailModal = openAdminEditEmailModal;

export function openAdminResetPasswordModal(uid) {
    if (!state.isAdmin || !uid) return;
    const u = state.allUsersMap?.[uid];
    if (!u) return;

    openAdminActionModal({
        title: `🔑 Odeslat reset hesla (${u.nickname || 'Hráč'})`,
        desc: 'Firebase pošle uživateli na jeho přihlašovací e-mail oficiální odkaz, přes který si nastaví nové heslo. Ověř, že adresa odpovídá e-mailu ve Firebase Authentication.',
        showInput: true,
        inputLabel: 'Přihlašovací e-mail uživatele',
        inputPlaceholder: 'napr. hrac@seznam.cz',
        inputValue: u.email || '',
        confirmText: 'Odeslat odkaz na reset',
        confirmClass: 'bg-violet-600 hover:bg-violet-500 text-white',
        onConfirm: async (emailValue) => {
            if (!state.isAdmin) return true;
            const targetEmail = (emailValue || '').trim().toLowerCase();
            if (!EMAIL_RE.test(targetEmail)) {
                showToast('Zadej platnou e-mailovou adresu.', 'error');
                return false;
            }
            try {
                await sendPasswordResetEmail(auth, targetEmail);
                showToast(`Odkaz pro reset hesla byl odeslán na ${targetEmail}.`, 'success');
                return true;
            } catch (err) {
                console.error('Chyba resetu hesla:', err);
                const code = err?.code || '';
                if (code === 'auth/invalid-email') {
                    showToast('Neplatný formát e-mailové adresy.', 'error');
                } else if (code === 'auth/user-not-found') {
                    showToast('Uživatel s tímto e-mailem nebyl ve Firebase Authentication nalezen.', 'error');
                } else if (code === 'auth/too-many-requests') {
                    showToast('Příliš mnoho požadavků — zkus to za chvíli.', 'error');
                } else {
                    showToast('Nepodařilo se odeslat e-mail pro reset hesla.', 'error');
                }
                return false;
            }
        }
    });
}
window.openAdminResetPasswordModal = openAdminResetPasswordModal;

export function openAdminBanModal(uid) {
    if (!state.isAdmin || !uid || uid === state.currentUser?.uid || state.adminUids?.has(uid)) return;
    const u = state.allUsersMap?.[uid];
    if (!u) return;

    openAdminActionModal({
        title: `🚫 Zabanovat hráče ${u.nickname || 'Hráč'}`,
        desc: 'Hráč bude okamžitě odpojen ze všech stolů a zablokován na obrazovce banu.',
        showInput: true,
        inputLabel: 'Důvod blokace (zobrazí se hráči)',
        inputPlaceholder: 'Např. Porušení pravidel klubu',
        inputValue: 'Porušení pravidel klubu.',
        confirmText: 'Potvrdit Ban',
        confirmClass: 'bg-rose-600 hover:bg-rose-500 text-white',
        onConfirm: async (reason) => {
            if (!state.isAdmin || uid === state.currentUser?.uid || state.adminUids?.has(uid)) return true;
            const cleanReason = (reason || '').trim() || 'Porušení pravidel klubu.';
            const nick = u.nickname || 'Hráč';

            await writeUserUpdate(uid, { banned: true, banReason: cleanReason });

            let kickFailed = false;
            const tables = findUserCurrentTables(uid);
            for (const t of tables) {
                try {
                    await removePlayerFromTableById(t.tableId, uid, `${nick} byl odstraněn správcem.`);
                } catch (err) {
                    kickFailed = true;
                    console.error(`Chyba odebrání zabanovaného hráče ze stolu ${t.tableId}:`, err);
                }
            }

            if (kickFailed) {
                showToast(`Hráč ${nick} byl zabanován, ale ze stolu ho odeber ručně.`, 'info');
            } else {
                showToast(`Hráč ${nick} byl zabanován.`, 'info');
            }
            return true;
        }
    });
}
window.openAdminBanModal = openAdminBanModal;

export async function adminUnbanUser(uid) {
    if (!state.isAdmin || !uid) return;
    try {
        const u = state.allUsersMap?.[uid];
        await writeUserUpdate(uid, { banned: false, banReason: '' });
        showToast(`Hráč ${u?.nickname || uid} byl odbanován.`, 'success');
    } catch (err) {
        console.error('Chyba odbanování:', err);
        showToast('Nepodařilo se odbanovat hráče.', 'error');
    }
}
window.adminUnbanUser = adminUnbanUser;

export function openAdminDeleteUserModal(uid) {
    if (!state.isAdmin || !uid || uid === state.currentUser?.uid || state.adminUids?.has(uid)) return;
    const u = state.allUsersMap?.[uid];
    if (!u) return;

    openAdminActionModal({
        title: `🗑️ Smazat účet ${u.nickname || 'Hráč'}`,
        desc: 'Tato akce odstraní profil hráče z databáze Firestore a okamžitě ho odhlásí ze hry. Pokud chceš smazat i jeho přihlašovací e-mail, odstraň ho také ve Firebase Console → Authentication.',
        confirmText: 'Trvale smazat profil',
        confirmClass: 'bg-rose-600 hover:bg-rose-500 text-white',
        onConfirm: async () => {
            if (!state.isAdmin || uid === state.currentUser?.uid || state.adminUids?.has(uid)) return true;
            const nick = u.nickname || 'Hráč';
            const tables = findUserCurrentTables(uid);
            for (const t of tables) {
                await removePlayerFromTableById(t.tableId, uid, `${nick} byl odstraněn správcem.`);
            }
            await deleteUserRecord(uid);
            showToast(`Profil hráče ${nick} byl smazán.`, 'info');
            return true;
        }
    });
}
window.openAdminDeleteUserModal = openAdminDeleteUserModal;

export async function adminKickFromTable(tableId, targetUid) {
    if (!state.isAdmin || !tableId || !targetUid) return;
    try {
        const targetName = state.allUsersMap?.[targetUid]?.nickname || 'Hráč';
        await removePlayerFromTableById(tableId, targetUid, `🛡️ ${targetName} byl odebrán od stolu správcem.`);
        showToast(`${targetName} byl odebrán od stolu.`, 'info');
    } catch (err) {
        console.error('Chyba vyhození ze stolu:', err);
        showToast('Nepodařilo se odebrat hráče ze stolu.', 'error');
    }
}
window.adminKickFromTable = adminKickFromTable;

export async function adminSaveSlotRtp() {
    if (!state.isAdmin) return;
    const input = document.getElementById('admin-slot-rtp-input');
    const raw = (input?.value || '').trim();
    if (raw === '') {
        showToast('Návratnost (RTP) musí být v rozmezí 10 % až 200 %.', 'error');
        return;
    }

    const val = Math.round(Number(raw));
    if (!Number.isFinite(val) || val < 10 || val > 200) {
        showToast('Návratnost (RTP) musí být v rozmezí 10 % až 200 %.', 'error');
        return;
    }
    try {
        await writeRoomUpdate('table_automat', { rtpPercent: val });
        showToast(`Nastavení automatu uloženo: RTP ${val} %.`, 'success');
    } catch (err) {
        console.error('Chyba uložení RTP:', err);
        showToast('Nepodařilo se uložit nastavení RTP.', 'error');
    }
}
window.adminSaveSlotRtp = adminSaveSlotRtp;

export async function openAdminResetModal(tableId) {
    if (!state.isAdmin || !tableId) return;
    let room;
    try {
        room = await readRoom(tableId);
    } catch (err) {
        console.error('Chyba načtení stolu pro reset:', err);
        showToast('Stůl se nepodařilo načíst.', 'error');
        return;
    }

    if (!room) {
        showToast('Stůl nebyl nalezen.', 'error');
        return;
    }

    if (room.gameType === 'automat') {
        const pendingWin = Number(room.slotState?.pendingWin) || 0;
        const activePlayer = Array.isArray(room.players) ? (room.players[0] || null) : null;
        const activeNick = activePlayer
            ? (state.allUsersMap?.[activePlayer.uid]?.nickname || activePlayer.nickname || 'Hráč')
            : '';

        openAdminActionModal({
            title: '🔄 Resetovat Výherní automat',
            desc: 'Uvolní aktivního hráče i publikum a vrátí válce do výchozího stavu. Statistiky celkových vkladů/výher i nastavené RTP zůstanou zachovány.',
            showCheckbox: Boolean(activePlayer && pendingWin > 0),
            checkboxLabel: `Připsat nevyzvednutou výhru (${pendingWin} 🪙) hráči ${activeNick}`,
            checkboxChecked: true,
            confirmText: 'Resetovat automat',
            confirmClass: 'bg-amber-600 hover:bg-amber-500 text-white',
            onConfirm: async (_, shouldRefund) => {
                if (!state.isAdmin) return true;
                await runTransaction(db, async (tx) => {
                    const ref = roomDoc(tableId);
                    const snap = await tx.get(ref);
                    if (!snap.exists()) return;
                    const latest = snap.data();

                    const latestActive = Array.isArray(latest.players) ? (latest.players[0] || null) : null;
                    const latestPending = Number(latest.slotState?.pendingWin) || 0;
                    let nextTotalOut = Number(latest.totalOut) || 0;

                    if (shouldRefund && latestActive?.uid && latestPending > 0) {
                        const uRef = userDoc(latestActive.uid);
                        const uSnap = await tx.get(uRef);
                        if (uSnap.exists()) {
                            const uData = uSnap.data();
                            tx.update(uRef, {
                                credits: (Number(uData.credits) || 0) + latestPending,
                                wins: (Number(uData.wins) || 0) + 1
                            });
                            nextTotalOut += latestPending;
                        }
                    }

                    const baseChat = Array.isArray(latest.chat) ? latest.chat : [];
                    const chat = [...baseChat.slice(-38), {
                        sender: 'Systém',
                        text: '🛡️ Automat byl resetován správcem.',
                        time: Date.now(),
                        system: true
                    }];

                    tx.update(ref, {
                        status: 'waiting',
                        pot: 0,
                        players: [],
                        spectators: [],
                        hostUid: null,
                        gameState: null,
                        seatHeartbeats: {},
                        totalOut: nextTotalOut,
                        slotState: createDefaultSlotState(Number(latest.bet) || 2),
                        chat
                    });
                });
                showToast('Výherní automat byl resetován.', 'success');
                return true;
            }
        });
        return;
    }

    const pot = Number(room.pot) || 0;
    const players = Array.isArray(room.players) ? room.players : [];
    const isActivePhase = room.status === 'playing';
    const hasActivePot = isActivePhase && pot > 0 && players.length > 0;
    const hasPokerBets = usesPokerBets(room.gameType) && Boolean(room.gameState?.bets && typeof room.gameState.bets === 'object');

    openAdminActionModal({
        title: `🔄 Resetovat stůl: ${room.name || tableId}`,
        desc: 'Odebere všechny hráče i diváky ze stolu a připraví ho na nové kolo.',
        showCheckbox: hasActivePot,
        checkboxLabel: hasPokerBets
            ? `Vrátit sedícím hráčům jejich kryté sázky z banku (${pot} 🪙)`
            : `Rozdělit a vrátit aktuální bank (${pot} 🪙) sedícím hráčům`,
        checkboxChecked: true,
        confirmText: 'Resetovat stůl',
        confirmClass: 'bg-amber-600 hover:bg-amber-500 text-white',
        onConfirm: async (_, shouldRefund) => {
            if (!state.isAdmin) return true;
            let roomName = room.name || tableId;
            await runTransaction(db, async (tx) => {
                const ref = roomDoc(tableId);
                const snap = await tx.get(ref);
                if (!snap.exists()) return;
                const latest = snap.data();
                roomName = latest.name || roomName;

                const latestPlayers = Array.isArray(latest.players) ? latest.players : [];
                const latestPot = Number(latest.pot) || 0;
                const latestActivePhase = latest.status === 'playing';
                const latestActivePot = latestActivePhase && latestPot > 0 && latestPlayers.length > 0;

                if (shouldRefund && latestActivePot) {
                    const latestBetsMap = (usesPokerBets(latest.gameType) && latest.gameState?.bets && typeof latest.gameState.bets === 'object')
                        ? latest.gameState.bets
                        : null;
                    const base = Math.floor(latestPot / latestPlayers.length);
                    const remainder = latestPot % latestPlayers.length;

                    const refundMap = new Map();
                    latestPlayers.forEach((p, idx) => {
                        if (!p?.uid) return;
                        const rawAmount = latestBetsMap
                            ? Math.floor(Math.max(0, Number(latestBetsMap[p.uid]) || 0))
                            : (base + (idx === 0 ? remainder : 0));
                        if (rawAmount > 0) {
                            refundMap.set(p.uid, (refundMap.get(p.uid) || 0) + rawAmount);
                        }
                    });

                    const refunds = Array.from(refundMap.entries()).map(([uid, amount]) => ({ uid, amount }));
                    const uSnaps = await Promise.all(refunds.map(r => tx.get(userDoc(r.uid))));
                    refunds.forEach((r, idx) => {
                        const uSnap = uSnaps[idx];
                        if (!uSnap.exists()) return;
                        tx.update(userDoc(r.uid), {
                            credits: (Number(uSnap.data().credits) || 0) + r.amount
                        });
                    });
                }

                const baseChat = Array.isArray(latest.chat) ? latest.chat : [];
                const chat = [...baseChat.slice(-38), {
                    sender: 'Systém',
                    text: '🛡️ Stůl byl resetován správcem.',
                    time: Date.now(),
                    system: true
                }];

                tx.update(ref, {
                    status: 'waiting',
                    pot: 0,
                    players: [],
                    spectators: [],
                    hostUid: null,
                    gameState: null,
                    seatHeartbeats: {},
                    ...(usesPokerBets(latest.gameType) ? { playerBets: {}, readyUids: [] } : {}),
                    chat
                });
            });
            showToast(`Stůl ${roomName} byl resetován.`, 'success');
            return true;
        }
    });
}
window.openAdminResetModal = openAdminResetModal;

export function adminClearChat(tableId) {
    if (!state.isAdmin || !tableId) return;
    openAdminActionModal({
        title: '🧹 Promazat chat stolu',
        desc: 'Opravdu chceš smazat všechny zprávy v chatu tohoto stolu?',
        confirmText: 'Smazat chat',
        confirmClass: 'bg-rose-600 hover:bg-rose-500 text-white',
        onConfirm: async () => {
            if (!state.isAdmin) return true;
            await writeRoomUpdate(tableId, {
                chat: [{
                    sender: 'Systém',
                    text: 'Chat byl promazán správcem.',
                    time: Date.now(),
                    system: true
                }]
            });
            showToast('Chat byl promazán.', 'info');
            return true;
        }
    });
}
window.adminClearChat = adminClearChat;

export async function adminDeleteChatMessage(tableId, msgIndex, expectedMsg = null) {
    if (!state.isAdmin || !tableId) return;
    try {
        let deleted = false;
        await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const latest = snap.data();
            if (!Array.isArray(latest.chat)) return;

            let targetIdx = -1;
            if (expectedMsg && typeof expectedMsg === 'object') {
                const matches = (m) =>
                    m &&
                    m.time === expectedMsg.time &&
                    m.sender === expectedMsg.sender &&
                    m.text === expectedMsg.text;
                if (msgIndex >= 0 && msgIndex < latest.chat.length && matches(latest.chat[msgIndex])) {
                    targetIdx = msgIndex;
                } else {
                    targetIdx = latest.chat.findIndex(matches);
                }
            } else if (Number.isInteger(msgIndex) && msgIndex >= 0 && msgIndex < latest.chat.length) {
                targetIdx = msgIndex;
            }

            if (targetIdx === -1) return;
            const nextChat = [...latest.chat];
            nextChat.splice(targetIdx, 1);
            tx.update(ref, { chat: nextChat });
            deleted = true;
        });
        if (deleted) {
            showToast('Zpráva byla smazána.', 'info');
        } else {
            showToast('Zpráva už byla mezitím odstraněna nebo posunuta.', 'info');
        }
    } catch (err) {
        console.error('Chyba mazání zprávy:', err);
        showToast('Nepodařilo se smazat zprávu.', 'error');
    }
}
window.adminDeleteChatMessage = adminDeleteChatMessage;