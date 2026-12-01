'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

const { StudioBrowser } = require('../src/studio-browser');
const { buildMusicPrompt, getMusicStudioUrl } = require('../src/music-studio-config');
const { parseGenerateContentPayload, isLikelyValidAudioBuffer, slugifyTitle } = require('../src/music-engine');
const { MusicJobManager, formatMusicJobOutput } = require('../src/music-job-manager');
const { DEFAULT_API_KEY } = require('../src/auth');

async function runTests() {
  console.log('🧪 Menjalankan unit & integration test Music Gen (Lyria 3.5)...');

  // Test 1: buildMusicPrompt
  {
    assert.strictEqual(buildMusicPrompt({ prompt: 'Calm lo-fi beat' }), 'Calm lo-fi beat');

    const rich = buildMusicPrompt({
      prompt: 'Upbeat indie synth track',
      genre: 'Synthwave',
      mood: 'Nostalgic',
      bpm: 118,
      key: 'A minor',
      structure: '[Intro] -> [Verse] -> [Chorus] -> [Outro]',
      instrumental: true
    });
    assert.ok(rich.includes('Upbeat indie synth track'));
    assert.ok(rich.includes('Genre: Synthwave'));
    assert.ok(rich.includes('Tempo: 118 BPM'));
    assert.ok(rich.includes('Key: A minor'));
    assert.ok(rich.includes('Instrumental only, no vocals'));

    const withLyrics = buildMusicPrompt({
      prompt: 'Acoustic ballad',
      instrumental: true, // diabaikan jika lyrics diisi
      lyrics: '[Verse 1]\nWalking under neon rain'
    });
    assert.ok(withLyrics.includes('Lyrics:\n[Verse 1]\nWalking under neon rain'));
    assert.ok(!withLyrics.includes('Instrumental only'));

    assert.throws(() => buildMusicPrompt({ prompt: '   ' }), /wajib diisi/);
    assert.strictEqual(getMusicStudioUrl(), 'https://aistudio.google.com/new_music?model=lyria-3.5');
    console.log('  ✓ Test 1: buildMusicPrompt & URL builder PASS');
  }

  // Test 2: parseGenerateContentPayload & audio header validation
  {
    const fakeMp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(4096, 0xaa)]);
    const b64 = fakeMp3.toString('base64');
    const mockRpc = JSON.stringify([
      [[[null, '[[A0]]\n[[B1]]']], 'model'],
      [[null, null, ['audio/mpeg', b64]]]
    ]);
    const parsed = parseGenerateContentPayload(mockRpc);
    assert.ok(parsed);
    assert.strictEqual(parsed.audioMime, 'audio/mpeg');
    assert.strictEqual(parsed.audioBase64, b64);
    assert.strictEqual(parsed.lyrics, null, 'Marker blok [[A0]] saja bukan lirik');
    assert.strictEqual(isLikelyValidAudioBuffer(fakeMp3), true);
    assert.strictEqual(isLikelyValidAudioBuffer(Buffer.from('<html>not audio</html>')), false);
    assert.strictEqual(slugifyTitle('Calm Lo-Fi Beat! #1'), 'calm_lo_fi_beat_1');
    console.log('  ✓ Test 2: parseGenerateContentPayload & audio validation PASS');
  }

  // Test 3: StudioBrowser FIFO mutex prevents concurrent TTS/Music profile collision
  {
    const browser = new StudioBrowser({ idleMs: 0 });
    const trace = [];
    const p1 = browser.withLock('tts', async () => {
      trace.push('tts:start');
      await new Promise((r) => setTimeout(r, 40));
      trace.push('tts:end');
      return 'tts-ok';
    });
    const p2 = browser.withLock('music', async () => {
      trace.push('music:start');
      await new Promise((r) => setTimeout(r, 20));
      trace.push('music:end');
      return 'music-ok';
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(r1, 'tts-ok');
    assert.strictEqual(r2, 'music-ok');
    assert.deepStrictEqual(trace, ['tts:start', 'tts:end', 'music:start', 'music:end']);
    console.log('  ✓ Test 3: StudioBrowser FIFO lock serialization PASS');
  }

  // Test 4: MusicJobManager unit test + formatMusicJobOutput
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-job-test-'));
    const storageFile = path.join(tmpDir, 'jobs_data.json');
    try {
      const manager = new MusicJobManager({ storageFile });
      manager.setWorker(async (params, onProgress) => {
        onProgress({ stage: 'rendering', progress: 60, message: 'Composing...' });
        await new Promise((r) => setTimeout(r, 20));
        return {
          success: true,
          model: params.model,
          title: 'Midnight Rain Lo-Fi',
          durationSeconds: 142.5,
          lyrics: null,
          promptUsed: params.prompt,
          file: {
            filename: 'lyria_music_123_midnight.mp3',
            filePath: path.join(tmpDir, 'lyria_music_123_midnight.mp3'),
            mimeType: 'audio/mpeg',
            sizeBytes: 2048000,
            sizeKb: '2000.0',
            sizeMb: '1.95',
            strategy: 'DOM_DATA_URI'
          }
        };
      });

      const created = manager.createJob({ prompt: 'Relaxing rain lo-fi', instrumental: true });
      assert.ok(created.id.startsWith('music_'));
      const done = await manager.waitForJob(created.id, 5000);
      assert.strictEqual(done.status, 'completed');
      assert.strictEqual(done.title, 'Midnight Rain Lo-Fi');

      const formattedPublic = formatMusicJobOutput(manager.jobs.get(created.id), 'https://api.opendv.xyz/music', 0);
      assert.strictEqual(formattedPublic.statusUrl, `https://api.opendv.xyz/music/jobs/${created.id}`);
      assert.strictEqual(formattedPublic.downloadUrl, `https://api.opendv.xyz/music/jobs/${created.id}/audio`);
      assert.strictEqual(formattedPublic.audioUrl, 'https://api.opendv.xyz/music/download/lyria_music_123_midnight.mp3');
      assert.strictEqual(formattedPublic.result.file.filePath, undefined, 'Tidak boleh membocorkan filePath disk');
      console.log('  ✓ Test 4: MusicJobManager & URL formatting PASS');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Test 5: HTTP Express integration tests for /api/music/* (with mocked music worker)
  {
    const { app, musicJobManager, musicEngine } = require('../src/server');
    const tmpAudioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-http-test-'));
    const origDownloadsDir = musicEngine.downloadsDir;
    const origStorageFile = musicJobManager.storageFile;
    const origJobs = new Map(musicJobManager.jobs);
    const origWorker = musicJobManager.workerFn;

    musicEngine.downloadsDir = tmpAudioDir;
    musicJobManager.storageFile = path.join(tmpAudioDir, 'jobs_data.json');
    musicJobManager.jobs.clear();

    const sampleMp3Name = 'lyria_music_test_sample.mp3';
    const sampleMp3Path = path.join(tmpAudioDir, sampleMp3Name);
    const sampleMp3Buf = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(4096, 0x55)]);
    fs.writeFileSync(sampleMp3Path, sampleMp3Buf);

    musicJobManager.setWorker(async (params, onProgress) => {
      onProgress({ stage: 'rendering', progress: 50, message: 'Mock rendering' });
      return {
        success: true,
        model: params.model,
        title: 'Test Track',
        durationSeconds: 30,
        lyrics: null,
        promptUsed: params.prompt,
        file: {
          filename: sampleMp3Name,
          filePath: sampleMp3Path,
          mimeType: 'audio/mpeg',
          sizeBytes: sampleMp3Buf.length,
          sizeKb: (sampleMp3Buf.length / 1024).toFixed(1),
          sizeMb: '0.00',
          strategy: 'MOCK'
        }
      };
    });

    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, resolve));
    const port = testServer.address().port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 5a. GET /api/music/health (no auth)
      const hRes = await fetch(`${base}/api/music/health`);
      assert.strictEqual(hRes.status, 200);
      const hData = await hRes.json();
      assert.strictEqual(hData.status, 'ok');
      assert.strictEqual(hData.model, 'lyria-3.5');

      // 5b. GET /api/music/models (no auth)
      const mRes = await fetch(`${base}/api/music/models`);
      assert.strictEqual(mRes.status, 200);
      const mData = await mRes.json();
      assert.strictEqual(mData.defaultModel, 'lyria-3.5');

      // 5c. POST /api/music/jobs without API key -> 401
      const unauth = await fetch(`${base}/api/music/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Test' })
      });
      assert.strictEqual(unauth.status, 401);

      // 5d. POST /api/music/jobs with X-Forwarded-Prefix: /music -> public URLs
      const createRes = await fetch(`${base}/api/music/jobs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': DEFAULT_API_KEY,
          'x-forwarded-for': '1.2.3.4',
          'x-forwarded-proto': 'https',
          'x-forwarded-prefix': '/music',
          host: 'api.opendv.xyz'
        },
        body: JSON.stringify({ prompt: 'Lofi jazz beats', bpm: 90, instrumental: true })
      });
      assert.strictEqual(createRes.status, 202);
      const created = await createRes.json();
      assert.strictEqual(created.success, true);
      assert.ok(created.statusUrl.startsWith('https://api.opendv.xyz/music/jobs/music_'));

      // Tunggu mock worker selesai
      await musicJobManager.waitForJob(created.jobId, 5000);

      // 5e. GET /api/music/jobs/:id/audio -> stream MP3
      const audioRes = await fetch(`${base}/api/music/jobs/${created.jobId}/audio`, {
        headers: { 'x-api-key': DEFAULT_API_KEY }
      });
      assert.strictEqual(audioRes.status, 200);
      assert.strictEqual(audioRes.headers.get('content-type'), 'audio/mpeg');
      const downloadedBuf = Buffer.from(await audioRes.arrayBuffer());
      assert.strictEqual(downloadedBuf.length, sampleMp3Buf.length);

      // 5f. Reject non-audio file download (jobs_data.json)
      const jsonDl = await fetch(`${base}/api/music/download/jobs_data.json`, {
        headers: { 'x-api-key': DEFAULT_API_KEY }
      });
      assert.strictEqual(jsonDl.status, 404);

      // 5g. POST /api/music/generate?sync=true
      const syncRes = await fetch(`${base}/api/music/generate?sync=true`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': DEFAULT_API_KEY
        },
        body: JSON.stringify({ prompt: 'Ambient piano track' })
      });
      assert.strictEqual(syncRes.status, 200);
      const syncData = await syncRes.json();
      assert.strictEqual(syncData.success, true);
      assert.strictEqual(syncData.title, 'Test Track');
      assert.ok(syncData.audioUrl.includes('/api/music/download/'));

      console.log('  ✓ Test 5: Express /api/music/* HTTP integration PASS');
    } finally {
      if (typeof testServer.closeAllConnections === 'function') testServer.closeAllConnections();
      await new Promise((resolve) => testServer.close(resolve));
      musicEngine.downloadsDir = origDownloadsDir;
      musicJobManager.storageFile = origStorageFile;
      musicJobManager.jobs = origJobs;
      musicJobManager.setWorker(origWorker);
      fs.rmSync(tmpAudioDir, { recursive: true, force: true });
    }
  }

  console.log('\n🎉 SEMUA MUSIC UNIT & INTEGRATION TEST PASS (5/5)!');
}

runTests().catch((err) => {
  console.error('❌ TEST GAGAL:', err);
  process.exit(1);
});
