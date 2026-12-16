import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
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
    onSnapshot,
    collection,
    runTransaction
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

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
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
    onSnapshot,
    collection,
    runTransaction
};

// Odkazy na kolekce a dokumenty
export const usersCol = () => collection(db, 'users');
export const userDoc = (uid) => doc(db, 'users', uid);
export const roomsCol = () => collection(db, 'rooms');
export const roomDoc = (roomId) => doc(db, 'rooms', roomId);
export const adminsCol = () => collection(db, 'admins');

// Pomocné funkce pro čtení a zápis
export async function readRoom(tableId) {
    const snap = await getDoc(roomDoc(tableId));
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export function writeRoomUpdate(tableId, payload) {
    return updateDoc(roomDoc(tableId), payload);
}

export function writeUserUpdate(uid, payload) {
    return updateDoc(userDoc(uid), payload);
}

export function deleteUserRecord(uid) {
    return deleteDoc(userDoc(uid));
}

export async function readUser(uid) {
    const snap = await getDoc(userDoc(uid));
    return snap.exists() ? { uid: snap.id, ...snap.data() } : null;
}
