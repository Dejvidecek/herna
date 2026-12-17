import {
    readRoom,
    readUser,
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

export function openAdminModal() {
    if (!state.isAdmin) {
        showToast("Přístup do Admin Panelu mají pouze správci.", "error");
        return;
    }
    document.getElementById('admin-modal').classList.remove('hidden');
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
        usersBtn.className = 'px-4 py-2.5 text-sm font-bold border-b-2 border-violet-400 text-violet-300 transition';
        tablesBtn.className = 'px-4 py-2.5 text-sm font-bold border-b-2 border-transparent text-slate-400 hover:text-white transition';
        usersPanel.classList.remove('hidden');
        tablesPanel.classList.add('hidden');
        renderAdminUsersList();
    } else {
        tablesBtn.className = 'px-4 py-2.5 text-sm font-bold border-b-2 border-violet-400 text-violet-300 transition';
        usersBtn.className = 'px-4 py-2.5 text-sm font-bold border-b-2 border-transparent text-slate-400 hover:text-white transition';
        tablesPanel.classList.remove('hidden');
        usersPanel.classList.add('hidden');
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
    document.getElementById('admin-action-title').textContent = title;
    document.getElementById('admin-action-desc').textContent = desc;

    const inputWrap = document.getElementById('admin-action-input-wrap');
    const inputEl = document.getElementById('admin-action-input');
    if (showInput) {
        inputWrap.classList.remove('hidden');
        document.getElementById('admin-action-input-label').textContent = inputLabel;
        inputEl.placeholder = inputPlaceholder;
        inputEl.value = inputValue;
    } else {
        inputWrap.classList.add('hidden');
        inputEl.value = '';
    }

    const cbWrap = document.getElementById('admin-action-checkbox-wrap');
    const cbEl = document.getElementById('admin-action-checkbox');
    if (showCheckbox) {
        cbWrap.classList.remove('hidden');
        document.getElementById('admin-action-checkbox-label').textContent = checkboxLabel;
        cbEl.checked = checkboxChecked;
    } else {
        cbWrap.classList.add('hidden');
    }

    const confirmBtn = document.getElementById('confirm-admin-action-btn');
    confirmBtn.textContent = confirmText;
    confirmBtn.disabled = false;
    confirmBtn.className = `flex-1 py-2.5 rounded-xl font-bold text-sm transition shadow-lg ${confirmClass}`;

    state.pendingAdminConfirmHandler = onConfirm;
    document.getElementById('admin-action-modal').classList.remove('hidden');
    if (showInput) {
        setTimeout(() => inputEl.focus(), 50);
    }
}

export function closeAdminActionModal() {
    state.pendingAdminConfirmHandler = null;
    document.getElementById('admin-action-modal')?.classList.add('hidden');
}

function findUserCurrentTable(uid) {
    for (const cfg of FIXED_TABLES_CONFIG) {
        const room = state.fixedTablesMap[cfg.id];
        if (!room) continue;
        if ((room.players || []).some(p => p.uid === uid)) {
            return { tableId: cfg.id, name: cfg.name, role: 'Hráč' };
        }
        if ((room.spectators || []).some(s => s.uid === uid)) {
            return { tableId: cfg.id, name: cfg.name, role: 'Divák' };
        }
    }
    return null;
}

export function renderAdminUsersList() {
    const list = document.getElementById('admin-users-list');
    const countEl = document.getElementById('admin-users-count');
    if (!list || !state.isAdmin) return;

    const allUsers = Object.values(state.allUsersMap);
    if (countEl) countEl.textContent = allUsers.length;

    const query = (document.getElementById('admin-user-search')?.value || '').trim().toLowerCase();
    const filter = document.getElementById('admin-user-filter')?.value || 'all';

    const filtered = allUsers.filter(u => {
        const atTable = Boolean(findUserCurrentTable(u.uid));
        if (filter === 'active' && u.banned) return false;
        if (filter === 'banned' && !u.banned) return false;
        if (filter === 'at_table' && !atTable) return false;

        if (!query) return true;
        return (u.nickname || '').toLowerCase().includes(query)
            || (u.email || '').toLowerCase().includes(query)
            || (u.uid || '').toLowerCase().includes(query);
    }).sort((a, b) => {
        const aAdmin = state.adminUids.has(a.uid) ? 1 : 0;
        const bAdmin = state.adminUids.has(b.uid) ? 1 : 0;
        if (aAdmin !== bAdmin) return bAdmin - aAdmin;
        return (b.credits || 0) - (a.credits || 0);
    });

    if (filtered.length === 0) {
        list.innerHTML = '<p class="text-sm text-slate-500 text-center py-8 bg-slate-950/60 border border-slate-800 rounded-2xl">Žádní hráči neodpovídají zvolenému filtru.</p>';
        return;
    }

    list.innerHTML = filtered.map(u => {
        const safeUid = escapeHtml(u.uid);
        const isUserAdmin = state.adminUids.has(u.uid);
        const isMe = state.currentUser?.uid === u.uid;
        const tableInfo = findUserCurrentTable(u.uid);
        const credits = u.credits || 0;

        return `
            <div class="bg-slate-950/80 border ${u.banned ? 'border-rose-700/70' : 'border-slate-800'} rounded-2xl p-4 space-y-3">
                <div class="flex flex-wrap items-start justify-between gap-3">
                    <div class="flex items-center gap-3 min-w-0">
                        <span class="w-11 h-11 rounded-xl bg-slate-900 border border-slate-700 flex items-center justify-center text-2xl shrink-0">
                            ${u.avatar || '😎'}
                        </span>
                        <div class="min-w-0">
                            <div class="flex items-center gap-1.5 flex-wrap">
                                <h4 class="font-extrabold text-white text-sm sm:text-base truncate">${escapeHtml(u.nickname || 'Hráč')}</h4>
                                ${isUserAdmin ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-violet-600/30 border border-violet-500/50 text-violet-200">🛡️ Admin</span>' : ''}
                                ${isMe ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-600/20 border border-emerald-500/40 text-emerald-300">Ty</span>' : ''}
                                ${u.banned ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-900/70 border border-rose-500/60 text-rose-200">🚫 Zabanován</span>' : ''}
                                ${tableInfo ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 border border-amber-500/40 text-amber-200">${escapeHtml(tableInfo.name)} (${tableInfo.role})</span>` : ''}
                            </div>
                            <p class="text-[11px] text-slate-400 truncate mt-0.5">
                                ${u.email ? `${escapeHtml(u.email)} • ` : ''}UID: <span class="font-mono text-slate-500">${safeUid}</span>
                            </p>
                            <p class="text-[11px] text-slate-500 mt-0.5">
                                Výhry: <strong class="text-slate-300">${u.wins || 0}</strong> • Odehráno: <strong class="text-slate-300">${u.gamesPlayed || 0}</strong>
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
                        <button type="button" onclick="adminAdjustUserCredits('${safeUid}', -10)"
                            class="px-2.5 py-1 rounded-lg bg-rose-950/70 hover:bg-rose-900 border border-rose-700/50 text-rose-200 text-xs font-bold transition">-10</button>
                        <button type="button" onclick="adminAdjustUserCredits('${safeUid}', 10)"
                            class="px-2.5 py-1 rounded-lg bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-700/50 text-emerald-200 text-xs font-bold transition">+10</button>
                        <button type="button" onclick="adminAdjustUserCredits('${safeUid}', 50)"
                            class="px-2.5 py-1 rounded-lg bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-700/50 text-emerald-200 text-xs font-bold transition">+50</button>
                        <button type="button" onclick="adminAdjustUserCredits('${safeUid}', 100)"
                            class="px-2.5 py-1 rounded-lg bg-amber-950/70 hover:bg-amber-900 border border-amber-600/50 text-amber-200 text-xs font-bold transition">+100</button>
                        <div class="flex items-center gap-1 ml-1">
                            <input type="number" min="0" value="${credits}" id="admin-credits-input-${safeUid}"
                                class="w-20 px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-violet-400">
                            <button type="button" onclick="adminSetUserCredits('${safeUid}')"
                                class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition">Nastavit</button>
                        </div>
                    </div>

                    <div class="flex flex-wrap items-center gap-1.5">
                        <button type="button" onclick="openAdminEditNicknameModal('${safeUid}')"
                            class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition">
                            ✏️ Přezdívka
                        </button>
                        ${tableInfo ? `
                            <button type="button" onclick="adminKickFromTable('${tableInfo.tableId}', '${safeUid}')"
                                class="px-2.5 py-1.5 rounded-lg bg-amber-950/80 hover:bg-amber-900 border border-amber-600/50 text-amber-200 text-xs font-semibold transition">
                                👢 Vyhodit ze stolu
                            </button>
                        ` : ''}
                        ${!isMe && !isUserAdmin ? (
                            u.banned
                                ? `<button type="button" onclick="adminUnbanUser('${safeUid}')"
                                    class="px-2.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold transition">
                                    ✅ Odbanovat
                                </button>`
                                : `<button type="button" onclick="openAdminBanModal('${safeUid}')"
                                    class="px-2.5 py-1.5 rounded-lg bg-rose-700/80 hover:bg-rose-600 text-white text-xs font-bold transition">
                                    🚫 Ban
                                </button>`
                        ) : ''}
                        ${!isMe && !isUserAdmin ? `
                            <button type="button" onclick="openAdminDeleteUserModal('${safeUid}')"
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

    container.innerHTML = FIXED_TABLES_CONFIG.map(cfg => {
        const room = state.fixedTablesMap[cfg.id];
        if (!room) {
            return `
                <div class="bg-slate-950/70 border border-slate-800 rounded-2xl p-4">
                    <h4 class="font-bold text-white">${cfg.icon} ${cfg.name}</h4>
                    <p class="text-xs text-slate-500 mt-1">Stůl se zatím inicializuje...</p>
                </div>
            `;
        }

        const players = room.players || [];
        const spectators = room.spectators || [];
        const chat = room.chat || [];
        const statusLabel = room.status === 'playing'
            ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">Probíhá hra</span>'
            : room.status === 'round_end'
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-violet-500/20 text-violet-300 border border-violet-500/40">Konec kola</span>'
                : '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Čeká / volno</span>';

        const isSlot = cfg.gameType === 'automat';
        const rtpPercent = Number(room.rtpPercent) || 80;
        const totalIn = room.totalIn || 0;
        const totalOut = room.totalOut || 0;
        const actualRtp = totalIn > 0 ? Math.round((totalOut / totalIn) * 100) : 0;

        return `
            <div class="bg-slate-950/85 border border-slate-800 rounded-2xl p-4 space-y-3.5">
                <div class="flex flex-wrap items-center justify-between gap-3">
                    <div class="flex items-center gap-2.5 flex-wrap">
                        <span class="text-2xl">${cfg.icon}</span>
                        <div>
                            <div class="flex items-center gap-2 flex-wrap">
                                <h4 class="font-extrabold text-white text-base">${cfg.name}</h4>
                                ${statusLabel}
                            </div>
                            <p class="text-xs text-slate-400 mt-0.5">
                                Sázka: <strong class="text-amber-300">${cfg.gameType === 'kostky' ? '2–20 (vlastní)' : (room.bet ?? cfg.defaultBet)} 🪙</strong>
                                ${isSlot
                                    ? ` • Aktuální výhra: <strong class="text-amber-300">${room.slotState?.pendingWin || 0} 🪙</strong>`
                                    : ` • Bank: <strong class="text-amber-300">${room.pot || 0} 🪙</strong>`}
                                • Hráčů: <strong class="text-white">${players.length}</strong>
                                • Diváků: <strong class="text-white">${spectators.length}</strong>
                            </p>
                        </div>
                    </div>

                    <div class="flex items-center gap-2 flex-wrap">
                        <button type="button" onclick="openAdminResetModal('${cfg.id}')"
                            class="px-3 py-1.5 rounded-xl bg-amber-600/85 hover:bg-amber-500 text-white text-xs font-bold transition">
                            🔄 ${isSlot ? 'Reset automatu' : 'Reset stolu'}
                        </button>
                        <button type="button" onclick="adminClearChat('${cfg.id}')"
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
                            <button type="button" onclick="adminSaveSlotRtp()"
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
                                const liveName = state.allUsersMap[p.uid]?.nickname || p.nickname;
                                return `
                                    <span class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 inline-flex items-center gap-1.5">
                                        ${p.avatar || '😎'} ${escapeHtml(liveName)}
                                        <button type="button" onclick="adminKickFromTable('${cfg.id}', '${escapeHtml(p.uid)}')" title="Vyhodit ze stolu" class="text-rose-400 hover:text-rose-200 font-bold">✕</button>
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
                                const liveName = state.allUsersMap[s.uid]?.nickname || s.nickname;
                                return `
                                    <span class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 inline-flex items-center gap-1.5">
                                        ${s.avatar || '👀'} ${escapeHtml(liveName)}
                                        <button type="button" onclick="adminKickFromTable('${cfg.id}', '${escapeHtml(s.uid)}')" title="Vyhodit diváka" class="text-rose-400 hover:text-rose-200 font-bold">✕</button>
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
                                return `
                                    <div class="flex items-center justify-between gap-2 text-xs bg-slate-950/70 rounded-lg px-2.5 py-1.5">
                                        <p class="truncate text-slate-300">
                                            <strong class="${msg.system ? 'text-slate-500' : 'text-emerald-400'}">${escapeHtml(msg.sender)}:</strong>
                                            ${escapeHtml(msg.text)}
                                        </p>
                                        <button type="button" onclick="adminDeleteChatMessage('${cfg.id}', ${realIdx})" title="Smazat zprávu"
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

export async function adminAdjustUserCredits(uid, delta) {
    if (!state.isAdmin) return;
    try {
        const uData = await readUser(uid);
        if (!uData) return;
        const nextCredits = Math.max(0, (uData.credits || 0) + Number(delta));
        await writeUserUpdate(uid, { credits: nextCredits });
        showToast(`Kredity hráče ${uData.nickname} upraveny na ${nextCredits} 🪙.`, "success");
    } catch (err) {
        console.error("Chyba úpravy kreditů:", err);
        showToast("Nepodařilo se upravit kredity.", "error");
    }
}
window.adminAdjustUserCredits = adminAdjustUserCredits;

export async function adminSetUserCredits(uid) {
    if (!state.isAdmin) return;
    const input = document.getElementById(`admin-credits-input-${uid}`);
    const val = Math.floor(Number(input?.value));
    if (!Number.isFinite(val) || val < 0) {
        showToast("Zadej nezáporné číslo kreditů.", "error");
        return;
    }
    try {
        const uData = await readUser(uid);
        if (!uData) return;
        await writeUserUpdate(uid, { credits: val });
        showToast(`Kredity hráče ${uData.nickname} nastaveny na ${val} 🪙.`, "success");
    } catch (err) {
        console.error("Chyba nastavení kreditů:", err);
        showToast("Nepodařilo se nastavit kredity.", "error");
    }
}
window.adminSetUserCredits = adminSetUserCredits;

export function openAdminEditNicknameModal(uid) {
    if (!state.isAdmin) return;
    const u = state.allUsersMap[uid];
    if (!u) return;

    openAdminActionModal({
        title: `Změnit přezdívku (${u.nickname})`,
        desc: 'Zadej novou přezdívku hráče (3–20 znaků). Změna se projeví okamžitě v lobby i u stolů.',
        showInput: true,
        inputLabel: 'Nová přezdívka',
        inputPlaceholder: 'Např. Petr99',
        inputValue: u.nickname || '',
        confirmText: 'Uložit přezdívku',
        confirmClass: 'bg-emerald-600 hover:bg-emerald-500 text-white',
        onConfirm: async (newNick) => {
            const trimmed = (newNick || '').trim();
            if (trimmed.length < 3 || trimmed.length > 20) {
                showToast("Přezdívka musí mít 3 až 20 znaků.", "error");
                return false;
            }
            await writeUserUpdate(uid, { nickname: trimmed });
            showToast(`Přezdívka změněna na „${trimmed}“.`, "success");
            return true;
        }
    });
}
window.openAdminEditNicknameModal = openAdminEditNicknameModal;

export function openAdminBanModal(uid) {
    if (!state.isAdmin || uid === state.currentUser?.uid || state.adminUids.has(uid)) return;
    const u = state.allUsersMap[uid];
    if (!u) return;

    openAdminActionModal({
        title: `🚫 Zabanovat hráče ${u.nickname}`,
        desc: 'Hráč bude okamžitě odpojen ze všech stolů a zablokován na obrazovce banu.',
        showInput: true,
        inputLabel: 'Důvod blokace (zobrazí se hráči)',
        inputPlaceholder: 'Např. Porušení pravidel klubu',
        inputValue: 'Porušení pravidel klubu.',
        confirmText: 'Potvrdit Ban',
        confirmClass: 'bg-rose-600 hover:bg-rose-500 text-white',
        onConfirm: async (reason) => {
            const cleanReason = (reason || '').trim() || 'Porušení pravidel klubu.';
            const tableInfo = findUserCurrentTable(uid);
            if (tableInfo) {
                await removePlayerFromTableById(tableInfo.tableId, uid, `${u.nickname} byl odstraněn správcem.`);
            }
            await writeUserUpdate(uid, { banned: true, banReason: cleanReason });
            showToast(`Hráč ${u.nickname} byl zabanován.`, "info");
            return true;
        }
    });
}
window.openAdminBanModal = openAdminBanModal;

export async function adminUnbanUser(uid) {
    if (!state.isAdmin) return;
    try {
        const u = state.allUsersMap[uid];
        await writeUserUpdate(uid, { banned: false, banReason: '' });
        showToast(`Hráč ${u?.nickname || uid} byl odbanován.`, "success");
    } catch (err) {
        console.error("Chyba odbanování:", err);
        showToast("Nepodařilo se odbanovat hráče.", "error");
    }
}
window.adminUnbanUser = adminUnbanUser;

export function openAdminDeleteUserModal(uid) {
    if (!state.isAdmin || uid === state.currentUser?.uid || state.adminUids.has(uid)) return;
    const u = state.allUsersMap[uid];
    if (!u) return;

    openAdminActionModal({
        title: `🗑️ Smazat účet ${u.nickname}`,
        desc: 'Tato akce odstraní profil hráče z databáze Firestore a okamžitě ho odhlásí ze hry. Pokud chceš smazat i jeho přihlašovací e-mail, odstraň ho také ve Firebase Console → Authentication.',
        confirmText: 'Trvale smazat profil',
        confirmClass: 'bg-rose-600 hover:bg-rose-500 text-white',
        onConfirm: async () => {
            const tableInfo = findUserCurrentTable(uid);
            if (tableInfo) {
                await removePlayerFromTableById(tableInfo.tableId, uid, `${u.nickname} byl odstraněn správcem.`);
            }
            await deleteUserRecord(uid);
            showToast(`Profil hráče ${u.nickname} byl smazán.`, "info");
            return true;
        }
    });
}
window.openAdminDeleteUserModal = openAdminDeleteUserModal;

export async function adminKickFromTable(tableId, targetUid) {
    if (!state.isAdmin) return;
    try {
        const targetName = state.allUsersMap[targetUid]?.nickname || 'Hráč';
        await removePlayerFromTableById(tableId, targetUid, `🛡️ ${targetName} byl odebrán od stolu správcem.`);
        showToast(`${targetName} byl odebrán od stolu.`, "info");
    } catch (err) {
        console.error("Chyba vyhození ze stolu:", err);
        showToast("Nepodařilo se odebrat hráče ze stolu.", "error");
    }
}
window.adminKickFromTable = adminKickFromTable;

export async function adminSaveSlotRtp() {
    if (!state.isAdmin) return;
    const input = document.getElementById('admin-slot-rtp-input');
    const val = Math.round(Number(input?.value));
    if (!Number.isFinite(val) || val < 10 || val > 200) {
        showToast("Návratnost (RTP) musí být v rozmezí 10 % až 200 %.", "error");
        return;
    }
    try {
        await writeRoomUpdate('table_automat', { rtpPercent: val });
        showToast(`Nastavení automatu uloženo: RTP ${val} %.`, "success");
    } catch (err) {
        console.error("Chyba uložení RTP:", err);
        showToast("Nepodařilo se uložit nastavení RTP.", "error");
    }
}
window.adminSaveSlotRtp = adminSaveSlotRtp;

export async function openAdminResetModal(tableId) {
    if (!state.isAdmin || !tableId) return;
    const room = await readRoom(tableId);
    if (!room) {
        showToast("Stůl se nepodařilo načíst.", "error");
        return;
    }

    if (room.gameType === 'automat') {
        const pendingWin = room.slotState?.pendingWin || 0;
        const activePlayer = (room.players || [])[0] || null;
        openAdminActionModal({
            title: '🔄 Resetovat Výherní automat',
            desc: 'Uvolní aktivního hráče i publikum a vrátí válce do výchozího stavu. Statistiky celkových vkladů/výher i nastavené RTP zůstanou zachovány.',
            showCheckbox: Boolean(activePlayer && pendingWin > 0),
            checkboxLabel: `Připsat nevyzvednutou výhru (${pendingWin} 🪙) hráči ${activePlayer?.nickname || ''}`,
            checkboxChecked: true,
            confirmText: 'Resetovat automat',
            confirmClass: 'bg-amber-600 hover:bg-amber-500 text-white',
            onConfirm: async (_, shouldRefund) => {
                if (shouldRefund && hasActivePot) {
                    const betsMap = room.gameType === 'kostky' ? (room.gameState?.bets || null) : null;
                    const base = Math.floor(pot / players.length);
                    const remainder = pot % players.length;
                    await Promise.all(players.map(async (p, idx) => {
                        const refund = betsMap
                            ? Number(betsMap[p.uid] || 0)
                            : (base + (idx === 0 ? remainder : 0));
                        if (refund <= 0) return;
                        const uData = await readUser(p.uid);
                        if (uData) {
                            await writeUserUpdate(p.uid, { credits: (uData.credits || 0) + refund });
                        }
                    }));
                }
                const chat = [...(room.chat || []).slice(-38), {
                    sender: 'Systém',
                    text: '🛡️ Stůl byl resetován správcem.',
                    time: Date.now(),
                    system: true
                }];
                await writeRoomUpdate(tableId, {
                    status: 'waiting',
                    pot: 0,
                    players: [],
                    spectators: [],
                    hostUid: null,
                    gameState: null,
                    ...(room.gameType === 'kostky' ? { playerBets: {} } : {}),
                    chat
                });
                showToast(`Stůl ${room.name} byl resetován.`, "success");
                return true;
            }
        });
        return;
    }

    const pot = room.pot || 0;
    const players = room.players || [];
    const hasActivePot = room.status === 'playing' && pot > 0 && players.length > 0;

    openAdminActionModal({
        title: `🔄 Resetovat stůl: ${room.name}`,
        desc: 'Odebere všechny hráče i diváky ze stolu a připraví ho na nové kolo.',
        showCheckbox: hasActivePot,
        checkboxLabel: `Rozdělit a vrátit aktuální bank (${pot} 🪙) sedícím hráčům`,
        checkboxChecked: true,
        confirmText: 'Resetovat stůl',
        confirmClass: 'bg-amber-600 hover:bg-amber-500 text-white',
        onConfirm: async (_, shouldRefund) => {
            if (shouldRefund && hasActivePot) {
                const base = Math.floor(pot / players.length);
                const remainder = pot % players.length;
                await Promise.all(players.map(async (p, idx) => {
                    const refund = base + (idx === 0 ? remainder : 0);
                    if (refund <= 0) return;
                    const uData = await readUser(p.uid);
                    if (uData) {
                        await writeUserUpdate(p.uid, { credits: (uData.credits || 0) + refund });
                    }
                }));
            }
            const chat = [...(room.chat || []).slice(-38), {
                sender: 'Systém',
                text: '🛡️ Stůl byl resetován správcem.',
                time: Date.now(),
                system: true
            }];
            await writeRoomUpdate(tableId, {
                status: 'waiting',
                pot: 0,
                players: [],
                spectators: [],
                hostUid: null,
                gameState: null,
                chat
            });
            showToast(`Stůl ${room.name} byl resetován.`, "success");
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
            await writeRoomUpdate(tableId, {
                chat: [{
                    sender: 'Systém',
                    text: 'Chat byl promazán správcem.',
                    time: Date.now(),
                    system: true
                }]
            });
            showToast("Chat byl promazán.", "info");
            return true;
        }
    });
}
window.adminClearChat = adminClearChat;

export async function adminDeleteChatMessage(tableId, msgIndex) {
    if (!state.isAdmin || !tableId) return;
    try {
        const room = await readRoom(tableId);
        if (!room || !Array.isArray(room.chat)) return;
        if (msgIndex < 0 || msgIndex >= room.chat.length) return;
        const nextChat = [...room.chat];
        nextChat.splice(msgIndex, 1);
        await writeRoomUpdate(tableId, { chat: nextChat });
        showToast("Zpráva byla smazána.", "info");
    } catch (err) {
        console.error("Chyba mazání zprávy:", err);
        showToast("Nepodařilo se smazat zprávu.", "error");
    }
}
window.adminDeleteChatMessage = adminDeleteChatMessage;
