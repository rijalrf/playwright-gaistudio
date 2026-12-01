'use strict';

const path = require('path');
const { launchStealthChrome } = require('./stealth-browser');

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Pengelola sesi Chrome persisten bersama untuk semua fitur Google AI Studio (TTS & Music).
 *
 * Menjamin hanya ada 1 proses Chrome yang membuka `profiles/default` pada satu waktu,
 * menyediakan mutex FIFO antar fitur agar TTS & Music tidak pernah berebut fokus/clipboard/lock,
 * dan mempertahankan tab hangat per fitur hingga melewati SESSION_IDLE_MS.
 */
class StudioBrowser {
  constructor(options = {}) {
    this.profilesDir = options.profilesDir || path.resolve(__dirname, '..', 'profiles', 'default');
    this.downloadsDir = options.downloadsDir || path.resolve(__dirname, '..', 'downloads');
    this.headless = Boolean(options.headless);
    this.idleMs = options.idleMs !== undefined ? Number(options.idleMs) : envNumber('SESSION_IDLE_MS', 120000);
    this.maxJobs = options.maxJobs !== undefined ? Number(options.maxJobs) : envNumber('MAX_JOBS_PER_SESSION', 25);

    this.context = null;
    this.pages = new Map(); // featureName -> Playwright Page
    this.activeFeature = null;
    this.jobsInSession = 0;
    this.idleTimer = null;

    // Mutex antrean FIFO lintas fitur (tts / music)
    this._lockChain = Promise.resolve();
    this._activeOwner = null;
    this._pendingLocks = 0;
  }

  isContextAlive() {
    return Boolean(this.context);
  }

  isPageAlive(feature) {
    const page = this.pages.get(feature);
    return Boolean(this.context && page && !page.isClosed());
  }

  getPage(feature) {
    const page = this.pages.get(feature);
    return page && !page.isClosed() ? page : null;
  }

  getStatus() {
    return {
      contextAlive: this.isContextAlive(),
      activeFeature: this.activeFeature,
      activeOwner: this._activeOwner,
      pendingLocks: this._pendingLocks,
      jobsInSession: this.jobsInSession,
      sessionIdleMs: this.idleMs,
      openTabs: Array.from(this.pages.entries())
        .filter(([, p]) => p && !p.isClosed())
        .map(([k]) => k)
    };
  }

  _clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  holdOpen() {
    this._clearIdleTimer();
  }

  touch() {
    this._clearIdleTimer();
    if (!this.idleMs || this._activeOwner || this._pendingLocks > 0) return;

    this.idleTimer = setTimeout(() => {
      if (this._activeOwner || this._pendingLocks > 0) return;
      this.close('idle').catch(() => {});
    }, this.idleMs);

    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  /**
   * Jalankan tugas secara eksklusif terhadap sesi Chrome bersama (FIFO).
   * @param {string} owner Nama fitur pemilik lock (mis. 'tts' atau 'music')
   * @param {Function} fn Callback async yang memakai browser
   */
  withLock(owner, fn) {
    this._pendingLocks += 1;
    this._clearIdleTimer();

    const run = this._lockChain.then(async () => {
      this._activeOwner = owner;
      this._clearIdleTimer();
      try {
        return await fn();
      } finally {
        this._activeOwner = null;
        this._pendingLocks = Math.max(0, this._pendingLocks - 1);
      }
    });

    // Pastikan error satu job tidak mematahkan rantai lock berikutnya
    this._lockChain = run.catch(() => {});
    return run;
  }

  async ensureContext({ offscreen = true, downloadsPath = null } = {}) {
    this._clearIdleTimer();

    if (this.context && this.jobsInSession >= this.maxJobs) {
      await this.close('recycle');
    }

    if (this.context) {
      return this.context;
    }

    const result = await launchStealthChrome({
      userDataDir: this.profilesDir,
      downloadsPath: downloadsPath || this.downloadsDir,
      headless: this.headless,
      offscreen: Boolean(offscreen)
    });

    const ctx = result.context;
    this.context = ctx;
    this.pages.clear();
    this.jobsInSession = 0;

    ctx.once('close', () => {
      if (this.context === ctx) {
        this.context = null;
        this.pages.clear();
        this.activeFeature = null;
        this.jobsInSession = 0;
        this._clearIdleTimer();
      }
    });

    return ctx;
  }

  /**
   * Dapatkan (atau buat) tab tunggal untuk fitur tertentu dalam context Chrome bersama.
   * Jika berpindah fitur (mis. music -> tts atau tts -> music), sesi browser ditutup bersih
   * terlebih dahulu agar tidak membuka 2 tab Playground AI Studio bersamaan (mencegah HTTP 403).
   * @returns {Promise<{ page: import('playwright').Page, created: boolean }>}
   */
  async acquirePage(feature, { offscreen = true, downloadsPath = null } = {}) {
    if (this.context && this.activeFeature && this.activeFeature !== feature) {
      console.log(`[StudioBrowser] Berpindah fitur (${this.activeFeature} -> ${feature}), mereset sesi browser bersih...`);
      await this.close(`switch-${this.activeFeature}-to-${feature}`);
    }

    const ctx = await this.ensureContext({ offscreen, downloadsPath });
    this.activeFeature = feature;

    const existing = this.pages.get(feature);
    if (existing && !existing.isClosed()) {
      await existing.bringToFront().catch(() => {});
      return { page: existing, created: false };
    }

    const claimedPages = new Set(Array.from(this.pages.values()).filter((p) => p && !p.isClosed()));
    const availablePage = ctx.pages().find((p) => !p.isClosed() && !claimedPages.has(p));

    const page = availablePage || (await ctx.newPage());
    page.setDefaultTimeout(40000);
    this.pages.set(feature, page);

    page.once('close', () => {
      if (this.pages.get(feature) === page) {
        this.pages.delete(feature);
      }
    });

    await page.bringToFront().catch(() => {});
    return { page, created: true };
  }

  async closePage(feature) {
    const page = this.pages.get(feature);
    this.pages.delete(feature);
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
  }

  noteJobDone({ keepOpen = false } = {}) {
    this.jobsInSession += 1;
    if (keepOpen || process.env.KEEP_BROWSER_OPEN === 'true') {
      this.holdOpen();
    } else {
      this.touch();
    }
  }

  async close(reason = 'manual') {
    this._clearIdleTimer();
    const ctx = this.context;
    this.context = null;
    this.pages.clear();
    this.activeFeature = null;
    this.jobsInSession = 0;

    if (ctx) {
      await ctx.close().catch(() => {});
      console.log(`[StudioBrowser] Sesi browser ditutup (${reason}).`);
    }
  }
}

module.exports = { StudioBrowser };
