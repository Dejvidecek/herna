import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
import {
    getAuth,
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword,
    signOut,
    sendPasswordResetEmail,
    onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import {
    getFirestore,
    doc,
    getDoc,
    setDoc,
    updateDoc,
    deleteDoc,
    addDoc,
    getDocs,
    onSnapshot,
    collection,
    query,
    where,
    orderBy,
    limit,
    runTransaction,
    deleteField
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

const firebaseConfig = {
    apiKey: "AIzaSyAYaShya8Tx-tNocvDI3G7N7Z23LeeQh-k",
    authDomain: "herna-5a734.firebaseapp.com",
    projectId: "herna-5a734",
    storageBucket: "herna-5a734.firebasestorage.app",
    messagingSenderId: "122173272777",
    appId: "1:122173272777:web:ecc4d2658d1dc3ea8dd318",
    measurementId: "G-SFWDQVX13H"
};

export const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
auth.languageCode = 'cs';
export const db = getFirestore(app);

// Re-export funkcí ze stejné verze Firebase SDK pro ostatní moduly
export {
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword,
    signOut,
    sendPasswordResetEmail,
    onAuthStateChanged,
    doc,
    getDoc,
    setDoc,
    updateDoc,
    deleteDoc,
    addDoc,
    getDocs,
    onSnapshot,
    collection,
    query,
    where,
    orderBy,
    limit,
    runTransaction,
    deleteField
};

function assertValidDocId(value, label) {
    if (typeof value !== 'string' || !value.trim() || value.includes('/') || value === '.' || value === '..') {
        throw new Error(`Neplatné ID (${label}): očekává se neprázdný řetězec bez znaku "/".`);
    }
    return value;
}

function assertPlainPayload(payload, label) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new TypeError(`Neplatná data pro zápis (${label}): očekává se objekt.`);
    }
    return payload;
}

// Odkazy na kolekce a dokumenty
export const usersCol = () => collection(db, 'users');
export const userDoc = (uid) => doc(db, 'users', assertValidDocId(uid, 'user'));
export const roomsCol = () => collection(db, 'rooms');
export const roomDoc = (roomId) => doc(db, 'rooms', assertValidDocId(roomId, 'room'));
export const adminsCol = () => collection(db, 'admins');
export const duelsCol = () => collection(db, 'duels');
export const duelDoc = (duelId) => doc(db, 'duels', assertValidDocId(duelId, 'duel'));
export const matchHistoryCol = () => collection(db, 'matchHistory');
export const matchHistoryDoc = (historyId) => doc(db, 'matchHistory', assertValidDocId(historyId, 'matchHistory'));

// Pomocné funkce pro čtení a zápis
export async function readRoom(tableId) {
    const snap = await getDoc(roomDoc(tableId));
    return snap.exists() ? { ...snap.data(), id: snap.id } : null;
}

export async function writeRoomUpdate(tableId, payload) {
    assertPlainPayload(payload, 'room');
    return updateDoc(roomDoc(tableId), payload);
}

export async function writeUserUpdate(uid, payload) {
    assertPlainPayload(payload, 'user');
    return updateDoc(userDoc(uid), payload);
}

export async function deleteUserRecord(uid) {
    return deleteDoc(userDoc(uid));
}

export async function readUser(uid) {
    const snap = await getDoc(userDoc(uid));
    return snap.exists() ? { ...snap.data(), uid: snap.id } : null;
}

export async function readDuel(duelId) {
    const snap = await getDoc(duelDoc(duelId));
    return snap.exists() ? { ...snap.data(), id: snap.id } : null;
}

export async function writeDuelUpdate(duelId, payload) {
    assertPlainPayload(payload, 'duel');
    return updateDoc(duelDoc(duelId), payload);
}

export async function deleteDuelRecord(duelId) {
    return deleteDoc(duelDoc(duelId));
}