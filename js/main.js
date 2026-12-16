import {
    auth,
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword,
    sendPasswordResetEmail,
    onAuthStateChanged,
    setDoc,
    userDoc,
    writeRoomUpdate,
    writeUserUpdate
} from './firebase.js';
import { state } from './state.js';
import { getTodayStr, showToast, renderAvatarPicker } from './utils.js';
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
    closeAdminActionModal
} from './admin.js';

let isRegistering = false;

async function sendChatMessage(tableId, inputId) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const text = input.value.trim();
    if (!text || !state.currentUser || !state.userProfile || !state.currentRoomData || state.currentRoomId !== tableId) {
        return;
    }

    const isPlayer = (state.currentRoomData.players || []).some(p => p.uid === state.currentUser.uid);
    const role = isPlayer ? 'Hráč' : 'Divák';
    const nextChat = [
        ...(state.currentRoomData.chat || []).slice(-39),
        {
            sender: state.userProfile.nickname || 'Hráč',
            avatar: state.userProfile.avatar || '😎',
            role,
            text: text.slice(0, 160),
            time: Date.now(),
            system: false
        }
    ];

    input.value = '';
    try {
        await writeRoomUpdate(tableId, { chat: nextChat });
    } catch (err) {
        console.error("Chyba odeslání zprávy:", err);
        showToast("Zprávu se nepodařilo odeslat.", "error");
    }
}

function openProfileModal() {
    if (!state.userProfile) return;
    document.getElementById('profile-nickname-input').value = state.userProfile.nickname || '';
    state.profileSelectedAvatar = state.userProfile.avatar || '😎';
    renderAvatarPicker('profile-avatar-picker', state.profileSelectedAvatar, (av) => {
        state.profileSelectedAvatar = av;
    });
    document.getElementById('profile-modal').classList.remove('hidden');
}

function closeProfileModal() {
    document.getElementById('profile-modal').classList.add('hidden');
}

function initUIEvents() {
    // Výběr avatara při registraci
    renderAvatarPicker('avatar-picker', state.selectedAvatar, (av) => {
        state.selectedAvatar = av;
    });

    // Přepínač Přihlášení / Registrace
    document.getElementById('tab-login-btn').addEventListener('click', () => switchAuthTab('login'));
    document.getElementById('tab-register-btn').addEventListener('click', () => switchAuthTab('register'));

    // Síla hesla při registraci
    document.getElementById('reg-password').addEventListener('input', (e) => {
        updatePasswordStrength(e.target.value);
    });

    // Přihlášení
    document.getElementById('login-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        hideAuthError();
        const email = document.getElementById('login-email').value.trim();
        const password = document.getElementById('login-password').value;
        const btn = document.getElementById('login-submit-btn');

        btn.disabled = true;
        btn.textContent = 'Přihlašuji...';
        try {
            await signInWithEmailAndPassword(auth, email, password);
        } catch (err) {
            showAuthError(mapAuthError(err.code));
        } finally {
            btn.disabled = false;
            btn.textContent = 'Přihlásit se do Doupěte';
        }
    });

    // Zapomenuté heslo
    document.getElementById('forgot-password-btn').addEventListener('click', async () => {
        hideAuthError();
        const email = document.getElementById('login-email').value.trim();
        if (!email) {
            showAuthError('Zadej prosím nejprve svůj e-mail do pole výše.');
            return;
        }
        try {
            await sendPasswordResetEmail(auth, email);
            showToast('Odkaz pro obnovení hesla byl odeslán na tvůj e-mail.', 'success');
        } catch (err) {
            showAuthError(mapAuthError(err.code));
        }
    });

    // Registrace
    document.getElementById('register-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        hideAuthError();
        const nickname = document.getElementById('reg-nickname').value.trim();
        const email = document.getElementById('reg-email').value.trim();
        const password = document.getElementById('reg-password').value;
        const confirm = document.getElementById('reg-password-confirm').value;

        if (nickname.length < 3 || nickname.length > 20) {
            showAuthError('Přezdívka musí mít 3 až 20 znaků.');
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
        btn.disabled = true;
        btn.textContent = 'Zakládám účet...';
        isRegistering = true;
        try {
            const cred = await createUserWithEmailAndPassword(auth, email, password);
            const newProfile = {
                nickname,
                email,
                avatar: state.selectedAvatar || '😎',
                credits: 10,
                lastDailyClaim: getTodayStr(),
                wins: 0,
                gamesPlayed: 0,
                banned: false,
                banReason: '',
                createdAt: Date.now()
            };
            await setDoc(userDoc(cred.user.uid), newProfile);
            await handleSignedInUser(cred.user);
            showToast('🎉 Účet vytvořen! Do začátku jsi získal 10 kreditů.', 'gold');
        } catch (err) {
            showAuthError(mapAuthError(err.code));
        } finally {
            isRegistering = false;
            btn.disabled = false;
            btn.textContent = 'Vytvořit účet (+10 kreditů)';
        }
    });

    // Navigace a hlavička
    document.getElementById('nav-logo').addEventListener('click', () => {
        if (state.currentRoomId) leaveRoom();
    });
    document.getElementById('open-admin-btn').addEventListener('click', openAdminModal);
    document.getElementById('daily-reward-btn').addEventListener('click', claimDailyReward);
    document.getElementById('open-profile-btn').addEventListener('click', openProfileModal);
    document.getElementById('logout-btn').addEventListener('click', () => performLogout());
    document.getElementById('banned-logout-btn').addEventListener('click', () => performLogout(null));

    // Opuštění stolů
    document.getElementById('leave-room-btn').addEventListener('click', leaveRoom);
    document.getElementById('leave-slot-btn').addEventListener('click', leaveRoom);

    // Admin tlačítka v běžné místnosti (bez inline onclick s lokální proměnnou)
    document.getElementById('room-admin-reset-btn').addEventListener('click', () => {
        if (state.currentRoomId) openAdminResetModal(state.currentRoomId);
    });
    document.getElementById('room-admin-clear-chat-btn').addEventListener('click', () => {
        if (state.currentRoomId) adminClearChat(state.currentRoomId);
    });

    // Chaty
    document.getElementById('chat-form').addEventListener('submit', (e) => {
        e.preventDefault();
        if (state.currentRoomId) sendChatMessage(state.currentRoomId, 'chat-input');
    });
    document.getElementById('slot-chat-form').addEventListener('submit', (e) => {
        e.preventDefault();
        sendChatMessage('table_automat', 'slot-chat-input');
    });

    // Modal vlastního profilu
    document.getElementById('close-profile-modal').addEventListener('click', closeProfileModal);
    document.getElementById('cancel-profile-modal').addEventListener('click', closeProfileModal);
    document.getElementById('profile-modal').addEventListener('click', (e) => {
        if (e.target.id === 'profile-modal') closeProfileModal();
    });
    document.getElementById('profile-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!state.currentUser) return;
        const nickname = document.getElementById('profile-nickname-input').value.trim();
        if (nickname.length < 3 || nickname.length > 20) {
            showToast('Přezdívka musí mít 3 až 20 znaků.', 'error');
            return;
        }
        const saveBtn = document.getElementById('save-profile-btn');
        saveBtn.disabled = true;
        try {
            await writeUserUpdate(state.currentUser.uid, {
                nickname,
                avatar: state.profileSelectedAvatar || '😎'
            });
            closeProfileModal();
            showToast('Profil byl úspěšně aktualizován.', 'success');
        } catch (err) {
            console.error('Chyba uložení profilu:', err);
            showToast('Nepodařilo se uložit změny profilu.', 'error');
        } finally {
            saveBtn.disabled = false;
        }
    });

    // Admin Modal
    document.getElementById('close-admin-modal').addEventListener('click', closeAdminModal);
    document.getElementById('admin-modal').addEventListener('click', (e) => {
        if (e.target.id === 'admin-modal') closeAdminModal();
    });
    document.getElementById('admin-tab-users-btn').addEventListener('click', () => switchAdminTab('users'));
    document.getElementById('admin-tab-tables-btn').addEventListener('click', () => switchAdminTab('tables'));
    document.getElementById('admin-user-search').addEventListener('input', renderAdminUsersList);
    document.getElementById('admin-user-filter').addEventListener('change', renderAdminUsersList);

    // Admin Action Modal (potvrzení / vstupy)
    document.getElementById('close-admin-action-modal').addEventListener('click', closeAdminActionModal);
    document.getElementById('cancel-admin-action-btn').addEventListener('click', closeAdminActionModal);
    document.getElementById('admin-action-modal').addEventListener('click', (e) => {
        if (e.target.id === 'admin-action-modal') closeAdminActionModal();
    });
    document.getElementById('confirm-admin-action-btn').addEventListener('click', async () => {
        const handler = state.pendingAdminConfirmHandler;
        if (!handler) {
            closeAdminActionModal();
            return;
        }
        const btn = document.getElementById('confirm-admin-action-btn');
        const inputVal = document.getElementById('admin-action-input').value;
        const checked = document.getElementById('admin-action-checkbox').checked;
        btn.disabled = true;
        try {
            const shouldClose = await handler(inputVal, checked);
            if (shouldClose !== false) closeAdminActionModal();
        } catch (err) {
            console.error('Chyba admin akce:', err);
            showToast('Akci se nepodařilo dokončit.', 'error');
        } finally {
            btn.disabled = false;
        }
    });

    // Zavření modálů klávesou Escape
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (!document.getElementById('admin-action-modal').classList.contains('hidden')) {
            closeAdminActionModal();
        } else if (!document.getElementById('profile-modal').classList.contains('hidden')) {
            closeProfileModal();
        } else if (!document.getElementById('admin-modal').classList.contains('hidden')) {
            closeAdminModal();
        }
    });
}

// Start aplikace
initUIEvents();

onAuthStateChanged(auth, async (fbUser) => {
    if (isRegistering) return;
    if (fbUser) {
        await handleSignedInUser(fbUser);
    } else {
        showAuthScreen();
    }
});
