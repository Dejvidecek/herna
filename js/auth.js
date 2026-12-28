import {
    auth,
    signOut,
    getDoc,
    setDoc,
    onSnapshot,
    userDoc,
    usersCol,
    roomsCol,
    adminsCol,
    writeUserUpdate
} from './firebase.js';
import { state } from './state.js';
import { getTodayStr, showToast } from './utils.js';
import {
    ensureFixedTablesExist,
    updateHeaderUI,
    startMidnightCountdown,
    renderFixedTables,
    renderLeaderboard
} from './lobby.js';
import { leaveRoomLocal, leaveRoom, renderRoomUI } from './room.js';
import { clearSlotAnimTimers, renderSlotRoomUI } from './games/automat.js';
import { closeAdminModal, refreshAdminPanelIfOpen } from './admin.js';
import { initPresenceListeners, sweepStaleSeatsInAllRooms } from './presence.js';
import { checkAndNotifyNewChallenges, resetChallengeNotifications } from './challenges.js';

let authSessionGen = 0;
let isLoggingOut = false;
let staleSeatSweepInterval = null;

function stopFirestoreListeners() {
    if (state.unsubscribeUsers) { state.unsubscribeUsers(); state.unsubscribeUsers = null; }
    if (state.unsubscribeRooms) { state.unsubscribeRooms(); state.unsubscribeRooms = null; }
    if (state.unsubscribeAdmins) { state.unsubscribeAdmins(); state.unsubscribeAdmins = null; }
}

function closeTransientModals() {
    closeAdminModal();
    state.pendingAdminConfirmHandler = null;
    document.getElementById('admin-action-modal')?.classList.add('hidden');
    document.getElementById('admin-challenge-editor-modal')?.classList.add('hidden');
    document.getElementById('admin-player-cosmetics-modal')?.classList.add('hidden');
    document.getElementById('profile-modal')?.classList.add('hidden');
    document.getElementById('shop-modal')?.classList.add('hidden');
    document.getElementById('challenges-modal')?.classList.add('hidden');
}

export function switchAuthTab(tab) {
    const loginBtn = document.getElementById('tab-login-btn');
    const regBtn = document.getElementById('tab-register-btn');
    const loginForm = document.getElementById('login-form');
    const regForm = document.getElementById('register-form');
    hideAuthError();

    if (tab === 'login') {
        if (loginBtn) loginBtn.className = 'py-2 rounded-lg text-sm font-bold transition bg-emerald-600 text-white shadow';
        if (regBtn) regBtn.className = 'py-2 rounded-lg text-sm font-bold transition text-slate-400 hover:text-white';
        loginForm?.classList.remove('hidden');
        regForm?.classList.add('hidden');
    } else {
        if (regBtn) regBtn.className = 'py-2 rounded-lg text-sm font-bold transition bg-amber-500 text-slate-950 shadow';
        if (loginBtn) loginBtn.className = 'py-2 rounded-lg text-sm font-bold transition text-slate-400 hover:text-white';
        regForm?.classList.remove('hidden');
        loginForm?.classList.add('hidden');
    }
}

export function showAuthError(msg) {
    const textEl = document.getElementById('auth-error-text');
    if (textEl) textEl.textContent = msg;
    document.getElementById('auth-error-box')?.classList.remove('hidden');
}

export function hideAuthError() {
    document.getElementById('auth-error-box')?.classList.add('hidden');
}

export function mapAuthError(code) {
    const map = {
        'auth/invalid-email': 'Zadaný e-mail nemá platný formát.',
        'auth/missing-email': 'Zadej prosím e-mailovou adresu.',
        'auth/user-not-found': 'Účet s tímto e-mailem neexistuje.',
        'auth/wrong-password': 'Nesprávné heslo.',
        'auth/invalid-credential': 'Nesprávný e-mail nebo heslo.',
        'auth/invalid-login-credentials': 'Nesprávný e-mail nebo heslo.',
        'auth/user-disabled': 'Tento účet byl deaktivován.',
        'auth/email-already-in-use': 'Tento e-mail je už zaregistrovaný. Zkus se přihlásit.',
        'auth/weak-password': 'Heslo je příliš slabé (použij alespoň 6 znaků).',
        'auth/too-many-requests': 'Příliš mnoho pokusů. Zkus to prosím za chvíli.',
        'auth/network-request-failed': 'Chyba připojení k internetu. Zkus to znovu.'
    };
    return map[code] || `Chyba přihlášení (${code || 'neznámá'}).`;
}

export function updatePasswordStrength(password) {
    const bar = document.getElementById('password-strength-bar');
    const txt = document.getElementById('password-strength-text');
    if (!bar || !txt) return;

    if (!password) {
        bar.style.width = '0%';
        txt.textContent = '';
        return;
    }
    let score = 0;
    if (password.length >= 6) score++;
    if (password.length >= 10) score++;
    if (/[A-Z]/.test(password) && /[a-z]/.test(password)) score++;
    if (/[0-9]/.test(password) || /[^A-Za-z0-9]/.test(password)) score++;

    if (score <= 1) {
        bar.style.width = '30%';
        bar.className = 'h-full bg-rose-500 transition-all duration-300';
        txt.textContent = 'Slabé';
        txt.className = 'text-[11px] font-semibold text-rose-400 min-w-[60px] text-right';
    } else if (score <= 3) {
        bar.style.width = '68%';
        bar.className = 'h-full bg-amber-400 transition-all duration-300';
        txt.textContent = 'Střední';
        txt.className = 'text-[11px] font-semibold text-amber-300 min-w-[60px] text-right';
    } else {
        bar.style.width = '100%';
        bar.className = 'h-full bg-emerald-500 transition-all duration-300';
        txt.textContent = 'Silné';
        txt.className = 'text-[11px] font-semibold text-emerald-400 min-w-[60px] text-right';
    }
}

export function stopRealtimeListeners() {
    stopFirestoreListeners();
    if (state.unsubscribeRoom) { state.unsubscribeRoom(); state.unsubscribeRoom = null; }
    if (state.countdownInterval) { clearInterval(state.countdownInterval); state.countdownInterval = null; }
    if (staleSeatSweepInterval) { clearInterval(staleSeatSweepInterval); staleSeatSweepInterval = null; }
}

export function showBannedScreen(reason) {
    authSessionGen++;
    if (state.currentRoomId) leaveRoomLocal();
    stopRealtimeListeners();
    clearSlotAnimTimers();
    closeTransientModals();

    document.getElementById('loading-screen')?.classList.add('hidden');
    document.getElementById('auth-screen')?.classList.add('hidden');
    document.getElementById('main-header')?.classList.add('hidden');
    document.getElementById('lobby-view')?.classList.add('hidden');
    document.getElementById('room-view')?.classList.add('hidden');
    document.getElementById('slot-view')?.classList.add('hidden');

    const reasonEl = document.getElementById('banned-reason-text');
    if (reasonEl) reasonEl.textContent = reason || 'Porušení pravidel klubu.';
    document.getElementById('banned-screen')?.classList.remove('hidden');
}

export async function handleSignedInUser(fbUser) {
    if (!fbUser?.uid) {
        showAuthScreen();
        return;
    }

    const myGen = ++authSessionGen;
    stopRealtimeListeners();
    state.currentUser = fbUser;
    state.hasLoadedProfileOnce = false;
    state.isAdmin = false;
    state.adminUids = new Set();

    try {
        const snap = await getDoc(userDoc(fbUser.uid));
        if (myGen !== authSessionGen || state.currentUser?.uid !== fbUser.uid) return;

        if (!snap.exists()) {
            const rawNick = fbUser.email ? fbUser.email.split('@')[0].trim().slice(0, 16) : '';
            const newProfile = {
                nickname: rawNick.length >= 3 ? rawNick : `Hráč_${fbUser.uid.slice(0, 4)}`,
                email: fbUser.email || '',
                avatar: state.selectedAvatar || '😊',
                credits: 10,
                lastDailyClaim: getTodayStr(),
                wins: 0,
                gamesPlayed: 0,
                banned: false,
                banReason: '',
                createdAt: Date.now()
            };
            await setDoc(userDoc(fbUser.uid), newProfile);
            if (myGen !== authSessionGen || state.currentUser?.uid !== fbUser.uid) return;
            state.userProfile = { ...newProfile, uid: fbUser.uid };
        } else {
            state.userProfile = { ...snap.data(), uid: fbUser.uid };
            if (fbUser.email && !state.userProfile.email) {
                state.userProfile.email = fbUser.email;
                writeUserUpdate(fbUser.uid, { email: fbUser.email }).catch(() => {});
            }
        }
        state.hasLoadedProfileOnce = true;

        if (state.userProfile.banned) {
            showBannedScreen(state.userProfile.banReason);
            return;
        }

        document.getElementById('loading-screen')?.classList.add('hidden');
        document.getElementById('auth-screen')?.classList.add('hidden');
        document.getElementById('banned-screen')?.classList.add('hidden');
        document.getElementById('main-header')?.classList.remove('hidden');
        document.getElementById('lobby-view')?.classList.remove('hidden');

        updateHeaderUI();
        startRealtimeListeners();
        startMidnightCountdown();
        initPresenceListeners();
    } catch (err) {
        if (myGen !== authSessionGen) return;
        console.error('Chyba načtení profilu:', err);
        state.hasLoadedProfileOnce = false;
        showToast('Nepodařilo se načíst tvůj profil z databáze.', 'error');
        const loadingVisible = document.getElementById('loading-screen')?.classList.contains('hidden') === false;
        if (loadingVisible) {
            showAuthScreen();
        }
    }
}

export function showAuthScreen() {
    authSessionGen++;
    if (state.currentRoomId) leaveRoomLocal();
    stopRealtimeListeners();
    closeTransientModals();
    clearSlotAnimTimers();
    hideAuthError();

    state.currentUser = null;
    state.userProfile = null;
    state.hasLoadedProfileOnce = false;
    resetChallengeNotifications();
    state.isAdmin = false;
    state.adminUids = new Set();
    state.allUsersMap = {};
    state.fixedTablesMap = {};
    state.challengeConfig = null;
    state.currentRoomId = null;
    state.currentRoomData = null;

    document.getElementById('open-admin-btn')?.classList.add('hidden');
    document.getElementById('loading-screen')?.classList.add('hidden');
    document.getElementById('banned-screen')?.classList.add('hidden');
    document.getElementById('main-header')?.classList.add('hidden');
    document.getElementById('lobby-view')?.classList.add('hidden');
    document.getElementById('room-view')?.classList.add('hidden');
    document.getElementById('slot-view')?.classList.add('hidden');
    document.getElementById('auth-screen')?.classList.remove('hidden');
}

export async function performLogout(toastMsg = 'Byl jsi bezpečně odhlášen.') {
    if (isLoggingOut) return;
    isLoggingOut = true;
    authSessionGen++;
    stopFirestoreListeners();
    if (state.countdownInterval) { clearInterval(state.countdownInterval); state.countdownInterval = null; }

    try {
        if (state.currentRoomId) {
            try {
                await leaveRoom();
            } catch (err) {
                console.error('Chyba opuštění stolu při odhlášení:', err);
            }
        }
        try {
            await signOut(auth);
        } catch (err) {
            console.error('Chyba odhlášení:', err);
        }
        showAuthScreen();
        if (toastMsg) showToast(toastMsg, 'info');
    } finally {
        isLoggingOut = false;
    }
}

export function startRealtimeListeners() {
    const myGen = authSessionGen;
    stopFirestoreListeners();
    ensureFixedTablesExist();

    // Sledování kolekce správců (zapisovatelná pouze ve Firebase Console)
    state.unsubscribeAdmins = onSnapshot(adminsCol(), (snapshot) => {
        if (isLoggingOut || myGen !== authSessionGen) return;

        const nextAdmins = new Set();
        snapshot.forEach(docSnap => nextAdmins.add(docSnap.id));
        state.adminUids = nextAdmins;
        state.isAdmin = Boolean(state.currentUser && state.adminUids.has(state.currentUser.uid));

        if (!state.isAdmin) {
            closeAdminModal();
            state.pendingAdminConfirmHandler = null;
            document.getElementById('admin-action-modal')?.classList.add('hidden');
        }
        if (state.userProfile?.banned && !state.isAdmin) {
            showBannedScreen(state.userProfile.banReason);
            return;
        }

        updateHeaderUI();
        renderLeaderboard(Object.values(state.allUsersMap || {}));
        if (state.currentRoomId && state.currentRoomData) {
            if (state.currentRoomData.gameType === 'automat') renderSlotRoomUI();
            else renderRoomUI();
        }
        refreshAdminPanelIfOpen();
    }, (err) => {
        if (isLoggingOut || myGen !== authSessionGen) return;
        console.warn('Kolekce admins zatím neexistuje nebo není přístupná:', err.code);
        state.adminUids = new Set();
        state.isAdmin = false;
        closeAdminModal();
        state.pendingAdminConfirmHandler = null;
        document.getElementById('admin-action-modal')?.classList.add('hidden');
        if (state.userProfile?.banned) {
            showBannedScreen(state.userProfile.banReason);
            return;
        }
        updateHeaderUI();
        renderLeaderboard(Object.values(state.allUsersMap || {}));
        if (state.currentRoomId && state.currentRoomData) {
            if (state.currentRoomData.gameType === 'automat') renderSlotRoomUI();
            else renderRoomUI();
        }
    });

    state.unsubscribeUsers = onSnapshot(usersCol(), (snapshot) => {
        if (isLoggingOut || myGen !== authSessionGen) return;

        const users = [];
        state.allUsersMap = {};
        let foundCurrentUser = false;

        snapshot.forEach(docSnap => {
            const data = { ...docSnap.data(), uid: docSnap.id };
            users.push(data);
            state.allUsersMap[docSnap.id] = data;
            if (state.currentUser && docSnap.id === state.currentUser.uid) {
                foundCurrentUser = true;
                state.userProfile = data;
            }
        });

        // Pokud byl účet smazán správcem za běhu (ignorujeme prázdný mezistav z offline cache)
        if (state.currentUser && state.hasLoadedProfileOnce && !foundCurrentUser && !snapshot.metadata?.fromCache) {
            performLogout('Tvůj herní účet byl smazán správcem.');
            return;
        }

        // Pokud byl účet zabanován správcem za běhu
        if (state.userProfile && state.userProfile.banned && !state.isAdmin) {
            showBannedScreen(state.userProfile.banReason);
            return;
        }

        updateHeaderUI();
        checkAndNotifyNewChallenges(state.userProfile);
        renderFixedTables();
        renderLeaderboard(users);
        if (state.currentRoomId && state.currentRoomData) {
            if (state.currentRoomData.gameType === 'automat') renderSlotRoomUI();
            else renderRoomUI();
        }
        refreshAdminPanelIfOpen();
    }, (err) => console.error('Chyba listeneru uživatelů:', err));

    state.unsubscribeRooms = onSnapshot(roomsCol(), (snapshot) => {
        if (isLoggingOut || myGen !== authSessionGen) return;

        state.fixedTablesMap = {};
        let nextChallengeConfig = null;
        const allRooms = {};
        snapshot.forEach(docSnap => {
            const room = { ...docSnap.data(), id: docSnap.id };
            if (docSnap.id === 'config_challenges' || room.isConfig) {
                if (docSnap.id === 'config_challenges') {
                    nextChallengeConfig = room;
                }
                return;
            }
            allRooms[docSnap.id] = room;
            // Privátní stoly nepatří do lobby mřížky pevných stolů
            if (!room.isPrivate) {
                state.fixedTablesMap[docSnap.id] = room;
            }
        });
        state.challengeConfig = nextChallengeConfig;
        sweepStaleSeatsInAllRooms(allRooms);
        renderFixedTables();
        if (document.getElementById('challenges-modal')?.classList.contains('hidden') === false
            && typeof window.renderChallengesModal === 'function') {
            window.renderChallengesModal();
        }
        refreshAdminPanelIfOpen();
    }, (err) => console.error('Chyba listeneru stolů:', err));

    if (staleSeatSweepInterval) clearInterval(staleSeatSweepInterval);
    staleSeatSweepInterval = setInterval(() => {
        if (isLoggingOut || myGen !== authSessionGen) return;
        const roomsToSweep = { ...state.fixedTablesMap };
        if (state.currentRoomId && state.currentRoomData) {
            roomsToSweep[state.currentRoomId] = state.currentRoomData;
        }
        sweepStaleSeatsInAllRooms(roomsToSweep);
    }, 15000);
}