import { db, runTransaction, userDoc } from './firebase.js';
import { state } from './state.js';
import { escapeHtml, showToast } from './utils.js';
import {
    getMsUntilNextMidnight,
    getDailyShopItems,
    getItemsByCategory,
    SHOP_ITEM_MAP,
    SHOP_CATEGORIES,
    RARITY_META,
    GAME_CUSTOMIZATION_FOLDERS,
    resolveUserCustomization,
    getEquippedAvatarEmoji,
    renderStyledDiceSVG,
    sortCosmetics
} from './catalog.js';

let shopCountdownTimer = null;
let activeProfileFolderKey = 'general';

function formatCountdown(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
    const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
    const s = String(totalSec % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
}

export function stopShopCountdown() {
    if (shopCountdownTimer) {
        clearInterval(shopCountdownTimer);
        shopCountdownTimer = null;
    }
}

export function startShopCountdown() {
    stopShopCountdown();
    const tick = () => {
        const el = document.getElementById('shop-countdown');
        if (!el) return;
        el.textContent = formatCountdown(getMsUntilNextMidnight());
    };
    tick();
    shopCountdownTimer = setInterval(tick, 1000);
}

function getUserInventorySet(userProfile) {
    const list = Array.isArray(userProfile?.inventory) ? userProfile.inventory : [];
    return new Set(list.filter(id => typeof id === 'string'));
}

export function renderItemPreview(item, userProfile) {
    const nick = escapeHtml(userProfile?.nickname || 'Hráč');
    const avatar = escapeHtml(getEquippedAvatarEmoji(userProfile));

    if (item.category === 'diceSkin') {
        return `
            <div class="flex items-center justify-center gap-2 py-2">
                ${renderStyledDiceSVG(5, item.id, false, 'w-11 h-11')}
                ${renderStyledDiceSVG(1, item.id, false, 'w-11 h-11')}
            </div>
        `;
    }
    if (item.category === 'avatar') {
        return `
            <div class="flex items-center justify-center py-2">
                <span class="text-4xl">${escapeHtml(item.emoji || '😎')}</span>
            </div>
        `;
    }
    if (item.category === 'nameplateBg') {
        return `
            <div class="rounded-xl border px-3 py-2 flex items-center justify-center gap-1.5 text-sm font-extrabold text-white" style="${item.bgStyle}">
                <span>${avatar}</span><span class="truncate">${nick}</span>
            </div>
        `;
    }
    if (item.category === 'nameColor') {
        return `
            <div class="rounded-xl bg-slate-900 border border-slate-700 px-3 py-2 text-center text-base font-black truncate">
                <span style="${item.textStyle}">${nick}</span>
            </div>
        `;
    }
    if (item.category === 'cardSkin') {
        return `
            <div class="flex items-center justify-center py-1">
                <div class="w-12 h-16 rounded-lg border-2 shadow-lg flex items-center justify-center text-white/90 text-lg font-black" style="${item.previewStyle}">
                    ♠
                </div>
            </div>
        `;
    }
    if (item.category === 'frameSkin') {
        return `
            <div class="h-14 rounded-xl bg-slate-950 border-2 flex items-center justify-center gap-2 text-xl" style="${item.frameStyle}">
                <span>🍒</span><span>7️⃣</span><span>⭐</span>
            </div>
        `;
    }
    return '';
}

export function renderShopModal() {
    const container = document.getElementById('shop-items');
    if (!container) return;

    const items = getDailyShopItems();
    const inv = getUserInventorySet(state.userProfile);
    const credits = Math.max(0, Number(state.userProfile?.credits) || 0);

    container.innerHTML = items.map(item => {
        const owned = inv.has(item.id) || item.price === 0;
        const rarity = RARITY_META[item.rarity] || RARITY_META.common;
        const cat = SHOP_CATEGORIES[item.category];
        const canBuy = !owned && credits >= item.price;

        return `
            <div class="rounded-2xl border ${rarity.cls} p-4 sm:p-5 space-y-3 flex flex-col justify-between bg-slate-950/70">
                <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                        <div class="text-[11px] font-bold uppercase tracking-wider opacity-80">${cat?.icon || ''} ${escapeHtml(cat?.label || '')}</div>
                        <h4 class="text-base sm:text-lg font-extrabold text-white mt-0.5 truncate">${escapeHtml(item.name)}</h4>
                        <p class="text-xs text-slate-400 mt-0.5">${escapeHtml(item.desc || '')}</p>
                    </div>
                    <span class="text-[11px] font-bold px-2 py-0.5 rounded border ${rarity.cls} shrink-0">${rarity.label}</span>
                </div>
                <div class="py-2">${renderItemPreview(item, state.userProfile)}</div>
                <div class="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/70">
                    <span class="text-base font-black text-amber-300">${item.price === 0 ? 'Zdarma' : `${item.price} 💰`}</span>
                    ${owned
                        ? `<span class="text-xs sm:text-sm font-bold text-emerald-400">✓ Vlastníš</span>`
                        : `<button type="button" onclick="buyShopItem('${item.id}')"
                            class="px-4 py-2 rounded-xl text-xs sm:text-sm font-extrabold transition ${canBuy
                                ? 'bg-gradient-to-r from-amber-500 to-yellow-400 text-slate-900 hover:brightness-110 shadow'
                                : 'bg-slate-700 text-slate-400 cursor-not-allowed'}"
                            ${canBuy ? '' : 'disabled'}>
                            Koupit
                          </button>`
                    }
                </div>
            </div>
        `;
    }).join('');
}

export async function buyShopItem(itemId) {
    const uid = state.currentUser?.uid;
    if (!uid || !itemId) return;

    const item = SHOP_ITEM_MAP[itemId];
    if (!item || item.price <= 0) {
        showToast('Tuto položku nelze koupit.', 'error');
        return;
    }

    try {
        await runTransaction(db, async (tx) => {
            const ref = userDoc(uid);
            const snap = await tx.get(ref);
            if (!snap.exists()) throw new Error('Profil neexistuje');
            const data = snap.data();
            const inv = Array.isArray(data.inventory) ? [...data.inventory] : [];
            if (inv.includes(itemId)) throw new Error('Už vlastníš');

            const credits = Math.max(0, Number(data.credits) || 0);
            if (credits < item.price) throw new Error('Nedostatek kreditů');

            inv.push(itemId);
            tx.update(ref, {
                credits: credits - item.price,
                inventory: inv
            });
        });

        // Optimisticky aktualizujeme lokální profil, aby tlačítko hned přešlo na „Vlastníš“
        if (state.userProfile) {
            const inv = Array.isArray(state.userProfile.inventory) ? [...state.userProfile.inventory] : [];
            if (!inv.includes(itemId)) inv.push(itemId);
            state.userProfile.inventory = inv;
            state.userProfile.credits = Math.max(0, (Number(state.userProfile.credits) || 0) - item.price);
        }

        showToast(`Koupeno: ${item.name}!`, 'success');
        renderShopModal();
        if (typeof window.updateHeaderUI === 'function') window.updateHeaderUI();
        if (typeof window.renderProfileCustomizationFolders === 'function') {
            window.renderProfileCustomizationFolders();
        }
    } catch (err) {
        const msg = err?.message || '';
        if (msg.includes('Už vlastníš')) showToast('Tuto položku už vlastníš.', 'info');
        else if (msg.includes('Nedostatek')) showToast('Nemáš dost kreditů.', 'error');
        else {
            console.error(err);
            showToast('Nákup se nepodařil.', 'error');
        }
    }
}
window.buyShopItem = buyShopItem;

export function openShopModal() {
    const modal = document.getElementById('shop-modal');
    if (!modal) return;
    renderShopModal();
    startShopCountdown();
    modal.classList.remove('hidden');
}
window.openShopModal = openShopModal;

export function closeShopModal() {
    const modal = document.getElementById('shop-modal');
    if (modal) modal.classList.add('hidden');
    stopShopCountdown();
}
window.closeShopModal = closeShopModal;

// ========== PROFIL – složky customizace ==========

function renderSelectableGroup(title, category, selectedId, inventorySet, gameKey = null) {
    const items = sortCosmetics(getItemsByCategory(category).filter(i =>
        i.price === 0 || inventorySet.has(i.id) || i.id === selectedId
    ));

    return `
        <div class="space-y-2">
            <h5 class="text-xs font-bold text-slate-300 uppercase tracking-wide">${escapeHtml(title)}</h5>
            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
                ${items.map(item => {
                    const isSel = item.id === selectedId;
                    const rarity = RARITY_META[item.rarity] || RARITY_META.common;
                    return `
                        <button type="button" onclick="equipCustomization('${category}','${item.id}'${gameKey ? `,'${gameKey}'` : ''})"
                            class="rounded-xl border p-2 text-left transition ${isSel
                                ? 'border-amber-400 bg-amber-500/10 ring-1 ring-amber-400/40'
                                : 'border-slate-700 bg-slate-900/60 hover:border-slate-500'}">
                            <div class="text-[10px] font-bold ${rarity.cls} inline-block px-1 rounded mb-1">${rarity.label}</div>
                            <div class="text-xs font-bold text-white truncate">${escapeHtml(item.name)}</div>
                            <div class="mt-1.5">${renderItemPreview(item, state.userProfile)}</div>
                            ${isSel ? '<div class="text-[10px] font-bold text-amber-300 mt-1">✓ Aktivní</div>' : ''}
                        </button>
                    `;
                }).join('')}
            </div>
        </div>
    `;
}

export async function equipCustomization(category, itemId, gameKey = null) {
    const uid = state.currentUser?.uid;
    if (!uid || !category || !itemId) return;

    const item = SHOP_ITEM_MAP[itemId];
    if (!item) return;

    try {
        await runTransaction(db, async (tx) => {
            const ref = userDoc(uid);
            const snap = await tx.get(ref);
            if (!snap.exists()) throw new Error('Profil neexistuje');
            const data = snap.data();
            const inv = new Set(Array.isArray(data.inventory) ? data.inventory : []);
            if (item.price > 0 && !inv.has(itemId) && !itemId.endsWith('_default')) {
                throw new Error('Nevlastníš');
            }

            const customization = (data.customization && typeof data.customization === 'object')
                ? JSON.parse(JSON.stringify(data.customization))
                : {};

            if (!customization.games) customization.games = {};

            if (gameKey) {
                if (!customization.games[gameKey]) customization.games[gameKey] = {};
                customization.games[gameKey][category] = itemId;
            } else {
                customization[category] = itemId;
            }

            const updatePayload = { customization };
            if (category === 'avatar' && item.emoji) {
                updatePayload.avatar = item.emoji;
            }

            tx.update(ref, updatePayload);
        });

        // Optimistická aktualizace lokálního stavu pro okamžité zobrazení
        if (state.userProfile) {
            if (!state.userProfile.customization) state.userProfile.customization = {};
            if (gameKey) {
                if (!state.userProfile.customization.games) state.userProfile.customization.games = {};
                if (!state.userProfile.customization.games[gameKey]) state.userProfile.customization.games[gameKey] = {};
                state.userProfile.customization.games[gameKey][category] = itemId;
            } else {
                state.userProfile.customization[category] = itemId;
            }
            if (category === 'avatar' && item.emoji) {
                state.userProfile.avatar = item.emoji;
            }
        }

        showToast('Vzhled nastaven.', 'success');
        if (typeof window.renderProfileCustomizationFolders === 'function') {
            window.renderProfileCustomizationFolders();
        }
        if (category === 'avatar' && item.emoji) {
            const picker = document.getElementById('profile-avatar-picker');
            if (picker) picker.innerHTML = `<div class="text-4xl">${escapeHtml(item.emoji)}</div>`;
        }
        if (typeof window.updateHeaderUI === 'function') window.updateHeaderUI();
    } catch (err) {
        if (err?.message?.includes('Nevlastníš')) showToast('Tuto položku nevlastníš.', 'error');
        else {
            console.error(err);
            showToast('Nepodařilo se nastavit vzhled.', 'error');
        }
    }
}
window.equipCustomization = equipCustomization;

export function renderProfileCustomizationFolders() {
    const container = document.getElementById('profile-customization-folders');
    if (!container) return;

    const resolved = resolveUserCustomization(state.userProfile);
    const inventorySet = getUserInventorySet(state.userProfile);

    const folderTabs = GAME_CUSTOMIZATION_FOLDERS.map(f => `
        <button type="button" onclick="setProfileFolder('${f.key}')"
            class="px-2.5 py-1.5 rounded-lg text-xs font-bold transition ${activeProfileFolderKey === f.key
                ? 'bg-violet-600 text-white'
                : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}">
            ${f.icon} ${escapeHtml(f.name)}
        </button>
    `).join('');

    const folder = GAME_CUSTOMIZATION_FOLDERS.find(f => f.key === activeProfileFolderKey) || GAME_CUSTOMIZATION_FOLDERS[0];

    let folderContent = '';
    if (folder.key === 'general') {
        folderContent = [
            renderSelectableGroup('Avatar', 'avatar', resolved.avatar, inventorySet),
            renderSelectableGroup('Pozadí jmenovky', 'nameplateBg', resolved.nameplateBg, inventorySet),
            renderSelectableGroup('Barva jména', 'nameColor', resolved.nameColor, inventorySet)
        ].join('<div class="h-3"></div>');
    } else if (folder.key === 'kostky') {
        folderContent = renderSelectableGroup('Skin kostek (Farkle)', 'diceSkin', resolved.games.kostky.diceSkin, inventorySet, 'kostky');
    } else if (folder.key === 'machacek') {
        folderContent = renderSelectableGroup('Skin kostek (Macháček)', 'diceSkin', resolved.games.machacek.diceSkin, inventorySet, 'machacek');
    } else if (folder.key === 'karty') {
        folderContent = renderSelectableGroup('Rub karet', 'cardSkin', resolved.games.karty.cardSkin, inventorySet, 'karty');
    } else if (folder.key === 'automat') {
        folderContent = renderSelectableGroup('Rámeček válců automatu', 'frameSkin', resolved.games.automat.frameSkin, inventorySet, 'automat');
    }

    container.innerHTML = `
        <div class="space-y-3 pt-2 border-t border-slate-800">
            <div class="flex items-center justify-between gap-2">
                <h4 class="text-xs font-extrabold uppercase tracking-wider text-violet-300">📁 Moje vzhledy podle her</h4>
                <button type="button" onclick="openShopModal()" class="text-[11px] font-bold text-amber-300 hover:text-amber-200 underline">🛍️ Otevřít Daily Shop</button>
            </div>
            <div class="flex flex-wrap gap-1.5">${folderTabs}</div>
            <p class="text-[11px] text-slate-400">${escapeHtml(folder.desc)}</p>
            ${folderContent}
        </div>
    `;
}
window.renderProfileCustomizationFolders = renderProfileCustomizationFolders;

export function setProfileFolder(key) {
    activeProfileFolderKey = key || 'general';
    renderProfileCustomizationFolders();
}
window.setProfileFolder = setProfileFolder;