/**
 * CloudAuthManager - Valódi Bejelentkezés, Regisztráció és Felhőmentés (Firebase Auth + Firestore)
 * + Offline biztonsági mentési kód (Export / Import) tartalékként.
 */
class CloudAuthManager {
  constructor(game) {
    this.game = game;
    this.app = null;
    this.auth = null;
    this.db = null;
    this.currentUser = null;
    this.isReady = false;
    this.isConfigured = false;
    this.lastCloudSaveMs = 0;
    this.pendingCloudSave = false;
    this.cloudAutoSaveTimer = 0;
    this.lastLbSyncMs = 0;
    this.lbSyncTimer = 0;
    this.lastLbSyncSig = '';
    this.lastSyncedBb = null;
    this.lastSyncedBt = null;
    this.activeTab = 'login'; // 'login' | 'register'
    this.suppressNextAuthLoad = false;
    this.initialCloudSyncDone = false;
    this.leaderboardUnsub = null;
    this.ownSaveUnsub = null;
    this._liveCloudSyncTimer = null;
    this._lastRemoteSyncToastAt = 0;
    this._authOpInFlight = false;
    this._busyStartedAt = 0;
    this._deletedExpiredGuestDocs = new Set();
    this.deviceSessionId = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  }

  deleteExpiredGuestDoc() { /* vendég nem kerül a szerverre */ }

  init() {
    this.bindModalEvents();
    this.isConfigured = this.checkConfigValid();

    const warnBanner = document.getElementById('auth-config-warning');
    if (warnBanner) {
      warnBanner.style.display = this.isConfigured ? 'none' : 'block';
      if (!this.isConfigured) {
        warnBanner.innerHTML = '💾 <strong>Helyi / Offline mód aktív:</strong> A Firebase nincs beállítva a <code>js/firebase-config.js</code> fájlban, ezért a felhő-bejelentkezés és törlés le van tiltva. A haladásod helyben (<code>localStorage</code>) + jobb oldalt <strong>JSON / mentési kóddal</strong> biztonságosan menthető!';
      }
    }

    if (!this.isConfigured) {
      this.setBusy(false);
      this.updateAuthUI();
      if (this.game && typeof this.game.updateLeaderboardConnUI === 'function') {
        this.game.updateLeaderboardConnUI();
      }
      return;
    }

    if (typeof firebase === 'undefined' || !firebase.initializeApp) {
      console.warn('Firebase SDK nem töltődött be (offline mód vagy blokkolt script).');
      this.isReady = false;
      if (warnBanner) {
        warnBanner.style.display = 'block';
        warnBanner.innerHTML = '💾 <strong>Offline mód:</strong> A Firebase SDK jelenleg nem érhető el. A felhőfunkciók szünetelnek; használd a helyi mentést vagy a JSON / mentési kód exportot.';
      }
      this.showError('A Firebase felhőszolgáltatás jelenleg nem érhető el (helyi mentés + JSON/kód export aktív).');
      this.setBusy(false);
      this.updateAuthUI();
      if (this.game && typeof this.game.updateLeaderboardConnUI === 'function') {
        this.game.updateLeaderboardConnUI();
      }
      return;
    }

    try {
      const cfg = window.IDLE_BREAKOUT_FIREBASE_CONFIG;
      this.app = firebase.apps && firebase.apps.length ? firebase.app() : firebase.initializeApp(cfg);
      this.auth = firebase.auth();
      this.db = firebase.firestore();
      this.isReady = true;
      this.setBusy(false);

      // Maradjon bejelentkezve az oldalon az újratöltések között is
      this.auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(() => {});

      this.auth.onAuthStateChanged((user) => this.handleAuthStateChanged(user));

      // Globális Firestore ranglista figyelése (tartós mentés offline játékosokkal együtt)
      this.listenCloudLeaderboard();
      this.listenServerConfig();
      this.syncLeaderboardToCloud(true);
      this.updateAuthUI();
      if (this.game && typeof this.game.updateLeaderboardConnUI === 'function') {
        this.game.updateLeaderboardConnUI();
      }
    } catch (err) {
      console.error('Firebase init hiba:', err);
      this.isReady = false;
      this.showError('Firebase inicializálási hiba: ' + (err.message || err));
      this.setBusy(false);
      this.updateAuthUI();
      if (this.game && typeof this.game.updateLeaderboardConnUI === 'function') {
        this.game.updateLeaderboardConnUI();
      }
    }
  }

  checkConfigValid() {
    const cfg = window.IDLE_BREAKOUT_FIREBASE_CONFIG;
    if (!cfg || typeof cfg !== 'object') return false;
    if (!cfg.apiKey || cfg.apiKey.includes('IDE_IRD')) return false;
    if (!cfg.projectId || cfg.projectId.includes('IDE_IRD')) return false;
    if (!cfg.authDomain || cfg.authDomain.includes('IDE_IRD')) return false;
    return true;
  }

  openAuthModal(tab = 'login', prefillName = '') {
    const modal = document.getElementById('auth-modal');
    if (this.game && typeof this.game.closeAllModals === 'function') {
      this.game.closeAllModals('auth-modal');
    }
    this.clearError();
    this.hideDeleteConfirm();
    if (!this._authOpInFlight || (this._busyStartedAt && Date.now() - this._busyStartedAt > 8000)) {
      this.setBusy(false);
    }
    this.updateAuthUI();
    if (!this.currentUser) {
      this.switchAuthTab(tab === 'register' ? 'register' : 'login');
      if (tab === 'register' && prefillName) {
        const regNameEl = document.getElementById('auth-reg-name');
        if (regNameEl && !regNameEl.value.trim()) {
          regNameEl.value = String(prefillName).trim();
        }
      }
    }
    if (modal) modal.classList.add('open');
    if (window.soundEngine) window.soundEngine.playClickHit();
  }

  closeAuthModal() {
    const modal = document.getElementById('auth-modal');
    this.hideDeleteConfirm();
    if (modal) modal.classList.remove('open');
  }

  dismissAuthAndWelcomeModals() {
    this.closeAuthModal();
    if (this.game && typeof this.game.closeModal === 'function') {
      this.game.closeModal('auth-modal');
    }
    if (this.game && typeof this.game.closeWelcomeMenu === 'function') {
      this.game.closeWelcomeMenu();
    }
    const authEl = document.getElementById('auth-modal');
    const welEl = document.getElementById('welcome-menu-modal');
    if (authEl) authEl.classList.remove('open');
    if (welEl) welEl.classList.remove('open');
  }

  bindModalEvents() {
    const openBtn = document.getElementById('btn-open-auth');
    const lbPcTrigger = document.getElementById('lb-auth-status-pc');
    const lbMobTrigger = document.getElementById('lb-auth-status-mobile');
    const closeX = document.getElementById('btn-close-auth');
    const closeFooter = document.getElementById('btn-close-auth-footer');

    const openModal = () => this.openAuthModal('login');
    const closeModal = () => {
      this.closeAuthModal();
      if (window.soundEngine) window.soundEngine.playClickHit();
    };

    if (openBtn) openBtn.addEventListener('click', openModal);
    if (lbPcTrigger) lbPcTrigger.addEventListener('click', openModal);
    if (lbMobTrigger) lbMobTrigger.addEventListener('click', openModal);
    if (closeX) closeX.addEventListener('click', closeModal);
    if (closeFooter) closeFooter.addEventListener('click', closeModal);

    // Tab váltás: Bejelentkezés / Regisztráció
    const tabLogin = document.getElementById('btn-auth-tab-login');
    const tabReg = document.getElementById('btn-auth-tab-register');
    if (tabLogin) tabLogin.addEventListener('click', () => this.switchAuthTab('login'));
    if (tabReg) tabReg.addEventListener('click', () => this.switchAuthTab('register'));

    // Űrlapok
    const loginForm = document.getElementById('auth-login-form');
    if (loginForm) {
      loginForm.addEventListener('submit', (e) => {
        e.preventDefault();
        this.loginWithEmail();
      });
    }

    const forgotBtn = document.getElementById('btn-auth-forgot-password');
    if (forgotBtn) {
      forgotBtn.addEventListener('click', () => this.sendPasswordReset());
    }

    const regForm = document.getElementById('auth-register-form');
    if (regForm) {
      regForm.addEventListener('submit', (e) => {
        e.preventDefault();
        this.registerWithEmail();
      });
    }

    // Bejelentkezett állapot műveletek
    const saveNowBtn = document.getElementById('btn-cloud-save-now');
    const loadNowBtn = document.getElementById('btn-cloud-load-now');
    const logoutBtn = document.getElementById('btn-auth-logout');
    const deleteOpenBtn = document.getElementById('btn-auth-delete-open');
    const deleteConfirmBtn = document.getElementById('btn-auth-delete-confirm');
    const deleteCancelBtn = document.getElementById('btn-auth-delete-cancel');

    if (saveNowBtn) saveNowBtn.addEventListener('click', () => this.saveToCloud(true));
    if (loadNowBtn) loadNowBtn.addEventListener('click', () => this.manualPullFromCloud());
    if (logoutBtn) logoutBtn.addEventListener('click', () => this.logout());
    if (deleteOpenBtn) deleteOpenBtn.addEventListener('click', () => this.openDeleteConfirm());
    if (deleteCancelBtn) deleteCancelBtn.addEventListener('click', () => this.hideDeleteConfirm());
    if (deleteConfirmBtn) deleteConfirmBtn.addEventListener('click', () => this.deleteAccount());

    // Offline Biztonsági Kód (Export / Import)
    const exportBtn = document.getElementById('btn-export-save-code');
    const importBtn = document.getElementById('btn-import-save-code');
    if (exportBtn) exportBtn.addEventListener('click', () => this.exportSaveCode());
    if (importBtn) importBtn.addEventListener('click', () => this.importSaveCode());
  }

  switchAuthTab(tab) {
    this.activeTab = tab;
    this.clearError();
    const isLogin = (tab === 'login');

    const tabLogin = document.getElementById('btn-auth-tab-login');
    const tabReg = document.getElementById('btn-auth-tab-register');
    const loginForm = document.getElementById('auth-login-form');
    const regForm = document.getElementById('auth-register-form');

    if (tabLogin) tabLogin.classList.toggle('active', isLogin);
    if (tabReg) tabReg.classList.toggle('active', !isLogin);
    if (loginForm) loginForm.style.display = isLogin ? 'flex' : 'none';
    if (regForm) regForm.style.display = isLogin ? 'none' : 'flex';
  }

  showError(msg) {
    const okBox = document.getElementById('auth-success-box');
    if (okBox) {
      okBox.textContent = '';
      okBox.style.display = 'none';
    }
    const box = document.getElementById('auth-error-box');
    if (box) {
      box.textContent = msg;
      box.style.display = 'block';
    }
  }

  showSuccess(msg) {
    const errBox = document.getElementById('auth-error-box');
    if (errBox) {
      errBox.textContent = '';
      errBox.style.display = 'none';
    }
    const okBox = document.getElementById('auth-success-box');
    if (okBox) {
      okBox.textContent = msg;
      okBox.style.display = 'block';
    }
  }

  clearError() {
    const box = document.getElementById('auth-error-box');
    if (box) {
      box.textContent = '';
      box.style.display = 'none';
    }
    const okBox = document.getElementById('auth-success-box');
    if (okBox) {
      okBox.textContent = '';
      okBox.style.display = 'none';
    }
  }

  setBusy(busy) {
    this._authOpInFlight = !!busy;
    this._busyStartedAt = busy ? Date.now() : 0;
    const cloudUnavailable = !this.isConfigured || !this.isReady;
    for (const id of [
      'btn-auth-submit-login',
      'btn-auth-forgot-password',
      'btn-auth-submit-register',
      'btn-cloud-save-now',
      'btn-cloud-load-now',
      'btn-auth-logout',
      'btn-auth-delete-open',
      'btn-auth-delete-confirm'
    ]) {
      const el = document.getElementById(id);
      if (el) {
        el.disabled = !!busy || cloudUnavailable;
        if (cloudUnavailable) {
          el.title = 'Helyi/Offline módban nem elérhető (a Firebase nincs konfigurálva).';
        }
      }
    }
  }

  withTimeout(promise, ms = 8000, msg = 'A felhős kapcsolat túllépte az időkorlátot. Próbáld újra!') {
    let timer = null;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(msg);
          err.code = 'timeout';
          reject(err);
        }, ms);
      })
    ]).finally(() => { if (timer) clearTimeout(timer); });
  }

  getResolvedAccountName(user = this.currentUser, extraCandidates = []) {
    const candidates = [
      this.game && this.game.playerName,
      ...(Array.isArray(extraCandidates) ? extraCandidates : []),
      user && user.displayName
    ];
    for (const c of candidates) {
      const clean = String(c || '').trim().slice(0, 12);
      if (clean && clean.toLowerCase() !== 'játékos') return clean;
    }
    return 'Játékos';
  }

  translateFirebaseError(err) {
    const code = (err && err.code) || '';
    switch (code) {
      case 'timeout':
        return (err && err.message) || 'A felhős kapcsolat túllépte az időkorlátot!';
      case 'auth/invalid-email':
        return 'Érvénytelen e-mail cím formátum!';
      case 'auth/user-disabled':
        return 'Ez a fiók le van tiltva.';
      case 'auth/user-not-found':
      case 'auth/wrong-password':
      case 'auth/invalid-credential':
        return 'Hibás e-mail cím vagy jelszó!';
      case 'auth/email-already-in-use':
        return 'Ezzel az e-mail címmel már regisztráltak fiókot!';
      case 'auth/weak-password':
        return 'A jelszónak legalább 6 karakter hosszúnak kell lennie!';
      case 'auth/requires-recent-login':
        return 'Biztonsági okból add meg újra a jelszavad a fiók törléséhez!';
      case 'auth/too-many-requests':
        return 'Túl sok sikertelen próbálkozás. Kérlek várj egy kicsit!';
      case 'auth/network-request-failed':
        return 'Hálózati hiba! Ellenőrizd az internetkapcsolatot.';
      case 'permission-denied':
        return 'Adatbázis jogosultsági hiba (ellenőrizd a Firestore szabályokat)!';
      default:
        return (err && err.message) ? err.message : 'Ismeretlen hiba történt.';
    }
  }

  async registerWithEmail() {
    this.clearError();
    if (!this.isReady) {
      this.showError('Előbb állítsd be a Firebase projekt adatait a js/firebase-config.js fájlban!');
      return;
    }

    const nameEl = document.getElementById('auth-reg-name');
    const emailEl = document.getElementById('auth-reg-email');
    const passEl = document.getElementById('auth-reg-password');

    const rawName = (nameEl ? nameEl.value : '').trim();
    const email = (emailEl ? emailEl.value : '').trim();
    const password = passEl ? passEl.value : '';

    const regNameWarn = document.getElementById('auth-reg-name-warn');
    const regPassWarn = document.getElementById('auth-reg-pass-warn');
    if (regNameWarn) regNameWarn.style.display = rawName.length > 12 ? 'block' : 'none';
    if (regPassWarn) regPassWarn.style.display = password.length > 20 ? 'block' : 'none';

    const nameCheck = (this.game && typeof this.game.validatePlayerName === 'function')
      ? this.game.validatePlayerName(rawName, { allowDefault: false })
      : { ok: !!(rawName && rawName.toLowerCase() !== 'játékos' && rawName.length <= 12), value: rawName.slice(0, 12), error: 'Kérlek adj meg egy egyedi játékosnevet (1–12 karakter)!' };
    if (!nameCheck.ok) {
      this.showError(nameCheck.error.replace(/^⚠️\s*/, ''));
      return;
    }
    const playerName = nameCheck.value;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      this.showError('Kérlek adj meg egy érvényes e-mail címet (pl. nev@domain.hu)!');
      return;
    }
    if (password.length < 6 || password.length > 20) {
      this.showError('A jelszónak 6 és 20 karakter között kell lennie!');
      return;
    }

    this.setBusy(true);
    this.suppressNextAuthLoad = true;
    try {
      const cred = await this.withTimeout(
        this.auth.createUserWithEmailAndPassword(email, password),
        8000,
        'A regisztráció túllépte az időkorlátot. Próbáld újra!'
      );
      const user = cred.user;
      if (user) {
        try {
          await user.updateProfile({ displayName: playerName });
        } catch (e) {}

        // Ha egy korábban kijelentkezett MÁSIK fiók adata maradt helyben, tiszta lappal induljon az új fiók!
        const existingLocal = this.game.readRawLocalSave();
        if (existingLocal && existingLocal.saveOwnerUid && existingLocal.saveOwnerUid !== user.uid) {
          this.game.resetToFreshGuestState(false);
        }

        this.game.setPlayerNameDirect(playerName);
        this.currentUser = user;
        this.game.saveOwnerUid = user.uid;
        this.initialCloudSyncDone = true;
        this.dismissAuthAndWelcomeModals();
        await this.saveToCloud(true, { allowBeforeInitialSync: true });
        this.listenOwnCloudSave(user.uid);
        this.game.broadcastMyStatus();
        this.syncLeaderboardToCloud(true);
        this.updateAuthUI();
        this.dismissAuthAndWelcomeModals();
        this.game.showToast(`🎉 <strong>Sikeres regisztráció!</strong> Üdvözlünk, ${playerName}! A haladásod mostantól a felhőbe mentődik.`, 4500);
      }
    } catch (err) {
      this.suppressNextAuthLoad = false;
      this.showError(this.translateFirebaseError(err));
    } finally {
      this.setBusy(false);
    }
  }

  async loginWithEmail() {
    this.clearError();
    if (!this.isReady) {
      this.showError('Előbb állítsd be a Firebase projekt adatait a js/firebase-config.js fájlban!');
      return;
    }

    const emailEl = document.getElementById('auth-login-email');
    const passEl = document.getElementById('auth-login-password');
    const email = (emailEl ? emailEl.value : '').trim();
    const password = passEl ? passEl.value : '';

    const loginPassWarn = document.getElementById('auth-login-pass-warn');
    if (loginPassWarn) loginPassWarn.style.display = password.length > 20 ? 'block' : 'none';

    if (!email || !password) {
      this.showError('Add meg az e-mail címed és a jelszavad!');
      return;
    }
    if (password.length > 20) {
      this.showError('A jelszó legfeljebb 20 karakter lehet!');
      return;
    }

    this.setBusy(true);
    this.suppressNextAuthLoad = true;
    try {
      const cred = await this.withTimeout(
        this.auth.signInWithEmailAndPassword(email, password),
        8000,
        'A bejelentkezés túllépte az időkorlátot. Próbáld újra!'
      );
      if (cred && cred.user) {
        this.currentUser = cred.user;
        this.initialCloudSyncDone = false;
        this.dismissAuthAndWelcomeModals();
        const resolved = this.getResolvedAccountName(cred.user);
        if (resolved !== 'Játékos' && (!this.game.playerName || this.game.playerName.trim().toLowerCase() === 'játékos')) {
          this.game.setPlayerNameDirect(resolved);
        }
        try {
          await this.syncOnLogin(cred.user, true);
        } finally {
          this.initialCloudSyncDone = true;
        }
        this.listenOwnCloudSave(cred.user.uid);
        this.game.broadcastMyStatus();
        this.syncLeaderboardToCloud(true);
        this.updateAuthUI();
        this.dismissAuthAndWelcomeModals();
      }
    } catch (err) {
      this.suppressNextAuthLoad = false;
      this.showError(this.translateFirebaseError(err));
    } finally {
      this.setBusy(false);
    }
  }

  async sendPasswordReset() {
    this.clearError();
    if (!this.isReady || !this.auth) {
      this.showError('A felhőszolgáltatás jelenleg nem érhető el (ellenőrizd az internetkapcsolatot).');
      return;
    }

    const emailEl = document.getElementById('auth-login-email');
    const email = (emailEl ? emailEl.value : '').trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      this.showError('Írd be fent a regisztrált e-mail címedet, majd kattints újra a jelszó-visszaállítás gombra!');
      if (emailEl) emailEl.focus();
      return;
    }

    const nowMs = Date.now();
    if (this._lastResetSentAt && (nowMs - this._lastResetSentAt) < 45000) {
      const waitSec = Math.ceil((45000 - (nowMs - this._lastResetSentAt)) / 1000);
      this.showError(`Kérlek várj még ${waitSec} másodpercet az újabb visszaállító e-mail kéréséig!`);
      return;
    }

    this.setBusy(true);
    try {
      this.auth.languageCode = 'hu';
      await this.withTimeout(
        this.auth.sendPasswordResetEmail(email),
        8000,
        'A jelszó-visszaállító kérés túllépte az időkorlátot. Próbáld újra!'
      );
      this._lastResetSentAt = Date.now();
      this.showSuccess(`✅ Jelszó-visszaállító e-mail elküldve ide: ${email}! Ellenőrizd a beérkező leveleket és a Spam / Promóciók mappát is!`);
      if (window.soundEngine) window.soundEngine.playCoin();
      if (this.game && typeof this.game.showToast === 'function') {
        this.game.showToast(`📧 <strong>Jelszó-visszaállító levél elküldve!</strong> (${this.game.escapeHtml(email)})`, 5000);
      }
    } catch (err) {
      const code = (err && err.code) || '';
      if (code === 'auth/user-not-found') {
        this.showError('Ezzel az e-mail címmel nem található regisztrált fiók!');
      } else {
        this.showError(this.translateFirebaseError(err));
      }
    } finally {
      this.setBusy(false);
    }
  }

  async logout() {
    this.clearError();
    if (!this.isReady) return;
    this.setBusy(true);
    try {
      // Kijelentkezés előtt csak akkor mentsünk, ha már sikeresen szinkronizáltunk belépéskor
      if (this.currentUser && this.initialCloudSyncDone) {
        await this.withTimeout(this.saveToCloud(true, { silent: true }), 2500).catch(() => {});
      }
      this.stopOwnCloudSaveListener();
      await this.withTimeout(this.auth.signOut(), 5000).catch(() => {});
      this.currentUser = null;
      this.initialCloudSyncDone = false;
      this.lastCloudSaveMs = 0;
      this.pendingCloudSave = false;
      this.hideDeleteConfirm();
      this.game.resetToFreshGuestState(true);
      this.updateAuthUI();
      this.game.showToast('🚪 Sikeres kijelentkezés. A felhőmentésed biztonságban megmaradt!', 4000);
    } catch (err) {
      this.showError(this.translateFirebaseError(err));
    } finally {
      this.setBusy(false);
    }
  }

  openDeleteConfirm() {
    this.clearError();
    const box = document.getElementById('auth-delete-confirm-box');
    const openBtn = document.getElementById('btn-auth-delete-open');
    const passWrap = document.getElementById('auth-delete-password-wrap');
    const passInput = document.getElementById('auth-delete-password');

    if (passInput) passInput.value = '';
    let needsRecentAuth = false;
    const lastSignIn = this.currentUser && this.currentUser.metadata ? this.currentUser.metadata.lastSignInTime : null;
    if (lastSignIn) {
      const ageMs = Date.now() - new Date(lastSignIn).getTime();
      if (ageMs > 4 * 60 * 1000) needsRecentAuth = true;
    }

    if (passWrap) passWrap.style.display = needsRecentAuth ? 'flex' : 'none';
    if (openBtn) openBtn.style.display = 'none';
    if (box) box.style.display = 'flex';
    if (window.soundEngine) window.soundEngine.playClickHit();
  }

  hideDeleteConfirm() {
    const box = document.getElementById('auth-delete-confirm-box');
    const openBtn = document.getElementById('btn-auth-delete-open');
    const passWrap = document.getElementById('auth-delete-password-wrap');
    const passInput = document.getElementById('auth-delete-password');

    if (box) box.style.display = 'none';
    if (passWrap) passWrap.style.display = 'none';
    if (passInput) passInput.value = '';
    if (openBtn) openBtn.style.display = '';
  }

  async deleteAccount() {
    this.clearError();
    if (!this.isReady || !this.currentUser) return;

    const user = this.currentUser;
    const uid = user.uid;
    const passWrap = document.getElementById('auth-delete-password-wrap');
    const passInput = document.getElementById('auth-delete-password');
    const passVisible = passWrap && passWrap.style.display !== 'none';
    const password = passInput ? passInput.value : '';

    if (passVisible && !password) {
      this.showError('Add meg a jelszavad a fiók végleges törléséhez!');
      return;
    }

    this.setBusy(true);
    let userBackup = null;
    let lbBackup = null;
    let deletedFromFirestore = false;

    try {
      if (password && user.email && typeof firebase !== 'undefined' && firebase.auth && firebase.auth.EmailAuthProvider) {
        const cred = firebase.auth.EmailAuthProvider.credential(user.email, password);
        await user.reauthenticateWithCredential(cred);
      }

      if (this.db) {
        const userRef = this.db.collection('users_s4').doc(uid);
        const lbRef = this.db.collection('leaderboard_s4').doc(uid);
        try {
          const [uSnap, lSnap] = await this.withTimeout(
            Promise.all([userRef.get(), lbRef.get()]),
            6000
          );
          if (uSnap.exists) userBackup = uSnap.data();
          if (lSnap.exists) lbBackup = lSnap.data();
          await this.withTimeout(Promise.all([userRef.delete(), lbRef.delete()]), 6000);
          deletedFromFirestore = true;
        } catch (fsErr) {
          console.warn('Firestore törlési figyelmeztetés:', fsErr);
        }
      }

      await user.delete();
      this.stopOwnCloudSaveListener();


      this.currentUser = null;
      this.lastCloudSaveMs = 0;
      this.pendingCloudSave = false;

      if (this.game.remotePlayers) {
        for (const k of Object.keys(this.game.remotePlayers)) {
          const entry = this.game.remotePlayers[k];
          if (k === uid || k === this.game.myPlayerId || (entry && entry.uid === uid)) {
            delete this.game.remotePlayers[k];
          }
        }
      }

      this.hideDeleteConfirm();
      this.game.resetToFreshGuestState(true);
      this.updateAuthUI();

      const modal = document.getElementById('auth-modal');
      if (modal) modal.classList.remove('open');
      this.game.showToast('🗑️ Fiókod és az összes felhőmentésed véglegesen törölve lett.', 5000);
    } catch (err) {
      if (err && err.code === 'auth/requires-recent-login') {
        if (deletedFromFirestore && this.db) {
          try {
            const restores = [];
            if (userBackup) restores.push(this.db.collection('users_s4').doc(uid).set(userBackup));
            if (lbBackup) restores.push(this.db.collection('leaderboard_s4').doc(uid).set(lbBackup));
            if (restores.length > 0) await Promise.all(restores);
          } catch (restoreErr) {
            console.warn('Firestore visszaállítási hiba:', restoreErr);
          }
        }
        if (passWrap) passWrap.style.display = 'flex';
        if (passInput) {
          passInput.value = '';
          passInput.focus();
        }
      }
      this.showError(this.translateFirebaseError(err));
    } finally {
      this.setBusy(false);
    }
  }

  compareSaveProgress(a, b) {
    const rebA = Math.max(0, Number(a?.rebirthCount) || 0);
    const rebB = Math.max(0, Number(b?.rebirthCount) || 0);
    if (rebA !== rebB) return rebA - rebB;
    const lvlA = Math.max(1, Number(a?.level) || 1);
    const lvlB = Math.max(1, Number(b?.level) || 1);
    if (lvlA !== lvlB) return lvlA - lvlB;
    const brkA = Math.max(0, Number(a?.totalBricksDestroyed) || 0);
    const brkB = Math.max(0, Number(b?.totalBricksDestroyed) || 0);
    return brkA - brkB;
  }

  async handleAuthStateChanged(user) {
    this.currentUser = user || null;
    this.updateAuthUI();

    if (user) {
      const resolved = this.getResolvedAccountName(user);
      if (resolved !== 'Játékos' && (!this.game.playerName || this.game.playerName.trim().toLowerCase() === 'játékos')) {
        this.game.setPlayerNameDirect(resolved);
      }
      this.dismissAuthAndWelcomeModals();
      if (this.suppressNextAuthLoad) {
        this.suppressNextAuthLoad = false;
        this.updateAuthUI();
        return;
      }
      this.game.saveOwnerUid = user.uid;
      this.initialCloudSyncDone = false;
      try {
        await this.syncOnLogin(user, false);
      } finally {
        this.initialCloudSyncDone = true;
      }
      this.listenOwnCloudSave(user.uid);
      this.listenUserServerState(user.uid);
      this.game.broadcastMyStatus();
      this.syncLeaderboardToCloud(true);
      this.updateAuthUI();
    } else {
      this.stopOwnCloudSaveListener();
      this.stopUserServerState();
      this.initialCloudSyncDone = false;
      this.game.renderLeaderboard();
    }
  }

  stopOwnCloudSaveListener() {
    if (this._liveCloudSyncTimer) {
      clearTimeout(this._liveCloudSyncTimer);
      this._liveCloudSyncTimer = null;
    }
    if (typeof this.ownSaveUnsub === 'function') {
      try { this.ownSaveUnsub(); } catch (e) {}
    }
    this.ownSaveUnsub = null;
  }

  listenOwnCloudSave(uid) {
    this.stopOwnCloudSaveListener();
    if (!this.db || !uid) return;
    try {
      this.ownSaveUnsub = this.db.collection('users_s4').doc(uid).onSnapshot((snap) => {
        if (!this.initialCloudSyncDone || !this.currentUser || this.currentUser.uid !== uid) return;
        if (!snap.exists || (snap.metadata && snap.metadata.hasPendingWrites)) return;
        const cloudDoc = snap.data();
        const cloudSave = cloudDoc && cloudDoc.saveData ? cloudDoc.saveData : null;
        if (!cloudSave) return;
        if (cloudDoc.deviceSessionId && cloudDoc.deviceSessionId === this.deviceSessionId) return;

        const localLive = {
          rebirthCount: this.game.rebirthCount || 0,
          level: this.game.level || 1,
          totalBricksDestroyed: this.game.totalBricksDestroyed || 0,
          appliedSeasonResetId: this.game.appliedSeasonResetId || null,
          appliedSeasonResetToken: this.game.appliedSeasonResetToken || null,
          lastSavedAt: Number(this.game.readRawLocalSave()?.lastSavedAt) || 0
        };
        const cloudIsPostReset = (typeof this.game.isSavePostSeasonReset === 'function')
          ? this.game.isSavePostSeasonReset(cloudSave)
          : (cloudSave.appliedSeasonResetId === 'clean_start_s4_v10');
        const localIsPostReset = (typeof this.game.isSavePostSeasonReset === 'function')
          ? this.game.isSavePostSeasonReset(localLive)
          : (localLive.appliedSeasonResetId === 'clean_start_s4_v10');
        if (!cloudIsPostReset && localIsPostReset) return;

        const progressCmp = this.compareSaveProgress(cloudSave, localLive);
        const cloudHasNewerAdmin = false;
        const cloudIsNewerSeason = cloudIsPostReset && !localIsPostReset;
        if (progressCmp < 0 && !cloudHasNewerAdmin && !cloudIsNewerSeason) return;

        const incomingTs = Math.max(Number(cloudDoc.updatedAt) || 0, Number(cloudSave.lastSavedAt) || 0);
        if (progressCmp === 0 && !cloudHasNewerAdmin && !cloudIsNewerSeason && incomingTs <= (this.lastCloudSaveMs || 0) + 800) return;

        const effectiveCloudSave = { ...cloudSave };
        if ((!effectiveCloudSave.playerName || effectiveCloudSave.playerName === 'Játékos') && (cloudDoc.playerName || this.currentUser.displayName)) {
          effectiveCloudSave.playerName = cloudDoc.playerName || this.currentUser.displayName;
        }
        this.game.applySaveData(effectiveCloudSave, { isLiveReload: true, ownerUid: uid });
        this.lastCloudSaveMs = Math.max(this.lastCloudSaveMs || 0, incomingTs);
        this.updateAuthUI();
        const now = Date.now();
        if (now - (this._lastRemoteSyncToastAt || 0) > 10000) {
          this._lastRemoteSyncToastAt = now;
          this.game.showToast('☁️ Haladás szinkronizálva a másik eszközödről!', 3200);
        }
      }, () => {});
    } catch (e) {}
  }

  scheduleLiveCloudSync(delayMs = 1200) {
    if (!this.isReady || !this.db || !this.currentUser || !this.initialCloudSyncDone) return;
    if (this._liveCloudSyncTimer) clearTimeout(this._liveCloudSyncTimer);
    this._liveCloudSyncTimer = setTimeout(() => {
      this._liveCloudSyncTimer = null;
      this.saveToCloud(true, { silent: true });
    }, delayMs);
  }

  async syncOnLogin(user, fromExplicitLogin) {
    if (!this.db || !user) return;
    try {
      const docRef = this.db.collection('users_s4').doc(user.uid);
      const snap = await this.withTimeout(
        docRef.get(),
        8000,
        'A felhőmentés lekérése túllépte az időkorlátot.'
      );

      if (snap.exists) {
        const cloudDoc = snap.data();
        const cloudSave = cloudDoc && cloudDoc.saveData ? cloudDoc.saveData : null;
        const healedName = this.getResolvedAccountName(user, [cloudSave && cloudSave.playerName, cloudDoc && cloudDoc.playerName]);
        if (healedName !== 'Játékos' && (!this.game.playerName || this.game.playerName.trim().toLowerCase() === 'játékos')) {
          this.game.setPlayerNameDirect(healedName);
        }
        if (cloudSave) {
          const localRaw = this.game.readRawLocalSave();
          const hasForeignOwner = !!(localRaw && localRaw.saveOwnerUid && localRaw.saveOwnerUid !== user.uid);
          const sameOwner = !!(localRaw && localRaw.saveOwnerUid === user.uid);

          const liveSnap = {
            rebirthCount: this.game.rebirthCount || 0,
            level: this.game.level || 1,
            totalBricksDestroyed: this.game.totalBricksDestroyed || 0,
            lastSavedAt: this.game.offlineProgressAppliedAt || Number(localRaw?.lastSavedAt) || 0,
            appliedSeasonResetId: this.game.appliedSeasonResetId || localRaw?.appliedSeasonResetId || null,
            appliedSeasonResetToken: this.game.appliedSeasonResetToken || localRaw?.appliedSeasonResetToken || null
          };
          const rawSnap = localRaw || { rebirthCount: 0, level: 1, totalBricksDestroyed: 0, lastSavedAt: 0, appliedSeasonResetId: null, appliedSeasonResetToken: null };
          const bestLocal = (!hasForeignOwner && this.compareSaveProgress(liveSnap, rawSnap) >= 0) ? liveSnap : rawSnap;

          const checkPostReset = (s) => (typeof this.game.isSavePostSeasonReset === 'function')
            ? this.game.isSavePostSeasonReset(s)
            : (s && s.appliedSeasonResetId === 'clean_start_s4_v10');
          const localHasSeason = !hasForeignOwner && (checkPostReset(bestLocal) || checkPostReset(liveSnap));
          const cloudHasSeason = checkPostReset(cloudSave);

          if (localHasSeason && !cloudHasSeason && sameOwner && !fromExplicitLogin) {
            if (typeof this.game.collectLegacyCosmeticsFromSave === 'function') {
              this.game.collectLegacyCosmeticsFromSave(cloudSave);
            }
            this.game.saveOwnerUid = user.uid;
            this.game.save();
            await this.saveToCloud(true, { silent: true, allowBeforeInitialSync: true });
            this.initialCloudSyncDone = true;
            this.updateAuthUI();
            return;
          }

          const progressCmp = hasForeignOwner ? -1 : this.compareSaveProgress(bestLocal, cloudSave);
          const cloudHasNewerAdmin = false;
          const localOfflineDidAdvance = !hasForeignOwner && !fromExplicitLogin && ((this.game.offlineProgressAppliedAt || 0) > 0);
          const localIsStrictlyNewerSameOwner = sameOwner && ((Number(bestLocal.lastSavedAt) || 0) > (Number(cloudSave.lastSavedAt) || 0)) && progressCmp >= 0;

          const shouldKeepLocalAndUpload = cloudHasSeason && !fromExplicitLogin && !hasForeignOwner && !cloudHasNewerAdmin && (
            progressCmp > 0 ||
            (localOfflineDidAdvance && progressCmp >= 0) ||
            localIsStrictlyNewerSameOwner
          );

          if (shouldKeepLocalAndUpload) {
            // A helyi / offline haladás frissebb vagy előrébb tart -> NE írjuk felül a régi felhőmentéssel!
            this.game.saveOwnerUid = user.uid;
            this.game.save();
            await this.saveToCloud(true, { silent: true, allowBeforeInitialSync: true });
          } else {
            // Ha másik gépen előrébb járt, vagy még Szezon 1 felhőmentése van:
            const isGuestProgress = !fromExplicitLogin ? false : (!sameOwner && (this.game.level > 1 || this.game.getTotalBalls() > 0 || this.game.rebirthCount > 0));
            let shouldLoadCloud = true;
            if (isGuestProgress && !localRaw?.saveOwnerUid) {
              shouldLoadCloud = confirm(
                `A fiókodhoz már tartozik felhőmentés (Rebirth: ${cloudSave.rebirthCount || 0}, Level: ${cloudSave.level || 1}).\n\n` +
                `Betöltsük a felhőmentést? (A jelenlegi helyi vendég haladás felülírásra kerül.)`
              );
            }

            if (shouldLoadCloud) {
              const effectiveCloudSave = { ...cloudSave };
              if ((!effectiveCloudSave.playerName || effectiveCloudSave.playerName === 'Játékos') && (cloudDoc.playerName || user.displayName)) {
                effectiveCloudSave.playerName = cloudDoc.playerName || user.displayName;
              }
              this.game.applySaveData(effectiveCloudSave, { isLiveReload: true, ownerUid: user.uid });
              this.lastCloudSaveMs = cloudSave.lastSavedAt || Date.now();
              this.updateAuthUI();

              if (!cloudHasSeason) {
                await this.saveToCloud(true, { silent: true, allowBeforeInitialSync: true });
              } else {
                const cloudOfflineSec = cloudSave.lastSavedAt ? ((Date.now() - Number(cloudSave.lastSavedAt)) / 1000) : 0;
                if (cloudOfflineSec >= 5 && (this.game.getTotalBalls() > 0 || this.game.bbUpgrades.autoClicker >= 1)) {
                  this.game.applyOfflineProgress(cloudOfflineSec, true);
                  await this.saveToCloud(true, { silent: true, allowBeforeInitialSync: true });
                } else {
                  this.game.showToast(`☁️ <strong>Felhőmentés betöltve!</strong> Folytatás: Rebirth ${this.game.rebirthCount} | Szint ${this.game.level}`, 4500);
                }
              }
            } else {
              this.game.saveOwnerUid = user.uid;
              this.game.save();
              await this.saveToCloud(true, { allowBeforeInitialSync: true });
            }
          }
        }
      } else if (fromExplicitLogin) {
        const resolved = this.getResolvedAccountName(user);
        if (resolved !== 'Játékos' && (!this.game.playerName || this.game.playerName.trim().toLowerCase() === 'játékos')) {
          this.game.setPlayerNameDirect(resolved);
        }
        // Még nincs felhő dokumentum ehhez a fiókhoz -> hozzuk létre a jelenlegiből!
        await this.saveToCloud(true, { allowBeforeInitialSync: true });
      }
      this.initialCloudSyncDone = true;
      this.updateAuthUI();
    } catch (err) {
      console.error('Felhő betöltési hiba:', err);
      this.showError(this.translateFirebaseError(err));
    }
  }

  async manualPullFromCloud() {
    if (!this.currentUser || !this.db) return;
    this.clearError();
    this.setBusy(true);
    try {
      const snap = await this.withTimeout(
        this.db.collection('users_s4').doc(this.currentUser.uid).get(),
        8000,
        'A felhőmentés letöltése túllépte az időkorlátot.'
      );
      if (!snap.exists || !snap.data().saveData) {
        this.showError('Még nincs mentett adat a felhőben ehhez a fiókhoz.');
        return;
      }
      const cloudDoc = snap.data();
      const cloudSave = { ...cloudDoc.saveData };
      const resolved = this.getResolvedAccountName(this.currentUser, [cloudSave.playerName, cloudDoc.playerName]);
      if (!cloudSave.playerName || cloudSave.playerName.trim().toLowerCase() === 'játékos') {
        cloudSave.playerName = resolved;
      }
      this.game.applySaveData(cloudSave, { isLiveReload: true, ownerUid: this.currentUser.uid });
      this.lastCloudSaveMs = cloudSave.lastSavedAt || Date.now();
      this.updateAuthUI();
      this.game.showToast(`🔄 <strong>Frissítve a felhőből!</strong> (Rebirth ${this.game.rebirthCount} | Szint ${this.game.level})`, 3500);
    } catch (err) {
      this.showError(this.translateFirebaseError(err));
    } finally {
      this.setBusy(false);
    }
  }

  // A ranglista-bejegyzést csak REGISZTRÁLT (bejelentkezett) játékos írhatja, és csak a sajátját.
  // A Firestore Rules ellenőrzi a mezőket, a tiltást és a növekedési sebességet (lásd firestore.rules).
  async syncLeaderboardToCloud(force = false) {
    if (!this.isReady || !this.db || !this.currentUser) return;
    if (this.game && typeof this.game.isPlayerBanned === 'function' && this.game.isPlayerBanned()) return;
    const uid = this.currentUser.uid;
    const now = Date.now();
    const pName = this.getResolvedAccountName(this.currentUser).slice(0, 12);
    if (!pName.trim() || pName.trim().toLowerCase() === 'játékos') return;
    const reb = Math.max(0, Math.floor(Number(this.game.rebirthCount) || 0));
    const lvl = Math.max(1, Math.floor(Number(this.game.level) || 1));
    const brk = Math.max(0, Math.floor(Number(this.game.totalBricksDestroyed) || 0));
    const mon = Math.floor(Math.max(0, Number(this.game.money) || 0));
    const bb = Math.max(0, Math.floor(Number(this.game.bb) || 0));
    const bt = Math.max(0, Math.floor(Number(this.game.bossTokens) || 0));
    const clickLvl = Math.max(1, Math.floor(Number(this.game.clickUpgradeLevel) || 1));
    const bpStage = (typeof this.game.getCurrentBattlePassStage === 'function') ? this.game.getCurrentBattlePassStage() : 1;
    const playerCard = (typeof this.game.getSanitizedPlayerCard === 'function')
      ? this.game.getSanitizedPlayerCard(this.game.playerCard, true)
      : (this.game.playerCard || null);
    const pcSig = JSON.stringify(playerCard || {});
    const approxMoneySig = mon < 1000 ? Math.round(mon / 100) * 100 : Number(mon.toPrecision(2));
    const sig = `${pName}|${reb}|${lvl}|${brk}|${approxMoneySig}|${bb}|${bt}|${clickLvl}|${bpStage}|${pcSig}|${uid}`;
    const cardChanged = (this.lastSyncedCardSig !== undefined && this.lastSyncedCardSig !== pcSig);
    const bbBtChanged = (this.lastSyncedBb !== null && this.lastSyncedBb !== bb) || (this.lastSyncedBt !== null && this.lastSyncedBt !== bt) || cardChanged;

    if (!force) {
      const minGap = bbBtChanged ? 1200 : 4000;
      if (now - this.lastLbSyncMs < minGap) return;
      if (!bbBtChanged && sig === this.lastLbSyncSig && now - this.lastLbSyncMs < 20000) return;
    }
    try {
      const lbPayload = {
        uid,
        name: pName,
        rebirths: reb,
        level: lvl,
        bricks: brk,
        money: mon,
        bb,
        bt,
        clickLevel: clickLvl,
        bpStage,
        playerCard: playerCard || {},
        seasonResetToken: String(this.game.appliedSeasonResetToken || '').slice(0, 80),
        ts: now,
        serverUpdatedAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      await this.db.collection('leaderboard_s4').doc(uid).set(lbPayload, { merge: true });
      this.lastLbSyncMs = now;
      this.lastLbSyncSig = sig;
      this.lastSyncedCardSig = pcSig;
      this.lastSyncedBb = bb;
      this.lastSyncedBt = bt;
    } catch (err) {
      // Csendes hibatűrés: a Rules elutasíthatja (tiltás, irreális ugrás) – a játék helyben tovább fut.
    }
  }

  async saveToCloud(force = false, opts = {}) {
    if (!this.isReady || !this.db || !this.currentUser) return;
    if (this.game && typeof this.game.isPlayerBanned === 'function' && this.game.isPlayerBanned()) return;
    if (!this.initialCloudSyncDone && !opts.allowBeforeInitialSync) return;
    const now = Date.now();
    if (!force && now - this.lastCloudSaveMs < 10000) {
      this.pendingCloudSave = true;
      return;
    }

    this.pendingCloudSave = false;
    try {
      const uid = this.currentUser.uid;
      const pName = this.getResolvedAccountName(this.currentUser);
      if (pName !== 'Játékos' && (!this.game.playerName || this.game.playerName.trim().toLowerCase() === 'játékos')) {
        this.game.setPlayerNameDirect(pName);
      }
      const saveData = this.game.buildSaveData(uid);

      await this.withTimeout(
        Promise.all([
          this.db.collection('users_s4').doc(uid).set({
            playerName: pName,
            email: this.currentUser.email || '',
            rebirths: this.game.rebirthCount || 0,
            level: this.game.level || 1,
            bricks: this.game.totalBricksDestroyed || 0,
            updatedAt: now,
            deviceSessionId: this.deviceSessionId,
            saveData
          }, { merge: true }),
          this.syncLeaderboardToCloud(true)
        ]),
        8000,
        'A felhőbe mentés túllépte az időkorlátot.'
      );

      this.lastCloudSaveMs = now;
      this.updateAuthUI();
      if (force && !opts.silent) {
        this.game.showToast('☁️ Haladás elmentve a felhőbe!', 2500);
      }
    } catch (err) {
      console.warn('Felhőmentés hiba:', err);
      if (force) this.showError(this.translateFirebaseError(err));
    }
  }

  tick(dt) {
    if (!this.isReady || !this.db) return;

    this.lbSyncTimer += dt;
    if (this.lbSyncTimer >= 8.0) {
      this.lbSyncTimer = 0;
      this.syncLeaderboardToCloud(false);
    }

    if (!this.currentUser || !this.initialCloudSyncDone) return;
    this.cloudAutoSaveTimer += dt;
    if (this.cloudAutoSaveTimer >= 15.0 || (this.pendingCloudSave && this.cloudAutoSaveTimer >= 10.0)) {
      this.cloudAutoSaveTimer = 0;
      this.saveToCloud(false);
    }
  }

  listenCloudLeaderboard() {
    if (!this.db) return;
    try {
      this.leaderboardUnsub = this.db.collection('leaderboard_s4')
        .limit(500)
        .onSnapshot((snapshot) => {
          const nowMs = Date.now();
          const prev = this.game.remotePlayers || {};
          const next = {};
          const modified = new Set();
          if (typeof snapshot.docChanges === 'function' && !(snapshot.metadata && snapshot.metadata.fromCache)) {
            snapshot.docChanges().forEach((ch) => { if (ch.type === 'modified') modified.add(ch.doc.id); });
          }
          snapshot.forEach((doc) => {
            const d = doc.data();
            // Csak olyan sor érvényes, ahol a dokumentum azonosítója a tulajdonos UID-ja.
            if (!d || !d.uid || doc.id !== d.uid) return;
            const old = prev[doc.id];
            const serverMs = (d.serverUpdatedAt && typeof d.serverUpdatedAt.toMillis === 'function') ? d.serverUpdatedAt.toMillis() : 0;
            const safeTs = Math.min(nowMs, Math.max(serverMs, Number(d.ts) || 0));
            const optNum = (v) => (v !== undefined && v !== null && Number.isFinite(Number(v))) ? Math.max(0, Math.floor(Number(v))) : null;
            next[doc.id] = {
              id: doc.id,
              uid: d.uid,
              docId: doc.id,
              fromFirestore: true,
              name: String(d.name || 'Játékos').trim().slice(0, 12),
              rebirths: Math.max(0, Number(d.rebirths) || 0),
              level: Math.max(1, Number(d.level) || 1),
              bricks: Math.max(0, Number(d.bricks) || 0),
              money: optNum(d.money),
              bb: optNum(d.bb),
              bt: optNum(d.bt),
              bpStage: optNum(d.bpStage),
              playerCard: (d.playerCard && typeof d.playerCard === 'object') ? d.playerCard : null,
              ts: safeTs,
              lastSeenLocalMs: modified.has(doc.id) ? nowMs : ((old && old.lastSeenLocalMs) || 0)
            };
          });
          this.game.remotePlayers = next;
          this.game.renderLeaderboard();
        }, (err) => {
          console.warn('Firestore ranglista figyelési hiba:', err);
        });
    } catch (e) {}
  }

  updateAuthUI() {
    const cloudAvailable = !!(this.isConfigured && this.isReady);
    const loggedIn = cloudAvailable && !!this.currentUser;
    const resolvedName = loggedIn
      ? this.getResolvedAccountName(this.currentUser)
      : (this.game.playerName || 'Játékos');
    const displayName = loggedIn ? resolvedName : '';

    // Top bar fiók gomb (a név külön Player Card gombként jelenik meg mellette)
    const openBtn = document.getElementById('btn-open-auth');
    if (openBtn) {
      openBtn.classList.toggle('logged-in', loggedIn);
      if (loggedIn) {
        openBtn.textContent = '☁️ FIÓK';
        openBtn.title = `Bejelentkezve: ${displayName} (${this.currentUser.email || 'Felhő OK'}) — Kattints a fiókhoz`;
      } else if (!cloudAvailable) {
        openBtn.textContent = '💾 MENTÉS';
        openBtn.title = 'Helyi mentés és JSON / mentési kód kezelése';
      } else {
        openBtn.textContent = '👤 BELÉPÉS';
        openBtn.title = 'Bejelentkezés és Felhőmentés másik gépre';
      }
    }
    if (this.game && typeof this.game.updatePlayerCardHeaderBtn === 'function') {
      this.game.updatePlayerCardHeaderBtn();
    }
    if (this.game && typeof this.game.updateBanOverlay === 'function') {
      this.game.updateBanOverlay();
    }

    // Ranglista oldalsáv / modal kis státusz sáv & név mező zárolása bejelentkezve
    const fullName = resolvedName;

    for (const suffix of ['-pc', '-mobile']) {
      const editRow = document.getElementById(`player-name-edit-row${suffix}`);
      const lockedRow = document.getElementById(`player-name-locked-row${suffix}`);
      const lockedNameEl = document.getElementById(`player-locked-name${suffix}`);
      if (editRow) editRow.style.display = loggedIn ? 'none' : 'flex';
      if (lockedRow) lockedRow.style.display = loggedIn ? 'flex' : 'none';
      if (lockedNameEl) lockedNameEl.textContent = fullName;
    }

    for (const id of ['lb-auth-status-pc', 'lb-auth-status-mobile']) {
      const el = document.getElementById(id);
      if (el) {
        el.classList.toggle('logged-in', loggedIn);
        if (loggedIn) {
          el.innerHTML = `☁️ <strong>${displayName}</strong> (Felhő OK)`;
        } else if (!cloudAvailable) {
          el.innerHTML = `💾 Helyi mód ➔ <u>JSON / Kód mentés</u>`;
        } else {
          el.innerHTML = `👤 Vendég mód ➔ <u>Belépés / Mentés</u>`;
        }
      }
    }

    // Auth Modal belső panelek
    const guestPanel = document.getElementById('auth-guest-view');
    const userPanel = document.getElementById('auth-logged-in-view');
    if (guestPanel) guestPanel.style.display = loggedIn ? 'none' : 'flex';
    if (userPanel) userPanel.style.display = loggedIn ? 'flex' : 'none';

    if (loggedIn) {
      const nameEl = document.getElementById('auth-user-name');
      const emailEl = document.getElementById('auth-user-email');
      const statsEl = document.getElementById('auth-user-stats');
      const syncEl = document.getElementById('auth-cloud-sync-time');

      if (nameEl) nameEl.textContent = resolvedName;
      if (emailEl) emailEl.textContent = this.currentUser.email || '-';
      if (statsEl) statsEl.textContent = `Rebirth: ${this.game.rebirthCount} | Level: ${this.game.level} | Törött blokk: ${this.game.formatNumber(this.game.totalBricksDestroyed)}`;
      if (syncEl) {
        if (this.lastCloudSaveMs > 0) {
          const d = new Date(this.lastCloudSaveMs);
          syncEl.textContent = d.toLocaleTimeString('hu-HU');
        } else {
          syncEl.textContent = 'Készen áll';
        }
      }
    }

    if (typeof this.game.updateGuestRetentionUI === 'function') {
      this.game.updateGuestRetentionUI();
    }
  }

  // --- Offline Tartalék: Mentési Kód Export / Import ---
  exportSaveCode() {
    try {
      const isGuest = !this.currentUser;
      const data = this.game.buildSaveData(this.currentUser ? this.currentUser.uid : null);
      data.exportedAt = Date.now();
      const json = JSON.stringify(data);
      const bytes = new TextEncoder().encode(json);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const code = 'IB4:' + btoa(bin);

      const input = document.getElementById('auth-backup-code-input');
      if (input) {
        input.value = code;
        input.select();
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).catch(() => {});
      }
      if (isGuest) {
        this.game.showToast('📋 Kód kimásolva! Figyelem: ha nem regisztrálsz, a fiókod 3 nap után véglegesen törlődik (a másolás nem indítja újra az időzítőt)!', 5200);
      } else {
        this.game.showToast('📋 Mentési kód legenerálva és vágólapra másolva!', 3500);
      }
    } catch (e) {
      this.showError('Hiba a mentési kód készítésekor.');
    }
  }

  exportRawJsonSave() {
    this.exportSaveCode();
  }

  importSaveCode() {
    this.clearError();
    const input = document.getElementById('auth-backup-code-input');
    const raw = (input ? input.value : '').trim();
    if (!raw || !raw.startsWith('IB4:')) {
      this.showError('Érvénytelen mentési kód! Csak hitelesített "IB4:..." kód tölthető be.');
      return;
    }
    try {
      const b64 = raw.slice(4);
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const json = new TextDecoder().decode(bytes);
      const data = JSON.parse(json);
      if (!data || typeof data !== 'object' || data.level == null) {
        throw new Error('Hibás adat');
      }
      if (!data._sig || (this.game && typeof this.game.verifySaveSignature === 'function' && !this.game.verifySaveSignature(data))) {
        this.showError('⚠️ Érvénytelen vagy kézzel módosított mentési kód!');
        return;
      }

      if (!this.currentUser && !data.saveOwnerUid && this.game.GUEST_RETENTION_MS) {
        const now = Date.now();
        const createdTs = Number(data.guestCreatedAt) || Number(data.exportedAt) || Number(data.lastSavedAt) || 0;
        const rawDeadline = Number(data.guestDeadlineAt) || (createdTs ? createdTs + this.game.GUEST_RETENTION_MS : now + this.game.GUEST_RETENTION_MS);
        const codeDeadline = createdTs ? Math.min(rawDeadline, createdTs + this.game.GUEST_RETENTION_MS) : rawDeadline;
        if (createdTs > 0 && (now >= codeDeadline || (now - createdTs >= this.game.GUEST_RETENTION_MS))) {
          this.showError('⏰ Ez a be nem regisztrált vendég mentési kód 3 nap után lejárt és törlődött!');
          return;
        }
      }

      this.game.applySaveData(data, { isLiveReload: true, ownerUid: this.currentUser ? this.currentUser.uid : null });
      if (this.currentUser) this.saveToCloud(true);
      this.updateAuthUI();
      const loadedName = String(this.game.playerName || '').trim();
      if (loadedName && loadedName.toLowerCase() !== 'játékos' && typeof this.game.closeWelcomeMenu === 'function') {
        this.game.closeWelcomeMenu();
      }
      this.game.showToast(`✅ <strong>Mentés betöltve kódból!</strong> (Rebirth ${this.game.rebirthCount} | Szint ${this.game.level})`, 4000);
    } catch (e) {
      this.showError('Hibás vagy sérült mentési kód!');
    }
  }

  // Globális szerver-konfiguráció (config/global): kizárólag OLVASÁS. Írni csak az admin
  // (custom claim: admin == true) tud – a Firestore Rules garantálja.
  listenServerConfig() {
    if (!this.db || this._unsubServerConfig) return;
    const ref = this.db.collection('config').doc('global');
    try {
      this._unsubServerConfig = ref.onSnapshot((snap) => {
        if (this.game && typeof this.game.applyServerConfig === 'function') {
          this.game.applyServerConfig(snap && snap.exists ? snap.data() : {});
        }
      }, (err) => console.warn('config figyelő hiba:', err));
    } catch (e) {}
  }

  stopUserServerState() {
    for (const k of ['_unsubBan', '_unsubCmds', '_unsubBroadcasts', '_unsubPersonalMails']) {
      if (typeof this[k] === 'function') { try { this[k](); } catch (e) {} }
      this[k] = null;
    }
    this._bcMails = [];
    this._pmMails = [];
    if (this.game) {
      if (typeof this.game.setServerBanState === 'function') this.game.setServerBanState(false);
      if (typeof this.game.setServerMails === 'function') this.game.setServerMails([], []);
    }
  }

  // Bejelentkezett játékos saját szerver-állapota: tiltás, admin parancsok, levelek.
  listenUserServerState(uid) {
    this.stopUserServerState();
    if (!this.db || !uid) return;
    const db = this.db;
    const mapMail = (d) => {
      const x = d.data() || {};
      return { id: d.id, title: x.title, body: x.body, sentAt: Number(x.sentAt) || 0 };
    };
    const pushMails = () => {
      if (this.game && typeof this.game.setServerMails === 'function') this.game.setServerMails(this._bcMails, this._pmMails);
    };
    try {
      this._unsubBan = db.collection('bans').doc(uid).onSnapshot((snap) => {
        const data = snap.exists ? (snap.data() || {}) : {};
        this.game.setServerBanState(snap.exists, data.reason || '');
      }, () => {});

      const itemsRef = db.collection('commands').doc(uid).collection('items');
      this._unsubCmds = itemsRef.onSnapshot((snap) => {
        const cmds = [];
        snap.forEach((d) => cmds.push({ ...d.data(), cmdId: d.id }));
        if (cmds.length === 0) return;
        const done = this.game.applyServerCommands(cmds) || [];
        done.forEach((id) => itemsRef.doc(id).delete().catch(() => {}));
      }, () => {});

      this._unsubBroadcasts = db.collection('broadcasts').orderBy('sentAt', 'desc').limit(30).onSnapshot((snap) => {
        this._bcMails = snap.docs.map(mapMail);
        pushMails();
      }, () => {});

      this._unsubPersonalMails = db.collection('mails').doc(uid).collection('items').orderBy('sentAt', 'desc').limit(30).onSnapshot((snap) => {
        this._pmMails = snap.docs.map(mapMail);
        pushMails();
      }, () => {});
    } catch (e) {}
  }
}
