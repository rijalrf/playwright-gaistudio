const express = require('express');
const path = require('path');
const fs = require('fs');
const { apiKeyAuth } = require('../auth');

/**
 * Membuat router untuk endpoint REST API TTS Gemini
 * @param {Object} deps
 * @param {import('../job-manager').JobManager} deps.jobManager
 * @param {import('../tts-engine').TtsEngine} deps.ttsEngine
 * @param {Function} deps.getBaseUrl
 * @returns {express.Router}
 */
function createTtsRouter({ jobManager, ttsEngine, getBaseUrl }) {
  const router = express.Router();

  // 1. Submit TTS Job (Asynchronous)
  router.post('/jobs', apiKeyAuth, (req, res) => {
    try {
      const baseUrl = getBaseUrl(req);
      const job = jobManager.createJob(req.body);
      const formatted = jobManager.getJob(job.id, baseUrl);

      const directAudioUrl = baseUrl ? `${baseUrl}/api/tts/jobs/${formatted.id}/audio` : `/api/tts/jobs/${formatted.id}/audio`;

      res.status(202).json({
        success: true,
        message: 'Pekerjaan TTS berhasil dibuat dan dimasukkan ke dalam antrian.',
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
      console.error('[API] Gagal membuat pekerjaan TTS:', err.message);
      res.status(400).json({
        success: false,
        error: err.message || 'Bad Request saat membuat pekerjaan TTS.'
      });
    }
  });

  // 2. Get Job Status by ID
  router.get('/jobs/:id', apiKeyAuth, (req, res) => {
    const baseUrl = getBaseUrl(req);
    const job = jobManager.getJob(req.params.id, baseUrl);

    if (!job) {
      return res.status(404).json({
        success: false,
        error: `Pekerjaan dengan ID "${req.params.id}" tidak ditemukan.`
      });
    }

    res.json({ success: true, job });
  });

  // 3. List All Jobs
  router.get('/jobs', apiKeyAuth, (req, res) => {
    const baseUrl = getBaseUrl(req);
    const { status, limit, offset } = req.query;
    const list = jobManager.listJobs({ status, limit, offset }, baseUrl);
    res.json({ success: true, ...list });
  });

  // 4. Cancel Job
  router.delete('/jobs/:id', apiKeyAuth, (req, res) => {
    const result = jobManager.cancelJob(req.params.id);
    if (!result.success) return res.status(400).json(result);
    res.json(result);
  });

  router.post('/jobs/:id/cancel', apiKeyAuth, (req, res) => {
    const result = jobManager.cancelJob(req.params.id);
    if (!result.success) return res.status(400).json(result);
    res.json(result);
  });

  // 5. Generate Speech (fleksibel sync / async)
  router.post('/generate', apiKeyAuth, async (req, res) => {
    try {
      const baseUrl = getBaseUrl(req);
      const isSync = req.query.sync === 'true' || req.query.sync === '1' || req.body.sync === true;
      const job = jobManager.createJob(req.body);

      if (isSync) {
        console.log(`[API] Client meminta generate synchronous untuk job ${job.id}...`);
        const completedJob = await jobManager.waitForJob(job.id);
        const formatted = jobManager.getJob(completedJob.id, baseUrl);

        return res.json({
          success: true,
          jobId: formatted.id,
          url: formatted.result ? formatted.result.url : null,
          audio_url: formatted.result ? formatted.result.audio_url : null,
          audio_urls: formatted.result ? formatted.result.audio_urls : [],
          totalChunks: formatted.result ? formatted.result.totalChunks : 1,
          voiceSettings: formatted.result ? formatted.result.voiceSettings : {},
          mergedFile: formatted.result ? formatted.result.mergedFile : null,
          files: formatted.result ? formatted.result.files : [],
          durationSeconds: formatted.durationSeconds
        });
      }

      const formatted = jobManager.getJob(job.id, baseUrl);
      const directAudioUrl = baseUrl ? `${baseUrl}/api/tts/jobs/${formatted.id}/audio` : `/api/tts/jobs/${formatted.id}/audio`;

      res.status(202).json({
        success: true,
        message: 'Pekerjaan TTS berhasil dibuat. Gunakan statusUrl atau jobId untuk memantau progres.',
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
      console.error('[API] TTS Generation error:', err);
      res.status(400).json({
        success: false,
        error: err.message || 'Error saat memproses pembuatan TTS.'
      });
    }
  });

  // 6. Endpoint unduh audio berbasis Ticket / Job ID (dilindungi API Key; dukung header atau ?key=)
  router.get('/jobs/:id/audio', apiKeyAuth, (req, res) => {
    const rawId = req.params.id || '';
    const cleanId = rawId.replace(/\.(mp3|wav)$/i, '');
    const job = jobManager.jobs.get(cleanId) || jobManager.jobs.get(rawId);

    if (!job) {
      return res.status(404).json({
        success: false,
        error: `Pekerjaan dengan ID "${req.params.id}" tidak ditemukan.`
      });
    }

    if (job.status !== 'completed' || !job.result || (!job.result.mergedFile && (!Array.isArray(job.result.files) || job.result.files.length === 0))) {
      return res.status(409).json({
        success: false,
        error: 'Berkas audio belum siap atau pekerjaan belum selesai.',
        status: job.status,
        progress: job.progress
      });
    }

    const fileObj = job.result.mergedFile || job.result.files[0];
    const downloadsRoot = path.resolve(ttsEngine.downloadsDir);
    const safeName = path.basename(fileObj.filename || '');
    const filePath = path.resolve(downloadsRoot, safeName);

    if (!filePath.startsWith(downloadsRoot + path.sep) || !/\.(mp3|wav)$/i.test(safeName) || !fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, error: 'File audio tidak ditemukan di server.' });
    }

    const isMp3 = safeName.toLowerCase().endsWith('.mp3');
    const contentType = isMp3 ? 'audio/mpeg' : 'audio/wav';

    if (req.query.download === 'true' || req.query.download === '1') {
      return res.download(filePath, safeName);
    }

    res.sendFile(filePath, {
      headers: {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      }
    });
  });

  // 7. Stream / Download berkas audio (dilindungi API Key + whitelist ekstensi .mp3/.wav)
  router.get('/download/:filename', apiKeyAuth, (req, res) => {
    const downloadsRoot = path.resolve(ttsEngine.downloadsDir);
    let filename = path.basename(req.params.filename || '');

    // Tolak file non-audio seperti jobs_data.json, screenshot .png, atau dotfile
    const ext = path.extname(filename).toLowerCase();
    if (!filename || filename.startsWith('.') || (ext && ext !== '.mp3' && ext !== '.wav')) {
      return res.status(404).json({ success: false, error: 'File audio tidak ditemukan.' });
    }

    let filePath = path.resolve(downloadsRoot, filename);

    // 1. Cek langsung nama file (hanya .mp3 / .wav)
    if (!ext) {
      if (fs.existsSync(path.resolve(downloadsRoot, `${filename}.mp3`))) {
        filename = `${filename}.mp3`;
        filePath = path.resolve(downloadsRoot, filename);
      } else if (fs.existsSync(path.resolve(downloadsRoot, `${filename}.wav`))) {
        filename = `${filename}.wav`;
        filePath = path.resolve(downloadsRoot, filename);
      }
    }

    // 2. Jika belum ditemukan, periksa apakah parameter adalah jobId
    if (!fs.existsSync(filePath) || !/\.(mp3|wav)$/i.test(filename)) {
      const cleanId = filename.replace(/\.(mp3|wav)$/i, '');
      const job = jobManager.jobs.get(cleanId) || jobManager.jobs.get(filename);
      if (job && job.result) {
        const fileObj = job.result.mergedFile || (Array.isArray(job.result.files) && job.result.files[0]);
        if (fileObj && fileObj.filename) {
          const safeJobFile = path.basename(fileObj.filename);
          const possiblePath = path.resolve(downloadsRoot, safeJobFile);
          if (/\.(mp3|wav)$/i.test(safeJobFile) && fs.existsSync(possiblePath)) {
            filePath = possiblePath;
            filename = safeJobFile;
          } else {
            const altName = `${path.parse(safeJobFile).name}.mp3`;
            const altMp3 = path.resolve(downloadsRoot, altName);
            if (fs.existsSync(altMp3)) {
              filePath = altMp3;
              filename = altName;
            }
          }
        }
      }
    }

    if (!filePath.startsWith(downloadsRoot + path.sep) || !/\.(mp3|wav)$/i.test(filename) || !fs.existsSync(filePath)) {
      console.warn(`[Download] File audio tidak ditemukan untuk parameter: "${req.params.filename}"`);
      return res.status(404).json({ success: false, error: 'File audio tidak ditemukan.' });
    }

    const isMp3 = filename.toLowerCase().endsWith('.mp3');
    const contentType = isMp3 ? 'audio/mpeg' : 'audio/wav';

    if (req.query.download === 'true' || req.query.download === '1') {
      return res.download(filePath, filename);
    }

    res.sendFile(filePath, {
      headers: {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      }
    });
  });

  // 8. Status TTS Engine & Antrian (dilindungi API Key)
  router.get('/status', apiKeyAuth, (req, res) => {
    const status = ttsEngine.getStatus();
    res.json({
      success: true,
      engine: 'Gemini 2.5 Pro TTS (Google AI Studio)',
      jobs: jobManager.getStats(),
      isBusy: status.isBusy,
      sessionAlive: status.sessionAlive,
      jobsInSession: status.jobsInSession,
      sessionIdleMs: status.sessionIdleMs
    });
  });

  // 8. Daftar Suara, Preset, dan Gaya
  router.get('/voices', (req, res) => {
    res.json({
      success: true,
      defaultVoice: 'Zephyr',
      voices: [
        { name: 'Zephyr', gender: 'Dynamic', isDefault: true, description: 'Calm, smooth, versatile, and balanced (Default)' },
        { name: 'Puck', gender: 'Male', isDefault: false, description: 'Playful, witty, and mischievous' },
        { name: 'Charon', gender: 'Male', isDefault: false, description: 'Deep, authoritative, and steady' },
        { name: 'Achird', gender: 'Female', isDefault: false, description: 'Gentle, thoughtful, and clear' },
        { name: 'Fenrir', gender: 'Male', isDefault: false, description: 'Energetic, bold, and powerful' },
        { name: 'Iapetus', gender: 'Male', isDefault: false, description: 'Warm, conversational, and approachable' },
        { name: 'Orus', gender: 'Male', isDefault: false, description: 'Resonant, crisp, and confident' },
        { name: 'Rasalgethi', gender: 'Male', isDefault: false, description: 'Informative, rich storyteller' },
        { name: 'Achernar', gender: 'Female', isDefault: false, description: 'Warm, clear, natural, and relatable' }
      ],
      styles: ['Vocal Smile', 'Newscaster', 'Whisper', 'Empathetic', 'Promo/Hype', 'Deadpan'],
      paces: ['Natural', 'Rapid Fire', 'The Drift', 'Staccato'],
      accents: [
        'Neutral',
        'American (Gen)',
        'American (Valley)',
        'American (South)',
        'British (RP)',
        'British (Brixton)',
        'Transatlantic',
        'Australian'
      ]
    });
  });

  return router;
}

module.exports = {
  createTtsRouter
};
