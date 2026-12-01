'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const { apiKeyAuth } = require('../auth');
const { DEFAULT_MUSIC_MODEL, SUPPORTED_MODELS } = require('../music-studio-config');

const ALLOWED_AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a)$/i;

function contentTypeForAudio(filename) {
  const ext = path.extname(filename || '').toLowerCase();
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.ogg') return 'audio/ogg';
  if (ext === '.m4a') return 'audio/mp4';
  return 'audio/mpeg';
}

/**
 * Router REST API untuk Google AI Studio Music Generation (Lyria 3.5).
 * Dipasang di `/api/music` dan diekspos publik melalui Nginx di `https://api.opendv.xyz/music/`.
 */
function createMusicRouter({ musicJobManager, musicEngine, getMusicBaseUrl }) {
  const router = express.Router();

  // 1. Health Check (tanpa auth)
  router.get('/health', (req, res) => {
    const engineStatus = musicEngine.getStatus();
    res.json({
      status: 'ok',
      service: 'Google AI Studio Music API (Lyria 3.5)',
      model: DEFAULT_MUSIC_MODEL,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      authRequired: true,
      jobs: musicJobManager.getStats(),
      musicEngine: {
        isBusy: engineStatus.isBusy || musicJobManager.isProcessing,
        queueLength: musicJobManager.queue.length,
        sessionAlive: engineStatus.sessionAlive,
        browserContextAlive: engineStatus.browserContextAlive,
        activeBrowserOwner: engineStatus.activeBrowserOwner
      }
    });
  });

  // 2. Daftar model & contoh opsi (publik tanpa auth, setara /api/tts/voices)
  router.get('/models', (req, res) => {
    res.json({
      success: true,
      defaultModel: DEFAULT_MUSIC_MODEL,
      models: SUPPORTED_MODELS,
      parameters: {
        prompt: 'Deskripsi musik (wajib, maks 4000 karakter)',
        genre: 'Genre opsional (mis. "lo-fi", "cinematic orchestral", "synthwave")',
        mood: 'Suasana opsional (mis. "calm", "uplifting", "epic")',
        bpm: 'Tempo opsional (mis. 90 atau "120 BPM")',
        key: 'Tangga nada opsional (mis. "A major", "C minor")',
        structure: 'Struktur opsional (mis. "[Intro] -> [Verse] -> [Chorus] -> [Outro]")',
        instrumental: 'Boolean opsional (true = tanpa vokal)',
        lyrics: 'Lirik opsional (maks 8000 karakter)',
        model: `Model Lyria (default "${DEFAULT_MUSIC_MODEL}")`
      }
    });
  });

  // 3. Status engine & antrean (dilindungi API Key)
  router.get('/status', apiKeyAuth, (req, res) => {
    const status = musicEngine.getStatus();
    res.json({
      success: true,
      engine: 'Google AI Studio Music (Lyria 3.5)',
      model: status.model,
      jobs: musicJobManager.getStats(),
      isBusy: status.isBusy,
      sessionAlive: status.sessionAlive,
      browserContextAlive: status.browserContextAlive,
      activeBrowserOwner: status.activeBrowserOwner,
      jobsInSession: status.jobsInSession,
      sessionIdleMs: status.sessionIdleMs
    });
  });

  // 4. Submit Music Job (Asynchronous — disarankan)
  router.post('/jobs', apiKeyAuth, (req, res) => {
    try {
      const baseUrl = getMusicBaseUrl(req);
      const job = musicJobManager.createJob(req.body || {});
      const formatted = musicJobManager.getJob(job.id, baseUrl);
      const directAudioUrl = `${baseUrl}/jobs/${formatted.id}/audio`;

      res.status(202).json({
        success: true,
        message: 'Pekerjaan musik Lyria 3.5 berhasil dibuat dan dimasukkan ke dalam antrean.',
        ticket: formatted.id,
        jobId: formatted.id,
        status: formatted.status,
        queuePosition: formatted.queuePosition,
        statusUrl: formatted.statusUrl,
        audioUrl: directAudioUrl,
        audio_url: directAudioUrl,
        downloadUrl: directAudioUrl,
        job: formatted
      });
    } catch (err) {
      console.error('[MusicAPI] Gagal membuat pekerjaan musik:', err.message);
      res.status(400).json({
        success: false,
        error: err.message || 'Bad Request saat membuat pekerjaan musik.'
      });
    }
  });

  // 5. Get Music Job Status by ID
  router.get('/jobs/:id', apiKeyAuth, (req, res) => {
    const baseUrl = getMusicBaseUrl(req);
    const job = musicJobManager.getJob(req.params.id, baseUrl);
    if (!job) {
      return res.status(404).json({
        success: false,
        error: `Pekerjaan musik dengan ID "${req.params.id}" tidak ditemukan.`
      });
    }
    res.json({ success: true, job });
  });

  // 6. List All Music Jobs
  router.get('/jobs', apiKeyAuth, (req, res) => {
    const baseUrl = getMusicBaseUrl(req);
    const { status, limit, offset } = req.query;
    const list = musicJobManager.listJobs({ status, limit, offset }, baseUrl);
    res.json({ success: true, ...list });
  });

  // 7. Cancel Queued Music Job
  router.delete('/jobs/:id', apiKeyAuth, (req, res) => {
    const result = musicJobManager.cancelJob(req.params.id);
    if (!result.success) return res.status(400).json(result);
    res.json(result);
  });

  router.post('/jobs/:id/cancel', apiKeyAuth, (req, res) => {
    const result = musicJobManager.cancelJob(req.params.id);
    if (!result.success) return res.status(400).json(result);
    res.json(result);
  });

  // 8. Generate Music (fleksibel async default / sync via ?sync=true atau body.sync=true)
  router.post('/generate', apiKeyAuth, async (req, res) => {
    try {
      const baseUrl = getMusicBaseUrl(req);
      const body = req.body || {};
      const isSync = req.query.sync === 'true' || req.query.sync === '1' || body.sync === true;
      const job = musicJobManager.createJob(body);

      if (isSync) {
        console.log(`[MusicAPI] Client meminta generate synchronous untuk job ${job.id}...`);
        const completed = await musicJobManager.waitForJob(job.id);
        const formatted = musicJobManager.getJob(completed.id, baseUrl);

        return res.json({
          success: true,
          jobId: formatted.id,
          model: formatted.result ? formatted.result.model : DEFAULT_MUSIC_MODEL,
          title: formatted.title,
          audioDurationSeconds: formatted.audioDurationSeconds,
          generationSeconds: formatted.generationSeconds,
          lyrics: formatted.result ? formatted.result.lyrics : null,
          url: formatted.audioUrl,
          audioUrl: formatted.audioUrl,
          audio_url: formatted.audio_url,
          downloadUrl: formatted.downloadUrl,
          file: formatted.result ? formatted.result.file : null
        });
      }

      const formatted = musicJobManager.getJob(job.id, baseUrl);
      const directAudioUrl = `${baseUrl}/jobs/${formatted.id}/audio`;

      res.status(202).json({
        success: true,
        message: 'Pekerjaan musik Lyria 3.5 berhasil dibuat. Gunakan statusUrl atau jobId untuk memantau progres.',
        ticket: formatted.id,
        jobId: formatted.id,
        status: formatted.status,
        queuePosition: formatted.queuePosition,
        statusUrl: formatted.statusUrl,
        audioUrl: directAudioUrl,
        audio_url: directAudioUrl,
        downloadUrl: directAudioUrl,
        job: formatted
      });
    } catch (err) {
      console.error('[MusicAPI] Music generation error:', err.message);
      const status = /wajib|terlalu panjang/i.test(err.message || '') ? 400 : 500;
      res.status(status).json({
        success: false,
        error: err.message || 'Error saat memproses pembuatan musik.'
      });
    }
  });

  // 9. Stream / Download audio berdasarkan Job ID
  router.get('/jobs/:id/audio', apiKeyAuth, (req, res) => {
    const rawId = req.params.id || '';
    const cleanId = rawId.replace(ALLOWED_AUDIO_EXT_RE, '');
    const job = musicJobManager.jobs.get(cleanId) || musicJobManager.jobs.get(rawId);

    if (!job) {
      return res.status(404).json({
        success: false,
        error: `Pekerjaan musik dengan ID "${req.params.id}" tidak ditemukan.`
      });
    }

    if (job.status !== 'completed' || !job.result || !job.result.file || !job.result.file.filename) {
      return res.status(409).json({
        success: false,
        error: 'Berkas audio musik belum siap atau pekerjaan belum selesai.',
        status: job.status,
        progress: job.progress
      });
    }

    const downloadsRoot = path.resolve(musicEngine.downloadsDir);
    const safeName = path.basename(job.result.file.filename);
    const filePath = path.resolve(downloadsRoot, safeName);

    if (!filePath.startsWith(downloadsRoot + path.sep) || !ALLOWED_AUDIO_EXT_RE.test(safeName) || !fs.existsSync(filePath)) {
      return res.status(404).json({
        success: false,
        error: 'File audio musik tidak ditemukan di server (mungkin sudah terhapus oleh auto-cleanup 24 jam).'
      });
    }

    if (req.query.download === 'true' || req.query.download === '1') {
      return res.download(filePath, safeName);
    }

    res.sendFile(filePath, {
      headers: {
        'Content-Type': contentTypeForAudio(safeName),
        'Accept-Ranges': 'bytes'
      }
    });
  });

  // 10. Stream / Download audio berdasarkan nama file (atau Job ID)
  router.get('/download/:filename', apiKeyAuth, (req, res) => {
    const downloadsRoot = path.resolve(musicEngine.downloadsDir);
    let filename = path.basename(req.params.filename || '');

    const ext = path.extname(filename).toLowerCase();
    if (!filename || filename.startsWith('.') || (ext && !ALLOWED_AUDIO_EXT_RE.test(filename))) {
      return res.status(404).json({ success: false, error: 'File audio musik tidak ditemukan.' });
    }

    let filePath = path.resolve(downloadsRoot, filename);

    if (!ext) {
      for (const candidateExt of ['.mp3', '.wav', '.ogg', '.m4a']) {
        const candidatePath = path.resolve(downloadsRoot, `${filename}${candidateExt}`);
        if (fs.existsSync(candidatePath)) {
          filename = `${filename}${candidateExt}`;
          filePath = candidatePath;
          break;
        }
      }
    }

    if (!fs.existsSync(filePath) || !ALLOWED_AUDIO_EXT_RE.test(filename)) {
      const cleanId = filename.replace(ALLOWED_AUDIO_EXT_RE, '');
      const job = musicJobManager.jobs.get(cleanId) || musicJobManager.jobs.get(filename);
      if (job && job.result && job.result.file && job.result.file.filename) {
        const safeJobFile = path.basename(job.result.file.filename);
        const possiblePath = path.resolve(downloadsRoot, safeJobFile);
        if (ALLOWED_AUDIO_EXT_RE.test(safeJobFile) && fs.existsSync(possiblePath)) {
          filename = safeJobFile;
          filePath = possiblePath;
        }
      }
    }

    if (!filePath.startsWith(downloadsRoot + path.sep) || !ALLOWED_AUDIO_EXT_RE.test(filename) || !fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, error: 'File audio musik tidak ditemukan.' });
    }

    if (req.query.download === 'true' || req.query.download === '1') {
      return res.download(filePath, filename);
    }

    res.sendFile(filePath, {
      headers: {
        'Content-Type': contentTypeForAudio(filename),
        'Accept-Ranges': 'bytes'
      }
    });
  });

  return router;
}

module.exports = {
  createMusicRouter
};
