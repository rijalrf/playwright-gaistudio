/**
 * Sesi browser TTS yang dipakai ulang antar job.
 *
 * Menggunakan StudioBrowser bersama agar fitur AI Studio (TTS & Music) berbagi 1 proses Chrome
 * dan 1 profil akun Google (`profiles/default`) tanpa pernah bentrok SingletonLock.
 */

const { StudioBrowser } = require('./studio-browser');
const { openStudioPage, applyVoiceSettings } = require('./tts-studio-config');

function signatureOf(params = {}) {
  return [
    params.voice || 'Zephyr',
    params.style || 'Vocal Smile',
    params.pace || 'Natural',
    params.accent || 'Neutral'
  ].join('|');
}

class TtsSession {
  constructor({ profilesDir, downloadsDir, headless = false, idleMs = 120000, maxJobs = 25, studioBrowser = null } = {}) {
    this.profilesDir = profilesDir;
    this.downloadsDir = downloadsDir;
    this.headless = headless;
    this.studioBrowser = studioBrowser || new StudioBrowser({
      profilesDir,
      downloadsDir,
      headless,
      idleMs,
      maxJobs
    });

    this.signature = null;
    this._initialized = false;
  }

  get context() {
    return this.studioBrowser.context;
  }

  get page() {
    return this.studioBrowser.getPage('tts');
  }

  get jobsInSession() {
    return this.studioBrowser.jobsInSession;
  }

  get idleMs() {
    return this.studioBrowser.idleMs;
  }

  isAlive() {
    return this.studioBrowser.isPageAlive('tts') && this._initialized;
  }

  /**
   * Pastikan browser + tab AI Studio TTS siap untuk params tertentu.
   * Navigasi/template hanya dilakukan saat tab baru dibuat; pengaturan suara hanya saat berubah.
   */
  async ensureReady(params, { offscreen = true, onProgress = () => {}, totalChunks = 1, timing } = {}) {
    const tLaunch = Date.now();
    const { page, created } = await this.studioBrowser.acquirePage('tts', {
      offscreen: Boolean(offscreen),
      downloadsPath: this.downloadsDir
    });

    if (created || !this._initialized) {
      if (timing) timing('launch browser', Date.now() - tLaunch);
      this.signature = null;
      this._initialized = false;

      page.once('close', () => {
        this._initialized = false;
        this.signature = null;
      });

      const tOpen = Date.now();
      await openStudioPage(page, onProgress, totalChunks);
      if (timing) timing('open AI Studio', Date.now() - tOpen);
      this._initialized = true;
    }

    const signature = signatureOf(params);
    if (signature !== this.signature) {
      const tVoice = Date.now();
      await applyVoiceSettings(page, params, onProgress, totalChunks);
      if (timing) timing('voice settings', Date.now() - tVoice);
      this.signature = signature;
    } else {
      console.log('[TtsEngine] Pengaturan suara sama dengan sesi sebelumnya, dilewati.');
    }

    return page;
  }

  /**
   * Buka browser + halaman AI Studio lebih awal (tanpa pengaturan suara).
   */
  async warmup({ offscreen = true, onProgress = () => {}, totalChunks = 1, timing } = {}) {
    return await this.studioBrowser.withLock('tts', async () => {
      if (this.isAlive()) return this.page;

      const tLaunch = Date.now();
      const { page } = await this.studioBrowser.acquirePage('tts', {
        offscreen: Boolean(offscreen),
        downloadsPath: this.downloadsDir
      });
      if (timing) timing('prewarm launch', Date.now() - tLaunch);

      page.once('close', () => {
        this._initialized = false;
        this.signature = null;
      });

      const tOpen = Date.now();
      await openStudioPage(page, onProgress, totalChunks);
      if (timing) timing('prewarm open AI Studio', Date.now() - tOpen);

      this._initialized = true;
      this.signature = null;
      this.studioBrowser.touch();
      return page;
    });
  }

  noteJobDone(options = {}) {
    this.studioBrowser.noteJobDone(options);
  }

  touch() {
    this.studioBrowser.touch();
  }

  holdOpen() {
    this.studioBrowser.holdOpen();
  }

  invalidateVoice() {
    this.signature = null;
  }

  async close(reason = 'manual') {
    this._initialized = false;
    this.signature = null;
    await this.studioBrowser.close(reason);
  }
}

module.exports = { TtsSession, signatureOf };
