const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium } = require('playwright-extra');
const stealthPlugin = require('puppeteer-extra-plugin-stealth');

// Enable stealth plugin
chromium.use(stealthPlugin());

/**
 * Locate the real Google Chrome executable.
 * Chrome asli wajib dipakai: Chromium bawaan Playwright tidak punya sandbox/entitlement
 * Google dan sering ditolak AI Studio. Urutan: CHROME_PATH dari env, lalu path per-OS.
 */
function findChromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    // Linux
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    // Windows
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    // macOS
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // path tidak valid untuk platform ini, lanjut
    }
  }
  return null;
}

/**
 * Sinkronisasi preferensi penempatan jendela Chrome di Default/Preferences
 * Agar posisi off-screen tidak tersimpan permanen saat pengguna ingin membuka browser secara normal
 */
function syncWindowPlacementPref(userDataDir, offscreen) {
  const prefsPath = path.join(userDataDir, 'Default', 'Preferences');
  try {
    if (!fs.existsSync(prefsPath)) return;
    const raw = fs.readFileSync(prefsPath, 'utf8');
    const prefs = JSON.parse(raw);
    if (!prefs.browser) prefs.browser = {};
    if (!prefs.browser.window_placement) prefs.browser.window_placement = {};

    if (!prefs.profile) prefs.profile = {};
    prefs.profile.exit_type = 'Normal';
    prefs.profile.exited_cleanly = true;

    if (!prefs.download) prefs.download = {};
    prefs.download.prompt_for_download = false;

    if (offscreen) {
      prefs.browser.window_placement.left = -10000;
      prefs.browser.window_placement.top = -10000;
      prefs.browser.window_placement.right = -8560;
      prefs.browser.window_placement.bottom = -9100;
      prefs.browser.window_placement.maximized = false;
    } else {
      if (
        typeof prefs.browser.window_placement.left === 'number' &&
        (prefs.browser.window_placement.left < 0 || prefs.browser.window_placement.top < 0)
      ) {
        prefs.browser.window_placement.left = 100;
        prefs.browser.window_placement.top = 50;
        prefs.browser.window_placement.right = 1540;
        prefs.browser.window_placement.bottom = 950;
        prefs.browser.window_placement.maximized = false;
      }
    }
    fs.writeFileSync(prefsPath, JSON.stringify(prefs));
  } catch {
    // Abaikan jika preferensi belum ada
  }
}

/**
 * Bersihkan stale Chrome SingletonLock/SingletonCookie/SingletonSocket jika PID pemiliknya sudah mati.
 * Mencegah Chrome gagal/hang saat diluncurkan kembali setelah crash, reboot, atau SIGKILL.
 */
function cleanStaleChromeLocks(userDataDir) {
  const lockPath = path.join(userDataDir, 'SingletonLock');
  let isStale = false;

  try {
    const stat = fs.lstatSync(lockPath);
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(lockPath);
      const match = target.match(/^(.*)-(\d+)$/);
      if (!match) {
        isStale = true;
      } else {
        const [, lockHost, pidStr] = match;
        const pid = Number(pidStr);
        if (lockHost !== os.hostname()) {
          isStale = true;
        } else {
          try {
            process.kill(pid, 0);
            // Proses masih hidup, jangan hapus lock
            return false;
          } catch (err) {
            if (err && err.code === 'ESRCH') {
              isStale = true;
            } else {
              // EPERM berarti proses masih hidup milik user lain
              return false;
            }
          }
        }
      }
    } else {
      isStale = true;
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      // Tidak ada SingletonLock; bersihkan SingletonSocket/SingletonCookie yatim bila ada
      let cleanedOrphan = false;
      for (const name of ['SingletonCookie', 'SingletonSocket']) {
        const p = path.join(userDataDir, name);
        try {
          fs.lstatSync(p);
          fs.unlinkSync(p);
          cleanedOrphan = true;
        } catch {
          // tidak ada
        }
      }
      return cleanedOrphan;
    }
    return false;
  }

  if (!isStale) return false;

  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    const p = path.join(userDataDir, name);
    try {
      fs.unlinkSync(p);
    } catch {
      // abaikan bila sudah tidak ada
    }
  }
  console.log(`[StealthBrowser] Stale Chrome lock dibersihkan dari ${userDataDir}`);
  return true;
}

/**
 * Launch Stealth Chrome with persistent context or standard context
 */
async function launchStealthChrome(options = {}) {
  const {
    userDataDir = path.resolve(__dirname, '..', 'profiles', 'default'),
    headless = false,
    offscreen = true,
    viewport = null,
    muteAudio = true,
    extraArgs = []
  } = options;

  const chromePath = findChromePath();
  if (!chromePath) {
    // Jangan diam-diam jatuh ke Chromium: AI Studio menolak, dan log jadi menyesatkan.
    // Pasang Google Chrome asli atau set CHROME_PATH di .env.
    throw new Error(
      'Google Chrome asli tidak ditemukan. Set CHROME_PATH di .env (mis. /opt/google/chrome/chrome) ' +
        'atau pasang Chrome. Chromium bawaan Playwright sengaja tidak dipakai.'
    );
  }

  // Ensure user data directory exists
  if (!fs.existsSync(userDataDir)) {
    fs.mkdirSync(userDataDir, { recursive: true });
  }

  // Bersihkan stale SingletonLock sisa crash/reboot sebelum Chrome dibuka
  cleanStaleChromeLocks(userDataDir);

  // Sinkronkan preferensi window placement sebelum Chrome dibuka
  syncWindowPlacementPref(userDataDir, offscreen);

  const defaultArgs = [
    '--disable-blink-features=AutomationControlled',
    '--disable-infobars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    ...(muteAudio ? ['--mute-audio'] : []),
    ...(offscreen && !headless
      ? ['--window-position=-10000,-10000', '--window-size=1440,900']
      : ['--start-maximized']),
    ...extraArgs
  ];

  const launchOptions = {
    headless,
    viewport,
    acceptDownloads: true,
    downloadsPath: options.downloadsPath || path.resolve(__dirname, '..', 'downloads'),
    ignoreDefaultArgs: ['--enable-automation'],
    args: defaultArgs
  };

  // Chrome asli wajib; tidak ada fallback ke Chromium (dijaga oleh throw di atas).
  launchOptions.executablePath = chromePath;

  // Launch persistent context so logins, cookies & anti-bot trust persist
  const context = await chromium.launchPersistentContext(userDataDir, launchOptions);

  // Additional anti-detection init script
  await context.addInitScript(() => {
    // 1. Mask navigator.webdriver
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined,
      configurable: true
    });

    // 2. Ensure window.chrome exists
    if (!window.chrome) {
      window.chrome = {};
    }
    if (!window.chrome.runtime) {
      window.chrome.runtime = {
        OnInstalledReason: {
          CHROME_UPDATE: 'chrome_update',
          INSTALL: 'install',
          SHARED_MODULE_UPDATE: 'shared_module_update',
          UPDATE: 'update'
        },
        OnRestartRequiredReason: {
          APP_UPDATE: 'app_update',
          OS_UPDATE: 'os_update',
          PERIODIC: 'periodic'
        },
        PlatformArch: {
          ARM: 'arm',
          ARM64: 'arm64',
          MIPS: 'mips',
          MIPS64: 'mips64',
          X86_32: 'x86-32',
          X86_64: 'x86-64'
        },
        PlatformNaclArch: {
          ARM: 'arm',
          MIPS: 'mips',
          MIPS64: 'mips64',
          X86_32: 'x86-32',
          X86_64: 'x86-64'
        },
        PlatformOs: {
          ANDROID: 'android',
          CROS: 'cros',
          LINUX: 'linux',
          MAC: 'mac',
          OPENBSD: 'openbsd',
          WIN: 'win'
        },
        RequestUpdateCheckStatus: {
          NO_UPDATE: 'no_update',
          THROTTLED: 'throttled',
          UPDATE_AVAILABLE: 'update_available'
        }
      };
    }

    // 3. Realistic permissions query
    const originalQuery = window.navigator.permissions?.query;
    if (originalQuery) {
      window.navigator.permissions.query = (parameters) =>
        parameters.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission })
          : originalQuery(parameters);
    }

    // 4. Realistic languages and plugins
    Object.defineProperty(navigator, 'languages', {
      get: () => ['id-ID', 'id', 'en-US', 'en'],
      configurable: true
    });
  });

  return { context, chromePath };
}

module.exports = {
  launchStealthChrome,
  findChromePath,
  cleanStaleChromeLocks,
  // Alias lama: dipakai server.js, cli.js, login.js, test/. Dipertahankan agar tidak perlu
  // menyentuh semua pemanggil sekaligus.
  findWindowsChromePath: findChromePath
};
