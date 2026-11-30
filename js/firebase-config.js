/**
 * Firebase webes konfiguráció.
 *
 * FONTOS: ez az érték a Firebase-ben TERVEZETTEN publikus (az apiKey nem titok, csak
 * azonosítja a projektet). A biztonságot NEM ez, hanem a Firestore Security Rules
 * (firestore.rules) és a Firebase Authentication adja. A korábbi "védett összeállítás"
 * (XOR + base64) látszatvédelem volt, ezért kivettem.
 */
window.IDLE_BREAKOUT_FIREBASE_CONFIG = {
  "apiKey": "AIzaSyDt75-C2qiVYK1IWjVCWGf937Cd3Uq8bos",
  "authDomain": "blockos-888b6.firebaseapp.com",
  "projectId": "blockos-888b6",
  "storageBucket": "blockos-888b6.firebasestorage.app",
  "messagingSenderId": "156138090495",
  "appId": "1:156138090495:web:93963ea41b557e6e15c1ca",
  "measurementId": "G-5K5LCRPYS0"
};
