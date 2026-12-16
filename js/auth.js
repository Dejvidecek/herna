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

export function switchAuthTab(tab) {
    const loginBtn = document.getElementById('tab-login-btn');
    const regBtn = document.getElementById('tab-register-btn');
    const loginForm = document.getElementById('login-form');
    const regForm = document.getElementById('register-form');
    hideAuthError();

    if (tab === 'login') {
        loginBtn.className = 'py-2 rounded-lg text-sm font-bold transition bg-emerald-600 text-white shadow';
        regBtn.className = 'py-2 rounded-lg text-sm font-bold transition text-slate-400 hover:text-white';
        loginForm.classList.remove('hidden');
        regForm.classList.add('hidden');
    } else {
        regBtn.className = 'py-2 rounded-lg text-sm font-bold transition bg-amber-500 text-slate-950 shadow';
        loginBtn.className = 'py-2 rounded-lg text-sm font-bold transition text-slate-400 hover:text-white';
        regForm.classList.remove('hidden');
        loginForm.classList.add('hidden');
    }
}

export function showAuthError(msg) {
    document.getElementById('auth-error-text').textContent = msg;
    document.getElementById('auth-error-box').classList.remove('hidden');
}

export function hideAuthError() {
    document.getElementById('auth-error-box').classList.add('hidden');
}

export function mapAuthError(code) {
    const map = {
        'auth/invalid-email': 'Zadaný e-mail nemá platný formát.',
        'auth/user-not-found': 'Účet s tímto e-mailem neexistuje.',
        'auth/wrong-password': 'Nesprávné heslo.',
        'auth/invalid-credential': 'Nesprávný e-mail nebo heslo.',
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
    if (state.unsubscribeUsers) { state.unsubscribeUsers(); state.unsubscribeUsers = null; }
    if (state.unsubscribeRooms) { state.unsubscribeRooms(); state.unsubscribeRooms = null; }
    if (state.unsubscribeRoom) { state.unsubscribeRoom(); state.unsubscribeRoom = null; }
    if (state.unsubscribeAdmins) { state.unsubscribeAdmins(); state.unsubscribeAdmins = null; }
    if (state.countdownInterval) { clearInterval(state.countdownInterval); state.countdownInterval = null; }
}

export function showBannedScreen(reason) {
    if (state.currentRoomId) leaveRoomLocal();
    closeAdminModal();
    document.getElementById('loading-screen').classList.add('hidden');
    document.getElementById('auth-screen').classList.add('hidden');
    document.getElementById('main-header').classList.add('hidden');
    document.getElementById('lobby-view').classList.add('hidden');
    document.getElementById('room-view').classList.add('hidden');
    document.getElementById('slot-view').classList.add('hidden');
    document.getElementById('banned-reason-text').textContent = reason || 'Porušení pravidel klubu.';
    document.getElementById('banned-screen').classList.remove('hidden');
}

export async function handleSignedInUser(fbUser) {
    state.currentUser = fbUser;
    state.hasLoadedProfileOnce = false;
    state.isAdmin = false;
    state.adminUids = new Set();

    try {
        const snap = await getDoc(userDoc(fbUser.uid));
        if (!snap.exists()) {
            const fallbackNick = fbUser.email ? fbUser.email.split('@')[0].slice(0, 16) : `Hráč_${fbUser.uid.slice(0, 4)}`;
            const newProfile = {
                nickname: fallbackNick.length >= 3 ? fallbackNick : `Hráč_${fbUser.uid.slice(0, 4)}`,
                email: fbUser.email || '',
                avatar: state.selectedAvatar || '😎',
                credits: 10,
                lastDailyClaim: getTodayStr(),
                wins: 0,
                gamesPlayed: 0,
                banned: false,
                banReason: '',
                createdAt: Date.now()
            };
            await setDoc(userDoc(fbUser.uid), newProfile);
            state.userProfile = { uid: fbUser.uid, ...newProfile };
        } else {
            state.userProfile = { uid: fbUser.uid, ...snap.data() };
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

        document.getElementById('loading-screen').classList.add('hidden');
        document.getElementById('auth-screen').classList.add('hidden');
        document.getElementById('banned-screen').classList.add('hidden');
        document.getElementById('main-header').classList.remove('hidden');
        document.getElementById('lobby-view').classList.remove('hidden');

        updateHeaderUI();
        startRealtimeListeners();
        startMidnightCountdown();
    } catch (err) {
        console.error("Chyba načtení profilu:", err);
        showToast("Nepodařilo se načíst tvůj profil z databáze.", "error");
    }
}

export function showAuthScreen() {
    stopRealtimeListeners();
    closeAdminModal();
    clearSlotAnimTimers();
    state.currentUser = null;
    state.userProfile = null;
    state.hasLoadedProfileOnce = false;
    state.isAdmin = false;
    state.adminUids = new Set();
    state.currentRoomId = null;
    state.currentRoomData = null;

    document.getElementById('open-admin-btn').classList.add('hidden');
    document.getElementById('loading-screen').classList.add('hidden');
    document.getElementById('banned-screen').classList.add('hidden');
    document.getElementById('main-header').classList.add('hidden');
    document.getElementById('lobby-view').classList.add('hidden');
    document.getElementById('room-view').classList.add('hidden');
    document.getElementById('slot-view').classList.add('hidden');
    document.getElementById('auth-screen').classList.remove('hidden');
}

export async function performLogout(toastMsg = "Byl jsi bezpečně odhlášen.") {
    if (state.currentRoomId) await leaveRoom();
    try {
        await signOut(auth);
    } catch (err) {
        console.error("Chyba odhlášení:", err);
    }
    showAuthScreen();
    if (toastMsg) showToast(toastMsg, "info");
}

export function startRealtimeListeners() {
    ensureFixedTablesExist();

    // Sledování kolekce správců (zapisovatelná pouze ve Firebase Console)
    state.unsubscribeAdmins = onSnapshot(adminsCol(), (snapshot) => {
        const nextAdmins = new Set();
        snapshot.forEach(docSnap => nextAdmins.add(docSnap.id));
        state.adminUids = nextAdmins;
        state.isAdmin = Boolean(state.currentUser && state.adminUids.has(state.currentUser.uid));
        updateHeaderUI();
        renderLeaderboard(Object.values(state.allUsersMap));
        if (state.currentRoomData) {
            if (state.currentRoomData.gameType === 'automat') renderSlotRoomUI();
            else renderRoomUI();
        }
        refreshAdminPanelIfOpen();
    }, (err) => {
        console.warn("Kolekce admins zatím neexistuje nebo není přístupná:", err.code);
        state.isAdmin = false;
        updateHeaderUI();
    });

    state.unsubscribeUsers = onSnapshot(usersCol(), (snapshot) => {
        const users = [];
        state.allUsersMap = {};
        let foundCurrentUser = false;

        snapshot.forEach(docSnap => {
            const data = { uid: docSnap.id, ...docSnap.data() };
            users.push(data);
            state.allUsersMap[docSnap.id] = data;
            if (state.currentUser && docSnap.id === state.currentUser.uid) {
                foundCurrentUser = true;
                state.userProfile = data;
            }
        });

        // Pokud byl účet smazán správcem za běhu
        if (state.currentUser && state.hasLoadedProfileOnce && !foundCurrentUser) {
            performLogout("Tvůj herní účet byl smazán správcem.");
            return;
        }

        // Pokud byl účet zabanován správcem za běhu
        if (state.userProfile && state.userProfile.banned && !state.isAdmin) {
            showBannedScreen(state.userProfile.banReason);
            return;
        }

        updateHeaderUI();
        renderFixedTables();
        renderLeaderboard(users);
        if (state.currentRoomData) {
            if (state.currentRoomData.gameType === 'automat') renderSlotRoomUI();
            else renderRoomUI();
        }
        refreshAdminPanelIfOpen();
    }, (err) => console.error("Chyba listeneru uživatelů:", err));

    state.unsubscribeRooms = onSnapshot(roomsCol(), (snapshot) => {
        state.fixedTablesMap = {};
        snapshot.forEach(docSnap => {
            state.fixedTablesMap[docSnap.id] = { id: docSnap.id, ...docSnap.data() };
        });
        renderFixedTables();
        refreshAdminPanelIfOpen();
    }, (err) => console.error("Chyba listeneru stolů:", err));
}
