const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Simple .env parser to avoid requiring external dotenv package if not installed
function loadEnv() {
  const envPath = path.resolve(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
        const [key, ...vals] = trimmed.split('=');
        const k = key.trim();
        const v = vals.join('=').trim().replace(/^["']|["']$/g, '');
        if (!process.env[k]) {
          process.env[k] = v;
        }
      }
    }
  }
}

loadEnv();

const DEFAULT_API_KEY = process.env.API_KEY || process.env.AISTUDION_API_KEY || process.env.AISTUDIO_API_KEY || process.env.AUSTUDIO_API_KEY || '';

function getExpectedApiKey() {
  return process.env.API_KEY || process.env.AISTUDION_API_KEY || process.env.AISTUDIO_API_KEY || process.env.AUSTUDIO_API_KEY || DEFAULT_API_KEY || '';
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function extractClientApiKey(req) {
  if (req.headers && req.headers['x-api-key']) {
    return String(req.headers['x-api-key']);
  }
  if (req.headers && req.headers.authorization) {
    const parts = String(req.headers.authorization).split(' ');
    if (parts.length === 2 && (parts[0].toLowerCase() === 'bearer' || parts[0].toLowerCase() === 'apikey')) {
      return parts[1];
    }
    return String(req.headers.authorization);
  }
  if (req.query && req.query.key) return String(req.query.key);
  if (req.query && req.query.api_key) return String(req.query.api_key);
  if (req.url && req.url.includes('?')) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      const qk = parsed.searchParams.get('key') || parsed.searchParams.get('api_key');
      if (qk) return qk;
    } catch {}
  }
  return null;
}

function isValidApiKey(req) {
  const expectedKey = getExpectedApiKey();
  if (!expectedKey) return false;
  const clientKey = extractClientApiKey(req);
  if (!clientKey) return false;
  return safeEqual(clientKey, expectedKey);
}

/**
 * Middleware to protect API routes with API Key (constant-time, fail-closed)
 */
function apiKeyAuth(req, res, next) {
  const expectedKey = getExpectedApiKey();
  if (!expectedKey) {
    return res.status(500).json({
      success: false,
      error: 'Server Misconfigured: API_KEY belum diisi di .env.'
    });
  }

  const clientKey = extractClientApiKey(req);

  if (!clientKey) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Missing API Key.',
      message: 'Sertakan API Key via header "x-api-key", "Authorization: Bearer <KEY>", atau query "?key=<KEY>" / "?api_key=<KEY>".'
    });
  }

  if (!safeEqual(clientKey, expectedKey)) {
    return res.status(403).json({
      success: false,
      error: 'Forbidden: Invalid API Key.',
      message: 'API Key yang Anda berikan tidak cocok. Periksa konfigurasi di file .env atau hubungi admin.'
    });
  }

  next();
}

module.exports = {
  loadEnv,
  apiKeyAuth,
  isValidApiKey,
  extractClientApiKey,
  DEFAULT_API_KEY
};
