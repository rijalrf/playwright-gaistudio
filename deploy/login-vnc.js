/**
 * Helper login Google AI Studio lewat VNC / X11.
 * Membuka Chrome asli dengan profil persisten `profiles/default`, menunggu login
 * hingga masuk ke halaman Google AI Studio TTS, lalu menyimpan storage state.
 *
 * Pemakaian:
 *   systemctl --user stop aistudio-tts.service
 *   DISPLAY=:98 node deploy/login-vnc.js
 *   systemctl --user start aistudio-tts.service
 */
'use strict';

const path = require('path');
const fs = require('fs');
const { launchStealthChrome } = require('../src/stealth-browser');

const ROOT = path.resolve(__dirname, '..');
const PROFILES_DIR = path.join(ROOT, 'profiles');
const USER_DATA_DIR = path.join(PROFILES_DIR, 'default');
const STATE_PATH = path.join(PROFILES_DIR, 'default_storage_state.json');
const LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Faistudio.google.com%2Fgenerate-speech%3Fmodel%3Dgemini-2.5-pro-preview-tts';

let contextRef = null;
let closing = false;

async function saveState(context) {
  await context.storageState({ path: STATE_PATH });
  const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  console.log(`[login-vnc] Storage state disimpan (${(state.cookies || []).length} cookies): ${STATE_PATH}`);
}

async function shutdown(reason) {
  if (closing) return;
  closing = true;
  console.log(`[login-vnc] Menutup browser (${reason})...`);
  if (contextRef) {
    await saveState(contextRef).catch((err) => {
      console.warn('[login-vnc] Gagal menyimpan storage state saat shutdown:', err.message);
    });
    await contextRef.close().catch(() => {});
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

async function main() {
  const { context, chromePath } = await launchStealthChrome({
    headless: false,
    offscreen: false,
    userDataDir: USER_DATA_DIR,
    extraArgs: ['--window-size=1280,960', '--window-position=0,0'],
  });
  contextRef = context;
  console.log('[login-vnc] Chrome:', chromePath);
  console.log('[login-vnc] Profile:', USER_DATA_DIR);

  const page = context.pages()[0] || (await context.newPage());
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  console.log('[login-vnc] Silakan login di jendela VNC. URL awal:', page.url());

  context.on('close', () => {
    console.log('[login-vnc] Browser ditutup oleh pengguna.');
    process.exit(0);
  });

  let lastUrl = '';
  let savedOnStudio = false;
  while (!closing) {
    await new Promise((r) => setTimeout(r, 3000));
    if (page.isClosed()) break;
    const url = page.url();
    if (url !== lastUrl) {
      console.log('[login-vnc] URL:', url);
      lastUrl = url;
    }
    const loggedIn =
      url.startsWith('https://aistudio.google.com') &&
      !url.includes('/welcome') &&
      !url.includes('/onboarding') &&
      !url.includes('accounts.google.com');

    if (loggedIn && !savedOnStudio) {
      savedOnStudio = true;
      await new Promise((r) => setTimeout(r, 4000));
      await saveState(context).catch((err) => {
        console.warn('[login-vnc] Gagal menyimpan storage state:', err.message);
      });
      console.log('[login-vnc] Login AI Studio terdeteksi & tersimpan. Tutup jendela Chrome atau tekan Ctrl+C untuk selesai.');
    }
  }
}

main().catch((err) => {
  console.error('[login-vnc] ERROR:', err.message);
  process.exit(1);
});
