const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const { RecorderEngine } = require('./recorder-engine');
const { ScriptRunner } = require('./runner');
const { findWindowsChromePath } = require('./stealth-browser');
const { DEFAULT_API_KEY, apiKeyAuth, isValidApiKey } = require('./auth');
const { StudioBrowser } = require('./studio-browser');
const { TtsEngine } = require('./tts-engine');
const { JobManager } = require('./job-manager');
const { MusicEngine } = require('./music-engine');
const { MusicJobManager } = require('./music-job-manager');
const { createTtsRouter } = require('./routes/tts-routes');
const { createMusicRouter } = require('./routes/music-routes');
const { createRecorderRouter } = require('./routes/recorder-routes');

const app = express();
app.disable('x-powered-by');
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const proxied = Boolean(req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  if (proxied || !isValidApiKey(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

function localOnlyNonProxied(req, res, next) {
  const remote = req.socket.remoteAddress || '';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const proxied = Boolean(req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  if (!isLoopback || proxied) {
    return res.status(403).json({ success: false, error: 'Endpoint ini hanya diizinkan dari localhost.' });
  }
  next();
}

const PORT = process.env.PORT || 3740;

process.on('uncaughtException', (err) => {
  console.error('[CRITICAL] Server uncaughtException:', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[CRITICAL] Server unhandledRejection:', reason?.message || reason);
});

app.use(express.json({ limit: '2mb' }));
const staticPublic = express.static(path.resolve(__dirname, '..', 'public'));
app.use((req, res, next) => {
  const proxied = Boolean(req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  if (proxied) return next();
  return staticPublic(req, res, next);
});

const recorder = new RecorderEngine();
const runner = new ScriptRunner();
const studioBrowser = new StudioBrowser();
const ttsEngine = new TtsEngine({ studioBrowser });
const jobManager = new JobManager();
const musicEngine = new MusicEngine({ studioBrowser });
const musicJobManager = new MusicJobManager();

jobManager.setWorker(async (params, onProgress) => {
  return await ttsEngine.execute(params, onProgress);
});

musicJobManager.setWorker(async (params, onProgress) => {
  return await musicEngine.execute(params, onProgress);
});

// Opsional: buka browser + AI Studio lebih awal supaya job pertama tidak cold-start.
if (String(process.env.PREWARM_BROWSER || '').toLowerCase() === 'true') {
  console.log('[Server] PREWARM_BROWSER=true, membuka browser lebih awal...');
  ttsEngine.warmup().catch((err) => console.warn('[Server] Prewarm browser gagal:', err.message));
}

// Pastikan Chrome tidak tertinggal saat service dihentikan (sesi browser dipakai ulang antar job).
async function closeBrowserSession() {
  await studioBrowser.close('shutdown').catch(() => {});
}

['SIGINT', 'SIGTERM'].forEach((signal) => {
  process.on(signal, async () => {
    console.log(`[Server] Menerima ${signal}, menutup sesi browser...`);
    await closeBrowserSession();
    process.exit(0);
  });
});

function getBaseUrl(req) {
  const configured = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const host = req.get('host') || `localhost:${PORT}`;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${host}`;
}

function getMusicBaseUrl(req) {
  const host = req.get('host') || `localhost:${PORT}`;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const forwardedPrefix = String(req.headers['x-forwarded-prefix'] || '').trim().replace(/\/+$/, '');
  const proxied = Boolean(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || forwardedPrefix);

  if (!proxied) {
    return `${proto}://${host}/api/music`;
  }

  if (forwardedPrefix === '/music') {
    const configuredMusic = (process.env.PUBLIC_MUSIC_BASE_URL || '').trim().replace(/\/+$/, '');
    return configuredMusic || `${proto}://${host}/music`;
  }

  return `${getBaseUrl(req)}/api/music`;
}

function broadcast(type, data) {
  const payload = JSON.stringify({ type, data });
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(payload);
    }
  }
}

recorder.onEvent((type, payload) => broadcast(`recorder_${type}`, payload));
runner.onEvent((type, payload) => broadcast(type, payload));

jobManager.on('job:created', (job) => broadcast('job_created', job));
jobManager.on('job:started', (job) => broadcast('job_started', job));
jobManager.on('job:progress', (job) => broadcast('job_progress', job));
jobManager.on('job:completed', (job) => broadcast('job_completed', job));
jobManager.on('job:failed', (job) => broadcast('job_failed', job));
jobManager.on('job:cancelled', (job) => broadcast('job_cancelled', job));

musicJobManager.on('job:created', (job) => broadcast('music_job_created', job));
musicJobManager.on('job:started', (job) => broadcast('music_job_started', job));
musicJobManager.on('job:progress', (job) => broadcast('music_job_progress', job));
musicJobManager.on('job:completed', (job) => broadcast('music_job_completed', job));
musicJobManager.on('job:failed', (job) => broadcast('music_job_failed', job));
musicJobManager.on('job:cancelled', (job) => broadcast('music_job_cancelled', job));

// Health Check
app.get(['/health', '/api/health'], (req, res) => {
  res.json({
    status: 'ok',
    service: 'Google AI Studio API (TTS & Music)',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    authRequired: true,
    jobs: jobManager.getStats(),
    ttsEngine: {
      isBusy: ttsEngine.isBusy || jobManager.isProcessing,
      queueLength: jobManager.queue.length
    },
    musicJobs: musicJobManager.getStats(),
    musicEngine: {
      isBusy: musicEngine.isBusy || musicJobManager.isProcessing,
      queueLength: musicJobManager.queue.length
    },
    browser: studioBrowser.getStatus()
  });
});

// System Status (hanya localhost + API Key)
app.get('/api/status', localOnlyNonProxied, apiKeyAuth, (req, res) => {
  res.json({
    chromePath: findWindowsChromePath(),
    browser: studioBrowser.getStatus(),
    recorder: recorder.getStatus(),
    runner: {
      isRunning: runner.isRunning,
      currentStep: runner.currentStep,
      totalSteps: runner.totalSteps
    }
  });
});

// Mount modular sub-routers
const ttsRouter = createTtsRouter({ jobManager, ttsEngine, getBaseUrl });
const musicRouter = createMusicRouter({ musicJobManager, musicEngine, getMusicBaseUrl });
app.use('/api/tts', ttsRouter);
app.use('/api/music', musicRouter);
app.use('/', ttsRouter);
// Recorder & Replay adalah alat dev lokal — wajib localhost non-proxied + API Key
app.use('/api', localOnlyNonProxied, apiKeyAuth, createRecorderRouter({ recorder, runner }));

// Graceful Shutdown Endpoint for local runner
app.post('/shutdown', apiKeyAuth, (req, res) => {
  const remote = req.socket.remoteAddress || '';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const proxied = Boolean(req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  if (!isLoopback || proxied) {
    return res.status(403).json({ error: 'Shutdown hanya diizinkan dari localhost.' });
  }
  res.status(202).json({ status: 'shutting_down' });
  res.once('finish', () => {
    console.log('[Server] Permintaan shutdown diterima dari local runner. Menghentikan service...');
    server.close(async () => {
      await closeBrowserSession();
      process.exit(0);
    });
  });
});

// Error handler JSON bersih agar tidak pernah membocorkan stack trace / path disk
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
    return res.status(400).json({ success: false, error: 'Bad Request: Body JSON tidak valid.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, error: 'Payload terlalu besar.' });
  }
  console.error('[Server] Unhandled route error:', err?.message || err);
  res.status(err?.status || 500).json({ success: false, error: 'Internal Server Error.' });
});

function startServer(port) {
  const srv = server.listen(port, () => {
    console.log('====================================================');
    console.log('Google AI Studio (TTS & Music) - Playwright Server');
    console.log(`URL: http://localhost:${port}`);
    console.log(`API Key Auth: Aktif (${DEFAULT_API_KEY ? 'Custom Key' : 'API_KEY belum diisi, semua request ditolak'})`);
    console.log(`TTS Jobs Endpoint:   POST http://localhost:${port}/api/tts/jobs`);
    console.log(`Music Jobs Endpoint: POST http://localhost:${port}/api/music/jobs`);
    console.log('Stealth Engine: Aktif (Anti-bot detection bypass)');
    console.log(`Chrome: ${findWindowsChromePath() || 'channel: chrome'}`);
    console.log('====================================================');
  });

  srv.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[Server] Port ${port} sedang digunakan, mencoba port ${port + 1}...`);
      startServer(port + 1);
    } else {
      console.error('[Server] Fatal listen error:', err);
    }
  });
}

if (require.main === module) {
  startServer(Number(PORT) || 3740);
}

module.exports = { app, server, startServer, jobManager, ttsEngine, musicJobManager, musicEngine, studioBrowser };
