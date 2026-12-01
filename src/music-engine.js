'use strict';

const path = require('path');
const fs = require('fs');
const { humanClick, humanPaste, humanDelay } = require('./human-behavior');
const { dismissPopups } = require('./tts-ui-helpers');
const { extractBlobDirectly } = require('./audio-blob-extractor');
const { StudioBrowser } = require('./studio-browser');
const {
  DEFAULT_MUSIC_MODEL,
  buildMusicPrompt,
  prepareMusicStudioPage
} = require('./music-studio-config');

const DEFAULT_MUSIC_TIMEOUT_SEC = 240;

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function isBrowserCrash(err) {
  const message = err && err.message ? err.message : '';
  return message.includes('has been closed')
    || message.includes('Target closed')
    || message.includes('browser has been closed')
    || message.includes('crashed');
}

function isQuotaText(text) {
  return /quota|limit reached|exceeded your current quota|too many requests|rate limit/i.test(String(text || ''));
}

function musicQuotaError(detail) {
  const clean = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const err = new Error(
    'Kuota atau rate limit Google AI Studio Music (Lyria) tercapai (HTTP 429).' +
    (clean ? ` Google: "${clean}".` : '') +
    ' Coba lagi beberapa saat atau tunggu reset kuota harian.'
  );
  err.code = 'QUOTA_EXCEEDED';
  return err;
}

function slugifyTitle(title) {
  const slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return slug || 'track';
}

function extFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('wav')) return '.wav';
  if (m.includes('ogg')) return '.ogg';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return '.m4a';
  return '.mp3';
}

/**
 * Ekstrak data audio base64 & teks opsional dari respons JSON+protobuf MakerSuiteService/GenerateContent.
 */
function parseGenerateContentPayload(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  try {
    const cleaned = rawText.replace(/^\)\]\}'\s*/, '');
    const parsed = JSON.parse(cleaned);
    let audioMime = null;
    let audioBase64 = null;
    const textPieces = [];

    const walk = (node, depth = 0) => {
      if (!node || depth > 25) return;
      if (Array.isArray(node)) {
        if (
          !audioBase64 &&
          node.length >= 2 &&
          typeof node[0] === 'string' &&
          /^audio\/[a-z0-9.+-]+$/i.test(node[0]) &&
          typeof node[1] === 'string' &&
          node[1].length > 5000
        ) {
          audioMime = node[0].toLowerCase();
          audioBase64 = node[1];
          return;
        }
        // Tangkap pasangan [null, "<text>"] model output (mis. lirik / struktur)
        if (
          node.length === 2 &&
          node[0] === null &&
          typeof node[1] === 'string' &&
          node[1].length >= 4 &&
          node[1].length < 20000 &&
          !/^[A-Za-z0-9+/=]{200,}$/.test(node[1])
        ) {
          textPieces.push(node[1]);
        }
        for (const item of node) {
          walk(item, depth + 1);
        }
      }
    };

    walk(parsed);

    // Filter teks yang hanya berisi penanda blok internal seperti [[A0]]\n[[B1]]...
    const meaningfulTexts = textPieces.filter((t) => {
      const stripped = t.replace(/\[\[[A-Z0-9_-]+\]\]/g, '').trim();
      return stripped.length > 0 && !t.startsWith('type.googleapis.com/') && !t.startsWith('v1_');
    });

    return {
      audioMime,
      audioBase64,
      lyrics: meaningfulTexts.length > 0 ? meaningfulTexts.join('\n').trim() : null
    };
  } catch {
    return null;
  }
}

/**
 * Validasi dasar header audio (MP3 ID3 / MPEG frame sync atau RIFF WAVE).
 */
function isLikelyValidAudioBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 1024) return false;
  // ID3 tag (MP3)
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  // MPEG audio frame sync (0xFF 0xE0..0xFF)
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  // RIFF WAVE
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return true;
  // OggS
  if (buf.toString('ascii', 0, 4) === 'OggS') return true;
  // ftyp (m4a/mp4)
  if (buf.toString('ascii', 4, 8) === 'ftyp') return true;
  return false;
}

class MusicEngine {
  constructor(options = {}) {
    this.downloadsDir = options.downloadsDir || path.resolve(__dirname, '..', 'downloads', 'music');
    this.profilesDir = options.profilesDir || path.resolve(__dirname, '..', 'profiles', 'default');
    this.studioBrowser = options.studioBrowser || new StudioBrowser({
      profilesDir: this.profilesDir,
      downloadsDir: path.resolve(__dirname, '..', 'downloads'),
      idleMs: options.idleMs !== undefined ? options.idleMs : envNumber('SESSION_IDLE_MS', 120000),
      maxJobs: options.maxJobs !== undefined ? options.maxJobs : envNumber('MAX_JOBS_PER_SESSION', 25)
    });
    this.renderTimeoutSec = options.renderTimeoutSec || envNumber('MUSIC_RENDER_TIMEOUT_SEC', DEFAULT_MUSIC_TIMEOUT_SEC);
    this.isBusy = false;

    if (!fs.existsSync(this.downloadsDir)) {
      fs.mkdirSync(this.downloadsDir, { recursive: true });
    }
  }

  getStatus() {
    const browserStatus = this.studioBrowser.getStatus();
    return {
      isBusy: this.isBusy,
      downloadsDirectory: this.downloadsDir,
      model: DEFAULT_MUSIC_MODEL,
      sessionAlive: this.studioBrowser.isPageAlive('music'),
      browserContextAlive: browserStatus.contextAlive,
      activeBrowserOwner: browserStatus.activeOwner,
      jobsInSession: browserStatus.jobsInSession,
      sessionIdleMs: browserStatus.sessionIdleMs
    };
  }

  async shutdown() {
    await this.studioBrowser.close('shutdown');
  }

  async execute(params, onProgress = () => {}) {
    if (this.isBusy) {
      throw new Error('MusicEngine sedang sibuk memproses pekerjaan lain.');
    }
    this.isBusy = true;
    try {
      return await this.studioBrowser.withLock('music', async () => {
        try {
          return await this._executeJob(params, onProgress, false);
        } catch (err) {
          if (isBrowserCrash(err)) {
            console.warn('[MusicEngine] Browser crash terdeteksi, mencoba ulang 1x dengan sesi baru...');
            await this.studioBrowser.close('music-crash-retry');
            return await this._executeJob(params, onProgress, true);
          }
          throw err;
        }
      });
    } finally {
      this.isBusy = false;
    }
  }

  async _captureBaselineAudioFingerprint(page) {
    return await page.evaluate(() => {
      const audios = Array.from(document.querySelectorAll('ms-music-player audio, audio'));
      return audios
        .map((a) => {
          const s = a.currentSrc || a.src || '';
          if (!s) return null;
          return `${s.length}:${s.slice(0, 64)}:${s.slice(-64)}`;
        })
        .filter(Boolean);
    }).catch(() => []);
  }

  async _executeJob(params, onProgress = () => {}, forceReload = false) {
    const model = String(params.model || DEFAULT_MUSIC_MODEL).trim() || DEFAULT_MUSIC_MODEL;
    const finalPrompt = buildMusicPrompt(params);
    const offscreen = params.offscreen !== undefined
      ? Boolean(params.offscreen)
      : String(process.env.OFFSCREEN ?? 'true').toLowerCase() !== 'false';

    const tJob = Date.now();
    const timings = {};

    console.log('\n================================================================');
    console.log(`[MusicEngine] Memulai generate musik (${model})...`);
    console.log(`[MusicEngine] Prompt (${finalPrompt.length} char): "${finalPrompt.slice(0, 110)}${finalPrompt.length > 110 ? '...' : ''}"`);
    console.log('================================================================');

    onProgress({
      stage: 'initializing',
      progress: 5,
      message: 'Menyiapkan browser Chrome (akun AI Studio bersama)...'
    });

    let page = null;
    let responseHandler = null;

    try {
      const tSetup = Date.now();
      const acquired = await this.studioBrowser.acquirePage('music', {
        offscreen,
        downloadsPath: this.downloadsDir
      });
      page = acquired.page;

      await prepareMusicStudioPage(page, {
        model,
        forceReload: forceReload || acquired.created,
        onProgress
      });
      timings.setupMs = Date.now() - tSetup;

      // 1. Snapshot baseline audio sebelum klik Generate
      const baselineFingerprints = await this._captureBaselineAudioFingerprint(page);

      // 2. Tempel prompt ke textarea Lyria 3.5
      onProgress({
        stage: 'configuring',
        progress: 26,
        message: 'Memasukkan prompt musik ke Lyria 3.5...'
      });
      const promptSelector = 'textarea[aria-label="Prompt input"], ms-music-text-input textarea';
      const tPaste = Date.now();
      await humanPaste(page, promptSelector, finalPrompt, { postDelayMin: 350, postDelayMax: 650 });
      timings.pasteMs = Date.now() - tPaste;

      // 3. Siapkan listener RPC Google AI Studio
      let apiDone = false;
      let apiTimestamp = 0;
      let titleDone = false;
      let quotaDetail = null;
      let apiErrorDetail = null;
      let capturedRpcAudio = null;
      let capturedLyrics = null;

      responseHandler = async (res) => {
        try {
          const u = res.url();
          if (!u.includes('alkalimakersuite') && !u.includes('generativelanguage')) return;

          if (res.status() === 429) {
            const body = await res.text().catch(() => '');
            quotaDetail = body.slice(0, 300);
            console.error(`[MusicEngine] ❌ HTTP 429 Quota/Rate Limit: ${quotaDetail.replace(/\s+/g, ' ').slice(0, 200)}`);
            return;
          }

          if (u.includes('GenerateContent')) {
            if (res.status() >= 400) {
              const body = await res.text().catch(() => '');
              apiErrorDetail = `HTTP ${res.status()}: ${body.replace(/\s+/g, ' ').slice(0, 250)}`;
              console.error(`[MusicEngine] ❌ GenerateContent gagal: ${apiErrorDetail}`);
              return;
            }
            if (res.status() === 200) {
              const body = await res.text().catch(() => '');
              const parsed = parseGenerateContentPayload(body);
              if (parsed) {
                if (parsed.audioBase64) {
                  capturedRpcAudio = {
                    mimeType: parsed.audioMime || 'audio/mpeg',
                    base64: parsed.audioBase64
                  };
                }
                if (parsed.lyrics) {
                  capturedLyrics = parsed.lyrics;
                }
              }
              apiDone = true;
              apiTimestamp = Date.now();
              console.log(`[MusicEngine] Backend GenerateContent respons 200 diterima (audioCaptured=${Boolean(capturedRpcAudio)}).`);
            }
          } else if (u.includes('GenerateTitle') && res.status() === 200) {
            titleDone = true;
          }
        } catch {}
      };
      page.on('response', responseHandler);

      // 4. Klik tombol Generate
      onProgress({
        stage: 'rendering',
        progress: 32,
        message: 'Mengirim permintaan komposisi musik ke Lyria 3.5...'
      });
      await dismissPopups(page);

      const generateBtnSelector = 'ms-run-button button, ms-audio-footer button:has-text("Generate"), button:has-text("Generate")';
      await page.waitForSelector(generateBtnSelector, { state: 'visible', timeout: 10000 });

      // Tunggu tombol Generate menjadi enabled setelah prompt diisi
      const waitEnableStart = Date.now();
      while (Date.now() - waitEnableStart < 5000) {
        const disabled = await page.locator(generateBtnSelector).first().isDisabled().catch(() => true);
        if (!disabled) break;
        await new Promise((r) => setTimeout(r, 200));
      }

      console.log('[MusicEngine] Klik tombol Generate...');
      await humanClick(page, generateBtnSelector);

      // 5. Polling status komposisi sampai musik selesai dirender
      const tRender = Date.now();
      let lastReportSec = 0;
      let detectedAudioMeta = null;

      await humanDelay(700, 1100);

      while (true) {
        const elapsedSec = Math.floor((Date.now() - tRender) / 1000);

        if (page.isClosed()) {
          throw new Error('Target page, context or browser has been closed during music generation');
        }

        if (quotaDetail) {
          throw musicQuotaError(quotaDetail);
        }
        if (apiErrorDetail) {
          if (isQuotaText(apiErrorDetail)) throw musicQuotaError(apiErrorDetail);
          throw new Error(`Google AI Studio Music error: ${apiErrorDetail}`);
        }

        const uiState = await page.evaluate(({ baselineFps }) => {
          const runBtn = document.querySelector('ms-run-button button');
          const runText = runBtn ? (runBtn.innerText || '').replace(/\s+/g, ' ').trim() : '';
          const runLower = runText.toLowerCase();
          const runDisabled = runBtn ? Boolean(runBtn.disabled || runBtn.getAttribute('aria-disabled') === 'true') : false;
          const runSpinner = runBtn
            ? Boolean(runBtn.querySelector('mat-progress-spinner, mat-spinner, .mat-mdc-progress-spinner') || runLower.includes('progress_activity'))
            : false;
          const isStop = runLower.includes('stop') || runLower.includes('composing') || runLower.includes('cancel');
          const isGenBusy = isStop || runSpinner;

          const dlBtn = document.querySelector('ms-music-player button.download-button, ms-music-player button[aria-label*="Download" i], ms-audio-footer button[aria-label*="Download" i]');
          const hasDownloadBtn = Boolean(
            dlBtn &&
            !dlBtn.disabled &&
            dlBtn.getAttribute('aria-disabled') !== 'true' &&
            dlBtn.getBoundingClientRect().width > 0
          );

          const audios = Array.from(document.querySelectorAll('ms-music-player audio, audio')).map((a, idx) => {
            const s = a.currentSrc || a.src || '';
            const fp = s ? `${s.length}:${s.slice(0, 64)}:${s.slice(-64)}` : null;
            return {
              idx,
              hasDataUri: s.startsWith('data:audio/'),
              hasBlobUri: s.startsWith('blob:'),
              srcLength: s.length,
              fingerprint: fp,
              readyState: a.readyState,
              duration: Number.isFinite(a.duration) ? a.duration : null
            };
          });

          let freshAudio = null;
          for (let i = audios.length - 1; i >= 0; i--) {
            const a = audios[i];
            if ((a.hasDataUri || a.hasBlobUri) && a.fingerprint && !baselineFps.includes(a.fingerprint)) {
              freshAudio = a;
              break;
            }
          }

          const titleInput = document.querySelector('ms-music-player input[aria-label="Song title"], ms-music-player input.song-title');
          const songTitle = titleInput ? (titleInput.value || '').trim() : '';

          let errorMessage = null;
          const errorNodes = document.querySelectorAll(
            'mat-snack-bar-container, .error-message, [role="alert"], ms-banner, mat-dialog-container, .mat-mdc-dialog-container'
          );
          for (const el of errorNodes) {
            if (el.getBoundingClientRect().width === 0) continue;
            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
            const lower = txt.toLowerCase();
            if (
              txt &&
              (/quota/i.test(txt) ||
                lower.includes('rate limit') ||
                lower.includes('something went wrong') ||
                lower.includes('failed to generate') ||
                lower.includes('unable to generate') ||
                lower.includes('cannot generate') ||
                lower.includes('violat') ||
                lower.includes('safety') ||
                lower.includes('blocked') ||
                lower.includes('permission denied') ||
                lower.includes('403') ||
                lower.includes('429') ||
                lower.includes('500'))
            ) {
              errorMessage = txt.slice(0, 300);
              break;
            }
          }

          return {
            runText,
            runDisabled,
            isGenBusy,
            hasDownloadBtn,
            freshAudio,
            songTitle,
            errorMessage
          };
        }, { baselineFps: baselineFingerprints });

        if (uiState.errorMessage) {
          if (isQuotaText(uiState.errorMessage)) {
            throw musicQuotaError(uiState.errorMessage);
          }
          throw new Error(`Google AI Studio Music merespons error: ${uiState.errorMessage}`);
        }

        if (uiState.freshAudio) {
          detectedAudioMeta = uiState.freshAudio;
        }

        const hasFreshAudio = Boolean(uiState.freshAudio && (uiState.freshAudio.hasDataUri || uiState.freshAudio.hasBlobUri));
        const complete =
          (hasFreshAudio && !uiState.isGenBusy) ||
          (hasFreshAudio && apiDone && Date.now() - apiTimestamp > 1200) ||
          (Boolean(capturedRpcAudio) && apiDone && !uiState.isGenBusy && Date.now() - apiTimestamp > 1500) ||
          (uiState.hasDownloadBtn && apiDone && !uiState.isGenBusy && elapsedSec >= 5);

        if (complete) {
          timings.renderMs = Date.now() - tRender;
          console.log(`[MusicEngine] Komposisi musik selesai dalam ${elapsedSec}s!`);
          break;
        }

        if (elapsedSec - lastReportSec >= 4) {
          lastReportSec = elapsedSec;
          const pct = Math.min(82, 34 + Math.round((elapsedSec / 65) * 48));
          console.log(`   (${elapsedSec}s) Btn="${uiState.runText}" | Busy=${uiState.isGenBusy} | FreshAudio=${hasFreshAudio} | HasDL=${uiState.hasDownloadBtn} | ApiDone=${apiDone}`);
          onProgress({
            stage: 'rendering',
            progress: pct,
            message: `Lyria 3.5 sedang mengomposisi musik (${elapsedSec}s)...`
          });
        }

        if (elapsedSec > this.renderTimeoutSec) {
          throw new Error(`Batas waktu generate musik tercapai (${elapsedSec}s). Lyria 3.5 tidak mengembalikan audio.`);
        }

        await new Promise((r) => setTimeout(r, 900));
      }

      // Tunggu sebentar agar GenerateTitle mengisi judul lagu & audio metadata duration siap
      const titleWaitStart = Date.now();
      let songTitle = '';
      let audioDurationSec = detectedAudioMeta?.duration || null;

      while (Date.now() - titleWaitStart < 4000) {
        const meta = await page.evaluate(() => {
          const input = document.querySelector('ms-music-player input[aria-label="Song title"], ms-music-player input.song-title');
          const audio = document.querySelector('ms-music-player audio') || document.querySelector('audio');
          if (audio && !audio.paused) {
            try { audio.pause(); } catch {}
          }
          return {
            title: input ? (input.value || '').trim() : '',
            duration: audio && Number.isFinite(audio.duration) ? Math.round(audio.duration * 100) / 100 : null
          };
        }).catch(() => ({ title: '', duration: null }));

        if (meta.title) songTitle = meta.title;
        if (meta.duration) audioDurationSec = meta.duration;
        if ((songTitle && audioDurationSec) || titleDone) break;
        await new Promise((r) => setTimeout(r, 400));
      }

      // 6. Akuisisi file MP3 (Prioritas: DOM data URI -> DOM blob -> RPC payload -> Native Download)
      onProgress({
        stage: 'downloading',
        progress: 88,
        message: 'Mengambil berkas audio musik dari Lyria 3.5...'
      });

      const tDownload = Date.now();
      const ts = Date.now();
      const slug = slugifyTitle(songTitle || params.prompt);
      let finalPath = null;
      let mimeType = 'audio/mpeg';
      let strategy = null;

      // Strategi 1: Direct DOM data:audio/...;base64,... atau blob:
      try {
        const domAudio = await page.evaluate(() => {
          const audios = Array.from(document.querySelectorAll('ms-music-player audio, audio'));
          const target = audios[audios.length - 1];
          if (!target) return null;
          const src = target.currentSrc || target.src || '';
          if (!src) return null;
          return {
            src,
            duration: Number.isFinite(target.duration) ? Math.round(target.duration * 100) / 100 : null
          };
        });

        if (domAudio && domAudio.duration && !audioDurationSec) {
          audioDurationSec = domAudio.duration;
        }

        if (domAudio && domAudio.src.startsWith('data:audio/')) {
          const match = domAudio.src.match(/^data:(audio\/[a-z0-9.+-]+);base64,(.+)$/i);
          if (match) {
            mimeType = match[1].toLowerCase();
            const buf = Buffer.from(match[2], 'base64');
            if (isLikelyValidAudioBuffer(buf)) {
              const ext = extFromMime(mimeType);
              finalPath = path.join(this.downloadsDir, `lyria_music_${ts}_${slug}${ext}`);
              await fs.promises.writeFile(finalPath, buf);
              strategy = 'DOM_DATA_URI';
            }
          }
        } else if (domAudio && domAudio.src.startsWith('blob:')) {
          const candidatePath = path.join(this.downloadsDir, `lyria_music_${ts}_${slug}.mp3`);
          const blobRes = await extractBlobDirectly(page, domAudio.src, candidatePath);
          if (blobRes && blobRes.success) {
            mimeType = blobRes.contentType || 'audio/mpeg';
            finalPath = blobRes.path;
            strategy = 'DOM_BLOB';
          }
        }
      } catch (domErr) {
        console.warn(`[MusicEngine] Ekstraksi DOM gagal (${domErr.message}), mencoba fallback...`);
      }

      // Strategi 2: Audio base64 dari respons RPC GenerateContent
      if (!finalPath && capturedRpcAudio && capturedRpcAudio.base64) {
        try {
          const buf = Buffer.from(capturedRpcAudio.base64, 'base64');
          if (isLikelyValidAudioBuffer(buf)) {
            mimeType = capturedRpcAudio.mimeType || 'audio/mpeg';
            const ext = extFromMime(mimeType);
            finalPath = path.join(this.downloadsDir, `lyria_music_${ts}_${slug}${ext}`);
            await fs.promises.writeFile(finalPath, buf);
            strategy = 'RPC_PAYLOAD';
          }
        } catch (rpcErr) {
          console.warn(`[MusicEngine] Fallback RPC payload gagal (${rpcErr.message}), mencoba tombol Download...`);
        }
      }

      // Strategi 3: Klik tombol Download bawaan Lyria
      if (!finalPath) {
        const dlBtn = page.locator('ms-music-player button.download-button, ms-music-player button[aria-label*="Download" i], button[aria-label="Download"]').last();
        if (!(await dlBtn.isVisible({ timeout: 5000 }).catch(() => false))) {
          throw new Error('Audio tidak ditemukan di DOM/RPC dan tombol Download tidak tersedia.');
        }

        const downloadPromise = page.waitForEvent('download', { timeout: 25000 });
        await dlBtn.click({ force: true });
        const download = await downloadPromise;
        const suggested = download.suggestedFilename() || `${slug}.mp3`;
        const suggestedExt = path.extname(suggested).toLowerCase() || '.mp3';
        if (!songTitle && suggested) {
          songTitle = path.basename(suggested, suggestedExt);
        }
        finalPath = path.join(this.downloadsDir, `lyria_music_${ts}_${slug}${suggestedExt}`);
        await download.saveAs(finalPath);
        mimeType = suggestedExt === '.wav' ? 'audio/wav' : 'audio/mpeg';
        strategy = 'PLAYWRIGHT_DOWNLOAD';
      }

      const stats = await fs.promises.stat(finalPath);
      if (!stats.isFile() || stats.size < 1024) {
        throw new Error(`Berkas audio musik kosong atau terlalu kecil (${stats.size} bytes).`);
      }

      timings.downloadMs = Date.now() - tDownload;
      timings.totalMs = Date.now() - tJob;

      const filename = path.basename(finalPath);
      const sizeKb = (stats.size / 1024).toFixed(1);
      const sizeMb = (stats.size / (1024 * 1024)).toFixed(2);

      console.log(`[MusicEngine] ✅ Musik berhasil disimpan: ${filename} (${sizeMb} MB, durasi=${audioDurationSec || '?'}s, judul="${songTitle || 'Untitled'}", strategi=${strategy})`);
      console.log(`[TIMING][Music] total=${timings.totalMs}ms | setup=${timings.setupMs || 0}ms | paste=${timings.pasteMs || 0}ms | render=${timings.renderMs || 0}ms | download=${timings.downloadMs || 0}ms`);

      this.studioBrowser.noteJobDone({ keepOpen: Boolean(params.keepOpen) });

      onProgress({
        stage: 'completed',
        progress: 100,
        message: `Musik "${songTitle || filename}" berhasil dibuat dan siap diunduh (${sizeMb} MB).`
      });

      return {
        success: true,
        message: 'Musik berhasil di-generate oleh Lyria 3.5 dan siap diunduh.',
        model,
        title: songTitle || 'Untitled music',
        durationSeconds: audioDurationSec,
        lyrics: capturedLyrics || null,
        promptUsed: finalPrompt,
        file: {
          filename,
          filePath: finalPath,
          mimeType,
          sizeBytes: stats.size,
          sizeKb,
          sizeMb,
          strategy
        },
        timings
      };
    } catch (error) {
      console.error('[MusicEngine] Terjadi kesalahan:', error.message);
      const activePage = page || this.studioBrowser.getPage('music');
      try {
        if (activePage && !activePage.isClosed()) {
          const errorScreenshot = path.join(this.downloadsDir, `error_music_${Date.now()}.png`);
          await activePage.screenshot({ path: errorScreenshot, fullPage: true }).catch(() => {});
          console.log(`[MusicEngine] Screenshot kesalahan disimpan ke: ${path.basename(errorScreenshot)}`);
        }
      } catch {}

      const shouldCloseAll =
        error.code === 'QUOTA_EXCEEDED' ||
        error.code === 'AUTH_REQUIRED' ||
        !activePage ||
        activePage.isClosed();

      if (shouldCloseAll) {
        const reason =
          error.code === 'QUOTA_EXCEEDED'
            ? 'music-quota'
            : error.code === 'AUTH_REQUIRED'
              ? 'music-auth-required'
              : 'music-error';
        await this.studioBrowser.close(reason);
      } else {
        await this.studioBrowser.closePage('music').catch(() => {});
        this.studioBrowser.touch();
      }

      throw error;
    } finally {
      if (page && responseHandler) {
        try { page.off('response', responseHandler); } catch {}
      }
    }
  }
}

module.exports = {
  MusicEngine,
  parseGenerateContentPayload,
  isLikelyValidAudioBuffer,
  slugifyTitle
};
