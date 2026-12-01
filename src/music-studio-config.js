'use strict';

const { humanDelay } = require('./human-behavior');
const { dismissPopups } = require('./tts-ui-helpers');
const { assertStudioAuthenticated } = require('./tts-studio-config');

const DEFAULT_MUSIC_MODEL = 'lyria-3.5';
const MUSIC_BASE_URL = 'https://aistudio.google.com/new_music';

const SUPPORTED_MODELS = [
  {
    id: 'lyria-3.5',
    name: 'Lyria 3.5',
    isDefault: true,
    description: 'Full-song generative model with enhanced audio fidelity, vocal clarity, and section-by-section arrangement control.'
  }
];

function getMusicStudioUrl(model = DEFAULT_MUSIC_MODEL) {
  const safeModel = String(model || DEFAULT_MUSIC_MODEL).trim() || DEFAULT_MUSIC_MODEL;
  return `${MUSIC_BASE_URL}?model=${encodeURIComponent(safeModel)}`;
}

/**
 * Rakit prompt musik akhir dari parameter API.
 * Jika hanya `prompt` yang diberikan, teks dikembalikan apa adanya tanpa diubah.
 * Field opsional (genre, mood, bpm, key, structure, instrumental, lyrics) ditambahkan secara natural.
 */
function buildMusicPrompt(params = {}) {
  const basePrompt = String(params.prompt || params.text || params.description || '').trim();
  if (!basePrompt) {
    throw new Error('Parameter "prompt" wajib diisi dan tidak boleh kosong.');
  }

  const extras = [];

  if (params.genre && String(params.genre).trim()) {
    extras.push(`Genre: ${String(params.genre).trim()}`);
  }
  if (params.mood && String(params.mood).trim()) {
    extras.push(`Mood: ${String(params.mood).trim()}`);
  }
  if (params.bpm !== undefined && params.bpm !== null && String(params.bpm).trim() !== '') {
    const rawBpm = String(params.bpm).trim();
    extras.push(/bpm/i.test(rawBpm) ? `Tempo: ${rawBpm}` : `Tempo: ${rawBpm} BPM`);
  }
  if (params.key && String(params.key).trim()) {
    extras.push(`Key: ${String(params.key).trim()}`);
  }
  if (params.structure && String(params.structure).trim()) {
    extras.push(`Structure: ${String(params.structure).trim()}`);
  }

  const hasLyrics = Boolean(params.lyrics && String(params.lyrics).trim());
  if (params.instrumental === true && !hasLyrics) {
    if (!/\b(instrumental|no vocals?|without vocals?)\b/i.test(basePrompt)) {
      extras.push('Instrumental only, no vocals');
    }
  }

  const parts = [basePrompt];
  if (extras.length > 0) {
    parts.push(extras.join('. ') + '.');
  }
  if (hasLyrics) {
    parts.push(`Lyrics:\n${String(params.lyrics).trim()}`);
  }

  return parts.join('\n\n');
}

/**
 * Pastikan editor prompt teks Lyria 3.5 terbuka (keluar dari empty-state dan berada di mode Text).
 */
async function ensureMusicTextEditorOpen(page, { timeoutMs = 25000 } = {}) {
  const promptSelector = 'textarea[aria-label="Prompt input"], ms-music-text-input textarea';
  const emptyTitleSelector = 'button.empty-state__title-button';

  await page.waitForSelector(`${promptSelector}, ${emptyTitleSelector}`, { timeout: timeoutMs });

  const promptInput = page.locator(promptSelector).first();
  if (!(await promptInput.isVisible({ timeout: 1000 }).catch(() => false))) {
    const titleBtn = page.locator(emptyTitleSelector).first();
    if (await titleBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
      console.log('[MusicEngine] Membuka editor prompt musik dari empty state...');
      await titleBtn.click({ force: true });
      await humanDelay(400, 700);
    }
  }

  // Pastikan tab View mode berada di "Text" (bukan "Composer")
  const textToggle = page.locator('ms-button-toggle button[role="radio"]:has-text("Text")').first();
  if (await textToggle.isVisible({ timeout: 2000 }).catch(() => false)) {
    const checked = await textToggle.getAttribute('aria-checked').catch(() => 'true');
    if (checked !== 'true') {
      console.log('[MusicEngine] Beralih ke mode Text...');
      await textToggle.click({ force: true });
      await humanDelay(300, 500);
    }
  }

  await page.waitForSelector(promptSelector, { state: 'visible', timeout: 15000 });
}

/**
 * Buka atau reset sesi Google AI Studio Music (Lyria 3.5) agar siap menerima prompt baru.
 */
async function prepareMusicStudioPage(page, { model = DEFAULT_MUSIC_MODEL, forceReload = false, onProgress = () => {} } = {}) {
  const targetUrl = getMusicStudioUrl(model);
  const currentUrl = page.url() || '';
  const alreadyOnMusic = !forceReload && /^https:\/\/aistudio\.google\.com\/new_music\b/i.test(currentUrl);

  if (!alreadyOnMusic) {
    onProgress({
      stage: 'initializing',
      progress: 12,
      message: `Membuka Google AI Studio Music (${model})...`
    });
    console.log(`[MusicEngine] Membuka ${targetUrl}...`);
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(1200, 1800);

    await assertStudioAuthenticated(page);
    await dismissPopups(page);
    await humanDelay(250, 450);
    await assertStudioAuthenticated(page);
  } else {
    // Reset sesi sebelumnya agar tiap job bersih dan tidak tercampur lagu lama
    const newSessionBtn = page.locator('button[aria-label="New session"], button[data-test-clear="outside"]').first();
    const canReset = await newSessionBtn.isVisible({ timeout: 1500 }).catch(() => false)
      && !(await newSessionBtn.isDisabled().catch(() => true));

    if (canReset) {
      console.log('[MusicEngine] Mereset ke sesi musik baru ("New session")...');
      await newSessionBtn.click({ force: true }).catch(() => {});
      await humanDelay(600, 1000);
    } else {
      console.log('[MusicEngine] Memuat ulang halaman musik untuk sesi bersih...');
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await humanDelay(1000, 1500);
    }

    await assertStudioAuthenticated(page);
    await dismissPopups(page);
  }

  onProgress({
    stage: 'configuring',
    progress: 20,
    message: 'Menyiapkan editor prompt Lyria 3.5...'
  });

  await ensureMusicTextEditorOpen(page);
  return page;
}

module.exports = {
  DEFAULT_MUSIC_MODEL,
  MUSIC_BASE_URL,
  SUPPORTED_MODELS,
  getMusicStudioUrl,
  buildMusicPrompt,
  ensureMusicTextEditorOpen,
  prepareMusicStudioPage
};
