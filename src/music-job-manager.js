'use strict';

const EventEmitter = require('events');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DEFAULT_MUSIC_MODEL } = require('./music-studio-config');

function loadMusicJobsFromDisk(storageFile, jobsMap) {
  try {
    if (!fs.existsSync(storageFile)) return;
    const raw = fs.readFileSync(storageFile, 'utf8');
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item.status === 'processing' || item.status === 'queued') {
        item.status = 'failed';
        item.error = 'Server dimatikan atau direstart sebelum pekerjaan musik selesai.';
        item.completedAt = item.completedAt || new Date().toISOString();
      }
      jobsMap.set(item.id, item);
    }
  } catch (err) {
    console.warn('[MusicJobManager] Gagal memuat riwayat pekerjaan musik:', err.message);
  }
}

function saveMusicJobsToDisk(storageFile, jobsMap, maxHistory = 200) {
  try {
    const dir = path.dirname(storageFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const list = Array.from(jobsMap.values())
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, maxHistory);
    fs.writeFileSync(storageFile, JSON.stringify(list, null, 2), 'utf8');
  } catch (err) {
    console.warn('[MusicJobManager] Gagal menyimpan riwayat pekerjaan musik:', err.message);
  }
}

/**
 * Format objek job musik untuk respons JSON API (tanpa membocorkan path disk internal).
 * @param {Object} job
 * @param {string} baseUrl Contoh: "https://api.opendv.xyz/music" atau "http://localhost:3740/api/music"
 * @param {number} queuePosition
 */
function formatMusicJobOutput(job, baseUrl = '/api/music', queuePosition = 0) {
  if (!job) return null;

  const cleanBase = String(baseUrl || '/api/music').replace(/\/+$/, '');
  const statusUrl = `${cleanBase}/jobs/${job.id}`;
  const directAudioUrl = `${cleanBase}/jobs/${job.id}/audio`;

  let formattedResult = null;
  let primaryAudioUrl = null;

  if (job.result && job.result.file) {
    const { filePath, ...safeFile } = job.result.file;
    const downloadPath = `/download/${encodeURIComponent(safeFile.filename)}`;
    const fullDownloadUrl = `${cleanBase}${downloadPath}`;

    primaryAudioUrl = fullDownloadUrl;
    formattedResult = {
      model: job.result.model || DEFAULT_MUSIC_MODEL,
      title: job.result.title || 'Untitled music',
      durationSeconds: job.result.durationSeconds ?? null,
      lyrics: job.result.lyrics || null,
      promptUsed: job.result.promptUsed || null,
      url: fullDownloadUrl,
      audio_url: fullDownloadUrl,
      audioUrl: fullDownloadUrl,
      file: {
        ...safeFile,
        downloadUrl: fullDownloadUrl,
        url: fullDownloadUrl
      }
    };
  }

  const effectiveAudioUrl = job.status === 'completed' ? (primaryAudioUrl || directAudioUrl) : null;

  return {
    id: job.id,
    jobId: job.id,
    ticket: job.id,
    type: 'music',
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    message: job.message,
    queuePosition,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    generationSeconds: job.generationSeconds,
    title: formattedResult ? formattedResult.title : null,
    audioDurationSeconds: formattedResult ? formattedResult.durationSeconds : null,
    audioUrl: effectiveAudioUrl,
    audio_url: effectiveAudioUrl,
    downloadUrl: job.status === 'completed' ? directAudioUrl : null,
    url: effectiveAudioUrl,
    params: {
      promptSnippet: job.params.prompt.slice(0, 120) + (job.params.prompt.length > 120 ? '...' : ''),
      model: job.params.model,
      genre: job.params.genre || null,
      mood: job.params.mood || null,
      bpm: job.params.bpm || null,
      key: job.params.key || null,
      structure: job.params.structure || null,
      instrumental: job.params.instrumental === true,
      hasLyrics: Boolean(job.params.lyrics)
    },
    result: formattedResult,
    error: job.error,
    statusUrl
  };
}

class MusicJobManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.storageFile = options.storageFile || path.resolve(__dirname, '..', 'downloads', 'music', 'jobs_data.json');
    this.maxHistory = options.maxHistory || 200;
    this.jobs = new Map();
    this.queue = [];
    this.currentJob = null;
    this.isProcessing = false;
    this.workerFn = null;

    loadMusicJobsFromDisk(this.storageFile, this.jobs);
  }

  setWorker(fn) {
    this.workerFn = fn;
  }

  _saveToStorage() {
    saveMusicJobsToDisk(this.storageFile, this.jobs, this.maxHistory);
  }

  _generateJobId() {
    const timestamp = Date.now();
    const rand = crypto.randomBytes(4).toString('hex');
    return `music_${timestamp}_${rand}`;
  }

  getQueuePosition(jobId) {
    const idx = this.queue.indexOf(jobId);
    return idx >= 0 ? idx + 1 : 0;
  }

  _format(job, baseUrl = '/api/music') {
    const queuePos = job.status === 'queued' ? this.getQueuePosition(job.id) : 0;
    return formatMusicJobOutput(job, baseUrl, queuePos);
  }

  createJob(params = {}) {
    const rawPrompt = params.prompt || params.text || params.description;
    if (!rawPrompt || typeof rawPrompt !== 'string' || !rawPrompt.trim()) {
      throw new Error('Parameter "prompt" wajib diisi berupa string tidak kosong.');
    }

    const prompt = rawPrompt.trim();
    if (prompt.length > 4000) {
      throw new Error('Parameter "prompt" terlalu panjang (maksimal 4000 karakter).');
    }

    const lyrics = params.lyrics && typeof params.lyrics === 'string' ? params.lyrics.trim() : '';
    if (lyrics.length > 8000) {
      throw new Error('Parameter "lyrics" terlalu panjang (maksimal 8000 karakter).');
    }

    const id = this._generateJobId();
    const now = new Date().toISOString();

    const job = {
      id,
      status: 'queued',
      progress: 0,
      stage: 'queued',
      message: 'Pekerjaan musik berhasil dibuat dan masuk antrean.',
      params: {
        prompt,
        model: String(params.model || DEFAULT_MUSIC_MODEL).trim() || DEFAULT_MUSIC_MODEL,
        genre: params.genre ? String(params.genre).trim().slice(0, 120) : '',
        mood: params.mood ? String(params.mood).trim().slice(0, 120) : '',
        bpm: params.bpm !== undefined && params.bpm !== null && String(params.bpm).trim() !== ''
          ? String(params.bpm).trim().slice(0, 32)
          : '',
        key: params.key ? String(params.key).trim().slice(0, 64) : '',
        structure: params.structure ? String(params.structure).trim().slice(0, 300) : '',
        instrumental: params.instrumental === true || String(params.instrumental || '').toLowerCase() === 'true',
        lyrics,
        keepOpen: params.keepOpen === true
      },
      result: null,
      error: null,
      createdAt: now,
      startedAt: null,
      completedAt: null,
      generationSeconds: null
    };

    this.jobs.set(id, job);
    this.queue.push(id);

    this.emit('job:created', this._format(job));
    this._saveToStorage();

    setImmediate(() => this._processQueue());
    return this._format(job);
  }

  getJob(jobId, baseUrl = '/api/music') {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return this._format(job, baseUrl);
  }

  listJobs(options = {}, baseUrl = '/api/music') {
    const { status, limit = 50, offset = 0 } = options;
    let list = Array.from(this.jobs.values())
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    if (status) {
      list = list.filter((j) => j.status.toLowerCase() === String(status).toLowerCase());
    }

    const total = list.length;
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const paginated = list.slice(safeOffset, safeOffset + safeLimit);

    return {
      total,
      limit: safeLimit,
      offset: safeOffset,
      stats: this.getStats(),
      jobs: paginated.map((j) => this._format(j, baseUrl))
    };
  }

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return { success: false, message: 'Pekerjaan musik tidak ditemukan.', job: null };
    if (job.status === 'completed') return { success: false, message: 'Pekerjaan musik sudah selesai dan tidak dapat dibatalkan.', job: this._format(job) };
    if (job.status === 'processing') return { success: false, message: 'Pekerjaan musik sedang diproses dan tidak dapat dibatalkan.', job: this._format(job) };
    if (job.status === 'cancelled') return { success: true, message: 'Pekerjaan musik sudah dibatalkan sebelumnya.', job: this._format(job) };

    const qIdx = this.queue.indexOf(jobId);
    if (qIdx >= 0) this.queue.splice(qIdx, 1);

    job.status = 'cancelled';
    job.stage = 'cancelled';
    job.message = 'Pekerjaan musik dibatalkan oleh pengguna.';
    job.completedAt = new Date().toISOString();

    this.emit('job:cancelled', this._format(job));
    this._saveToStorage();
    return { success: true, message: `Pekerjaan musik ${jobId} berhasil dibatalkan.`, job: this._format(job) };
  }

  updateProgress(jobId, update = {}) {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'processing') return;

    if (typeof update.progress === 'number') {
      job.progress = Math.min(100, Math.max(0, Math.round(update.progress)));
    }
    if (update.stage) job.stage = update.stage;
    if (update.message) job.message = update.message;

    this.emit('job:progress', this._format(job));
  }

  getStats() {
    let queued = 0, processing = 0, completed = 0, failed = 0, cancelled = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') queued++;
      else if (job.status === 'processing') processing++;
      else if (job.status === 'completed') completed++;
      else if (job.status === 'failed') failed++;
      else if (job.status === 'cancelled') cancelled++;
    }

    return {
      total: this.jobs.size,
      queued,
      processing,
      completed,
      failed,
      cancelled,
      isBusy: this.isProcessing,
      currentJobId: this.currentJob ? this.currentJob.id : null
    };
  }

  async _processQueue() {
    if (this.isProcessing || this.queue.length === 0) return;

    const nextJobId = this.queue.shift();
    const job = this.jobs.get(nextJobId);
    if (!job || job.status === 'cancelled') {
      return setImmediate(() => this._processQueue());
    }

    this.isProcessing = true;
    this.currentJob = job;

    const startTime = Date.now();
    job.status = 'processing';
    job.startedAt = new Date().toISOString();
    job.progress = 5;
    job.stage = 'initializing';
    job.message = 'Memulai proses generate musik Lyria 3.5...';

    this.emit('job:started', this._format(job));
    this._saveToStorage();

    try {
      if (typeof this.workerFn !== 'function') {
        throw new Error('Music Worker belum dikonfigurasi pada MusicJobManager.');
      }

      const result = await this.workerFn(job.params, (progressUpdate) => {
        this.updateProgress(job.id, progressUpdate);
      });

      const generationSeconds = Math.round((Date.now() - startTime) / 1000);
      job.status = 'completed';
      job.progress = 100;
      job.stage = 'completed';
      job.message = 'Musik selesai dibuat dan siap diunduh.';
      job.completedAt = new Date().toISOString();
      job.generationSeconds = generationSeconds;
      job.result = result;

      console.log(`[MusicJobManager] Pekerjaan ${job.id} SUKSES dalam ${generationSeconds} detik!`);
      this.emit('job:completed', this._format(job));
    } catch (err) {
      const generationSeconds = Math.round((Date.now() - startTime) / 1000);
      job.status = 'failed';
      job.stage = 'failed';
      job.message = `Gagal: ${err.message}`;
      job.error = err.message;
      job.completedAt = new Date().toISOString();
      job.generationSeconds = generationSeconds;

      console.error(`[MusicJobManager] Pekerjaan ${job.id} GAGAL:`, err.message);
      this.emit('job:failed', this._format(job));
    } finally {
      this.isProcessing = false;
      this.currentJob = null;
      this._saveToStorage();
      setImmediate(() => this._processQueue());
    }
  }

  waitForJob(jobId, timeoutMs = 300000) {
    return new Promise((resolve, reject) => {
      const job = this.jobs.get(jobId);
      if (!job) return reject(new Error('Pekerjaan musik tidak ditemukan.'));
      if (job.status === 'completed') return resolve(this._format(job));
      if (job.status === 'failed') return reject(new Error(job.error || 'Pekerjaan musik gagal diproses.'));
      if (job.status === 'cancelled') return reject(new Error('Pekerjaan musik telah dibatalkan.'));

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timeout menunggu penyelesaian pekerjaan musik (${Math.round(timeoutMs / 1000)} detik).`));
      }, timeoutMs);

      const onCompleted = (completedJob) => {
        if (completedJob.id === jobId) { cleanup(); resolve(completedJob); }
      };
      const onFailed = (failedJob) => {
        if (failedJob.id === jobId) { cleanup(); reject(new Error(failedJob.error || 'Pekerjaan musik gagal diproses.')); }
      };
      const onCancelled = (cancelledJob) => {
        if (cancelledJob.id === jobId) { cleanup(); reject(new Error('Pekerjaan musik dibatalkan.')); }
      };

      const cleanup = () => {
        clearTimeout(timer);
        this.removeListener('job:completed', onCompleted);
        this.removeListener('job:failed', onFailed);
        this.removeListener('job:cancelled', onCancelled);
      };

      this.on('job:completed', onCompleted);
      this.on('job:failed', onFailed);
      this.on('job:cancelled', onCancelled);
    });
  }
}

module.exports = {
  MusicJobManager,
  formatMusicJobOutput,
  loadMusicJobsFromDisk,
  saveMusicJobsToDisk
};
