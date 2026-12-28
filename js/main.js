import {
    auth,
    db,
    runTransaction,
    roomDoc,
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword,
    sendPasswordResetEmail,
    onAuthStateChanged,
    setDoc,
    userDoc,
    writeUserUpdate
} from './firebase.js';
import { state } from './state.js';
import { getTodayStr, showToast, escapeHtml } from './utils.js';
import {
    switchAuthTab,
    showAuthError,
    hideAuthError,
    mapAuthError,
    updatePasswordStrength,
    handleSignedInUser,
    showAuthScreen,
    performLogout
} from './auth.js';
import { claimDailyReward } from './lobby.js';
import { leaveRoom } from './room.js';
import {
    openAdminModal,
    closeAdminModal,
    switchAdminTab,
    renderAdminUsersList,
    openAdminResetModal,
    adminClearChat,
    closeAdminActionModal,
    closeAdminChallengeEditorModal,
    handleAdminChallengeEditorSubmit,
    closeAdminPlayerCosmeticsModal
} from './admin.js';
import { openShopModal, closeShopModal, renderProfileCustomizationFolders } from './shop.js';
import { getEquippedAvatarEmoji } from './catalog.js';
import { openChallengesModal, closeChallengesModal } from './challenges.js';

let isRegistering = false;

async function sendChatMessage(tableId, inputId) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const text = input.value.trim();
    if (
        !text ||
        !state.currentUser ||
        !state.userProfile ||
        state.userProfile.banned ||
        !state.currentRoomData ||
        state.currentRoomId !== tableId
    ) {
        return;
    }

    const myUid = state.currentUser.uid;
    const sender = state.userProfile.nickname || 'Hráč';
    const avatar = state.userProfile.avatar || '😊';
    const messageText = text.slice(0, 160);

    input.value = '';
    try {
        await runTransaction(db, async (tx) => {
            const ref = roomDoc(tableId);
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            if (!state.currentUser || state.currentUser.uid !== myUid || state.currentRoomId !== tableId) return;

            const latest = snap.data();
            const isPlayer = (latest.players || []).some(p => p.uid === myUid);
            const role = isPlayer ? 'Hráč' : 'Divák';
            const baseChat = Array.isArray(latest.chat) ? latest.chat : [];
            const nextChat = [
                ...baseChat.slice(-39),
                {
                    sender,
                    avatar,
                    role,
                    text: messageText,
                    time: Date.now(),
                    system: false
                }
            ];

            tx.update(ref, { chat: nextChat });
        });
    } catch (err) {
        console.error('Chyba odeslání zprávy:', err);
        if (!input.value) input.value = text;
        showToast('Zprávu se nepodařilo odeslat.', 'error');
    }
}

function openProfileModal() {
    if (!state.userProfile || state.userProfile.banned) return;
    const nickInput = document.getElementById('profile-nickname-input');
    const modal = document.getElementById('profile-modal');
    if (!nickInput || !modal) return;

    nickInput.value = state.userProfile.nickname || '';
    state.profileSelectedAvatar = getEquippedAvatarEmoji(state.userProfile);
    // Avatar je pouze výchozí 😊 nebo koupený v Daily Shopu
    const picker = document.getElementById('profile-avatar-picker');
    if (picker) picker.innerHTML = `<div class="text-4xl">${escapeHtml(state.profileSelectedAvatar)}</div>`;
    try { renderProfileCustomizationFolders(); } catch (e) { console.error(e); }
    modal.classList.remove('hidden');
}

function closeProfileModal() {
    document.getElementById('profile-modal')?.classList.add('hidden');
}

function initUIEvents() {
    // Při registraci žádný výběr avatara – default 😊
    state.selectedAvatar = '😊';
    const regPicker = document.getElementById('avatar-picker');
    if (regPicker) regPicker.innerHTML = '<div class="text-4xl">😊</div>';

    // Přepínač Přihlášení / Registrace
    document.getElementById('tab-login-btn')?.addEventListener('click', () => switchAuthTab('login'));
    document.getElementById('tab-register-btn')?.addEventListener('click', () => switchAuthTab('register'));

    // Síla hesla při registraci
    document.getElementById('reg-password')?.addEventListener('input', (e) => {
        updatePasswordStrength(e.target.value);
    });

    // Přihlášení
    document.getElementById('login-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (isRegistering) return;
        hideAuthError();

        const email = (document.getElementById('login-email')?.value || '').trim();
        const passwordEl = document.getElementById('login-password');
        const password = passwordEl?.value || '';
        const btn = document.getElementById('login-submit-btn');
        if (btn?.disabled) return;

        if (!email || !password) {
            showAuthError('Zadej prosím e-mail i heslo.');
            return;
        }

        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Přihlašuji...';
        }
        try {
            await signInWithEmailAndPassword(auth, email, password);
            if (passwordEl) passwordEl.value = '';
        } catch (err) {
            showAuthError(mapAuthError(err.code));
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Přihlásit se do Doupěte';
            }
        }
    });

    // Zapomenuté heslo
    document.getElementById('forgot-password-btn')?.addEventListener('click', async (e) => {
        hideAuthError();
        const btn = e.currentTarget;
        if (btn.disabled) return;

        const email = (document.getElementById('login-email')?.value || '').trim();
        if (!email) {
            showAuthError('Zadej prosím nejprve svůj e-mail do pole výše.');
            return;
        }

        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Odesílám...';
        try {
            await sendPasswordResetEmail(auth, email);
            showToast('Odkaz pro obnovení hesla byl odeslán na tvůj e-mail.', 'success');
        } catch (err) {
            showAuthError(mapAuthError(err.code));
        } finally {
            btn.disabled = false;
            btn.textContent = origText;
        }
    });

    // Registrace
    document.getElementById('register-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (isRegistering) return;
        hideAuthError();

        const nickname = (document.getElementById('reg-nickname')?.value || '').trim();
        const email = (document.getElementById('reg-email')?.value || '').trim();
        const password = document.getElementById('reg-password')?.value || '';
        const confirm = document.getElementById('reg-password-confirm')?.value || '';

        if (nickname.length < 3 || nickname.length > 20) {
            showAuthError('Přezdívka musí mít 3 až 20 znaků.');
            return;
        }
        if (!email) {
            showAuthError('Zadej prosím platný e-mail.');
            return;
        }
        if (password.length < 6) {
            showAuthError('Heslo musí mít alespoň 6 znaků.');
            return;
        }
        if (password !== confirm) {
            showAuthError('Zadaná hesla se neshodují.');
            return;
        }

        const btn = document.getElementById('register-submit-btn');
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Zakládám účet...';
        }
        isRegistering = true;
        let createdUser = null;
        let profileSaved = false;

        try {
            const cred = await createUserWithEmailAndPassword(auth, email, password);
            createdUser = cred.user;
            const newProfile = {
                nickname,
                email,
                avatar: state.selectedAvatar || '😊',
                credits: 10,
                lastDailyClaim: getTodayStr(),
                wins: 0,
                gamesPlayed: 0,
                banned: false,
                banReason: '',
                createdAt: Date.now()
            };
            await setDoc(userDoc(cred.user.uid), newProfile);
            profileSaved = true;
            await handleSignedInUser(cred.user);
            e.target.reset();
            updatePasswordStrength('');
            showToast('🎉 Účet vytvořen! Do začátku jsi získal 10 kreditů.', 'gold');
        } catch (err) {
            console.error('Chyba registrace:', err);
            if (profileSaved) {
                showAuthError('Účet byl vytvořen, ale nepodařilo se načíst aplikaci. Obnov prosím stránku nebo se přihlas.');
            } else if (createdUser) {
                showAuthError('Účet se vytvořil, ale nepodařilo se uložit profil do databáze. Zkus obnovit stránku nebo se přihlásit.');
            } else {
                showAuthError(mapAuthError(err.code));
            }
        } finally {
            isRegistering = false;
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Vytvořit účet (+10 kreditů)';
            }
        }
    });

    // Navigace a hlavička
    document.getElementById('nav-logo')?.addEventListener('click', () => {
        if (state.currentRoomId) leaveRoom();
    });
    document.getElementById('open-admin-btn')?.addEventListener('click', () => openAdminModal());
    document.getElementById('daily-reward-btn')?.addEventListener('click', () => claimDailyReward());
    document.getElementById('open-shop-btn')?.addEventListener('click', () => openShopModal());
    document.getElementById('open-challenges-btn')?.addEventListener('click', () => openChallengesModal());
    document.getElementById('open-profile-btn')?.addEventListener('click', () => openProfileModal());
    document.getElementById('logout-btn')?.addEventListener('click', () => performLogout());
    document.getElementById('banned-logout-btn')?.addEventListener('click', () => performLogout(null));

    // Opuštění stolů
    document.getElementById('leave-room-btn')?.addEventListener('click', () => leaveRoom());
    document.getElementById('leave-slot-btn')?.addEventListener('click', () => leaveRoom());

    // Admin tlačítka v běžné místnosti (bez inline onclick s lokální proměnnou)
    document.getElementById('room-admin-reset-btn')?.addEventListener('click', () => {
        if (state.currentRoomId) openAdminResetModal(state.currentRoomId);
    });
    document.getElementById('room-admin-clear-chat-btn')?.addEventListener('click', () => {
        if (state.currentRoomId) adminClearChat(state.currentRoomId);
    });

    // Chaty
    document.getElementById('chat-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        if (state.currentRoomId) sendChatMessage(state.currentRoomId, 'chat-input');
    });
    document.getElementById('slot-chat-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        sendChatMessage('table_automat', 'slot-chat-input');
    });

    // Modal vlastního profilu
    document.getElementById('close-profile-modal')?.addEventListener('click', () => closeProfileModal());
    document.getElementById('cancel-profile-modal')?.addEventListener('click', () => closeProfileModal());
    document.getElementById('profile-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'profile-modal') closeProfileModal();
    });
    document.getElementById('profile-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!state.currentUser || !state.userProfile || state.userProfile.banned) return;
        const nickname = (document.getElementById('profile-nickname-input')?.value || '').trim();
        if (nickname.length < 3 || nickname.length > 20) {
            showToast('Přezdívka musí mít 3 až 20 znaků.', 'error');
            return;
        }
        const saveBtn = document.getElementById('save-profile-btn');
        if (saveBtn?.disabled) return;
        const origText = saveBtn ? saveBtn.textContent : '';
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Ukládám...';
        }
        try {
            await writeUserUpdate(state.currentUser.uid, {
                nickname
            });
            closeProfileModal();
            showToast('Profil byl úspěšně aktualizován.', 'success');
        } catch (err) {
            console.error('Chyba uložení profilu:', err);
            showToast('Nepodařilo se uložit změny profilu.', 'error');
        } finally {
            if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.textContent = origText;
            }
        }
    });

    // Daily Shop
    document.getElementById('close-shop-modal')?.addEventListener('click', () => closeShopModal());
    document.getElementById('shop-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'shop-modal') closeShopModal();
    });

    // Challenges
    document.getElementById('close-challenges-modal')?.addEventListener('click', () => closeChallengesModal());
    document.getElementById('challenges-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'challenges-modal') closeChallengesModal();
    });

    // Admin Modal
    document.getElementById('close-admin-modal')?.addEventListener('click', () => closeAdminModal());
    document.getElementById('admin-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'admin-modal') closeAdminModal();
    });
    document.getElementById('admin-tab-users-btn')?.addEventListener('click', () => switchAdminTab('users'));
    document.getElementById('admin-tab-tables-btn')?.addEventListener('click', () => switchAdminTab('tables'));
    document.getElementById('admin-tab-challenges-btn')?.addEventListener('click', () => switchAdminTab('challenges'));
    document.getElementById('admin-tab-cosmetics-btn')?.addEventListener('click', () => switchAdminTab('cosmetics'));
    document.getElementById('admin-user-search')?.addEventListener('input', () => renderAdminUsersList());
    document.getElementById('admin-user-filter')?.addEventListener('change', () => renderAdminUsersList());

    // Admin editor výzvy
    document.getElementById('close-admin-challenge-editor-modal')?.addEventListener('click', () => closeAdminChallengeEditorModal());
    document.getElementById('cancel-admin-challenge-editor-btn')?.addEventListener('click', () => closeAdminChallengeEditorModal());
    document.getElementById('admin-challenge-editor-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'admin-challenge-editor-modal') closeAdminChallengeEditorModal();
    });
    document.getElementById('admin-challenge-editor-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        handleAdminChallengeEditorSubmit();
    });

    // Admin cosmetics hráče
    document.getElementById('close-admin-player-cosmetics-modal')?.addEventListener('click', () => closeAdminPlayerCosmeticsModal());
    document.getElementById('admin-player-cosmetics-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'admin-player-cosmetics-modal') closeAdminPlayerCosmeticsModal();
    });

    // Admin Action Modal (potvrzení / vstupy)
    document.getElementById('close-admin-action-modal')?.addEventListener('click', () => closeAdminActionModal());
    document.getElementById('cancel-admin-action-btn')?.addEventListener('click', () => closeAdminActionModal());
    document.getElementById('admin-action-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'admin-action-modal') closeAdminActionModal();
    });
    document.getElementById('confirm-admin-action-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('confirm-admin-action-btn');
        if (btn?.disabled) return;
        const handler = state.pendingAdminConfirmHandler;
        if (!handler) {
            closeAdminActionModal();
            return;
        }
        const inputVal = document.getElementById('admin-action-input')?.value || '';
        const checked = Boolean(document.getElementById('admin-action-checkbox')?.checked);
        if (btn) btn.disabled = true;
        try {
            const shouldClose = await handler(inputVal, checked);
            if (shouldClose !== false) closeAdminActionModal();
        } catch (err) {
            console.error('Chyba admin akce:', err);
            showToast('Akci se nepodařilo dokončit.', 'error');
        } finally {
            if (btn) btn.disabled = false;
        }
    });

    // Zavření modálů klávesou Escape
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (document.getElementById('admin-action-modal')?.classList.contains('hidden') === false) {
            closeAdminActionModal();
        } else if (document.getElementById('admin-challenge-editor-modal')?.classList.contains('hidden') === false) {
            closeAdminChallengeEditorModal();
        } else if (document.getElementById('admin-player-cosmetics-modal')?.classList.contains('hidden') === false) {
            closeAdminPlayerCosmeticsModal();
        } else if (document.getElementById('challenges-modal')?.classList.contains('hidden') === false) {
            closeChallengesModal();
        } else if (document.getElementById('shop-modal')?.classList.contains('hidden') === false) {
            closeShopModal();
        } else if (document.getElementById('admin-modal')?.classList.contains('hidden') === false) {
            closeAdminModal();
        } else if (document.getElementById('profile-modal')?.classList.contains('hidden') === false) {
            closeProfileModal();
        }
    });
}

// Start aplikace
initUIEvents();

onAuthStateChanged(auth, async (fbUser) => {
    if (isRegistering) return;
    if (fbUser) {
        try {
            await handleSignedInUser(fbUser);
        } catch (err) {
            console.error('Chyba načtení uživatele po přihlášení:', err);
            showToast('Nepodařilo se načíst tvůj profil. Zkus obnovit stránku.', 'error');
        }
    } else {
        showAuthScreen();
    }
});