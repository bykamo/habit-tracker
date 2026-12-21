import type { VercelRequest, VercelResponse } from '@vercel/node';
import * as crypto from 'crypto';

const ALLOWED_ORIGINS: ReadonlyArray<string> = [
  'https://app.habitku.web.id',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

const MAX_INIT_DATA_LENGTH = 8192;
const MAX_AUTH_AGE_SECONDS = 3600;
const MAX_FUTURE_SKEW_SECONDS = 60;
const HEX_64_REGEX = /^[0-9a-f]{64}$/i;
const DIGITS_ONLY_REGEX = /^\d+$/;

const RATE_LIMIT_MAX_REQUESTS = 30;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_ENTRIES = 10000;

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
}

interface TelegramUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
}

// Rate limit in-memory per IP: bersifat best-effort di serverless.
// State hanya berlaku selama satu instance hangat dan tidak dibagikan antar instance/cold start.
// Untuk proteksi produksi penuh, tambahkan rate limiting di edge/WAF.
const rateLimitStore = new Map<string, RateLimitEntry>();
let lastRateLimitCleanup = 0;

function cleanupRateLimitStore(now: number): void {
  if (now - lastRateLimitCleanup < 60_000 && rateLimitStore.size < 500) {
    return;
  }
  lastRateLimitCleanup = now;
  for (const [key, entry] of rateLimitStore) {
    if (entry.resetAt <= now) {
      rateLimitStore.delete(key);
    }
  }
}

function checkRateLimit(ip: string, now: number = Date.now()): { allowed: boolean; retryAfterSec: number } {
  cleanupRateLimitStore(now);

  const existing = rateLimitStore.get(ip);
  if (!existing || existing.resetAt <= now) {
    if (!existing && rateLimitStore.size >= RATE_LIMIT_MAX_ENTRIES) {
      const oldestKey = rateLimitStore.keys().next().value;
      if (oldestKey !== undefined) {
        rateLimitStore.delete(oldestKey);
      }
    }
    rateLimitStore.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (existing.count >= RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

function getClientIp(req: VercelRequest): string {
  const forwarded = req.headers['x-forwarded-for'];
  const rawForwarded = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof rawForwarded === 'string' && rawForwarded.trim().length > 0) {
    return rawForwarded.split(',')[0].trim().slice(0, 128) || 'unknown';
  }
  const remoteAddress = req.socket?.remoteAddress;
  if (typeof remoteAddress === 'string' && remoteAddress.trim().length > 0) {
    return remoteAddress.trim().slice(0, 128);
  }
  return 'unknown';
}

function isServiceAccount(value: unknown): value is ServiceAccount {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.client_email === 'string' &&
    candidate.client_email.length > 0 &&
    typeof candidate.private_key === 'string' &&
    candidate.private_key.length > 0
  );
}

/**
 * Membuat Firebase Custom Token murni menggunakan crypto Node.js & Google OAuth REST API
 * (Bebas dari masalah konflik modul CommonJS/ESM jose/jwks-rsa di Vercel Serverless)
 */
function createCustomTokenDirect(
  uid: string,
  serviceAccount: ServiceAccount,
  claims: Record<string, unknown> = {},
): string {
  const header = {
    alg: 'RS256',
    typ: 'JWT',
  };

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: serviceAccount.client_email,
    sub: serviceAccount.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now,
    exp: now + 3600, // berlaku 1 jam
    uid: uid,
    claims: claims,
  };

  const base64UrlEncode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj))
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

  const unsignedToken = `${base64UrlEncode(header)}.${base64UrlEncode(payload)}`;

  const privateKey = serviceAccount.private_key.replace(/\\n/g, '\n');
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(unsignedToken);
  sign.end();

  const signature = sign
    .sign(privateKey, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  return `${unsignedToken}.${signature}`;
}

/**
 * Validasi cryptographic Telegram initData
 */
function verifyTelegramInitData(
  initDataStr: string,
  botToken: string,
): { isValid: boolean; user?: TelegramUser } {
  try {
    if (!initDataStr || initDataStr.length > MAX_INIT_DATA_LENGTH) {
      return { isValid: false };
    }

    const urlParams = new URLSearchParams(initDataStr);
    const hash = urlParams.get('hash');
    if (!hash || !HEX_64_REGEX.test(hash)) {
      return { isValid: false };
    }

    urlParams.delete('hash');

    const keys = Array.from(urlParams.keys()).sort();
    const dataCheckString = keys
      .map((k) => `${k}=${urlParams.get(k)}`)
      .join('\n');

    const secretKey = crypto
      .createHmac('sha256', 'WebAppData')
      .update(botToken)
      .digest();

    const calculatedHash = crypto
      .createHmac('sha256', secretKey)
      .update(dataCheckString)
      .digest('hex');

    const calculatedBuf = Buffer.from(calculatedHash, 'hex');
    const hashBuf = Buffer.from(hash, 'hex');
    if (calculatedBuf.length !== hashBuf.length) {
      return { isValid: false };
    }

    const isMatch = crypto.timingSafeEqual(calculatedBuf, hashBuf);
    if (!isMatch) return { isValid: false };

    const authDateStr = urlParams.get('auth_date');
    if (!authDateStr || !DIGITS_ONLY_REGEX.test(authDateStr)) {
      return { isValid: false };
    }

    const authDate = Number(authDateStr);
    if (!Number.isFinite(authDate) || !Number.isSafeInteger(authDate)) {
      return { isValid: false };
    }

    const now = Math.floor(Date.now() / 1000);
    if (authDate > now + MAX_FUTURE_SKEW_SECONDS || now - authDate > MAX_AUTH_AGE_SECONDS) {
      return { isValid: false };
    }

    const userRaw = urlParams.get('user');
    if (!userRaw) return { isValid: false };

    const parsedUser: unknown = JSON.parse(userRaw);
    if (!parsedUser || typeof parsedUser !== 'object' || Array.isArray(parsedUser)) {
      return { isValid: false };
    }

    const candidate = parsedUser as Record<string, unknown>;
    if (
      typeof candidate.id !== 'number' ||
      !Number.isSafeInteger(candidate.id) ||
      candidate.id <= 0
    ) {
      return { isValid: false };
    }

    const user: TelegramUser = {
      id: candidate.id,
      first_name: typeof candidate.first_name === 'string' ? candidate.first_name : undefined,
      last_name: typeof candidate.last_name === 'string' ? candidate.last_name : undefined,
      username: typeof candidate.username === 'string' ? candidate.username : undefined,
      photo_url: typeof candidate.photo_url === 'string' ? candidate.photo_url : undefined,
    };

    return { isValid: true, user };
  } catch (err: unknown) {
    console.error('Error verifying initData:', err);
    return { isValid: false };
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const originHeader = req.headers.origin;
  const origin = typeof originHeader === 'string' ? originHeader : undefined;
  const isAllowedOrigin = origin !== undefined && ALLOWED_ORIGINS.includes(origin);

  res.setHeader('Vary', 'Origin');
  if (isAllowedOrigin && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (origin && !isAllowedOrigin) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const clientIp = getClientIp(req);
  const rateLimit = checkRateLimit(clientIp);
  if (!rateLimit.allowed) {
    res.setHeader('Retry-After', String(rateLimit.retryAfterSec));
    return res.status(429).json({ error: 'Too many requests' });
  }

  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { initData?: unknown };
  const { initData } = body;
  if (!initData || typeof initData !== 'string') {
    return res.status(400).json({ error: 'Missing initData parameter' });
  }
  if (initData.length > MAX_INIT_DATA_LENGTH) {
    return res.status(413).json({ error: 'initData payload too large' });
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    console.error('TELEGRAM_BOT_TOKEN is not set in environment variables');
    return res.status(500).json({ error: 'Server configuration error' });
  }

  const serviceAccountKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (!serviceAccountKey) {
    console.error('FIREBASE_SERVICE_ACCOUNT_KEY is not set in environment variables');
    return res.status(500).json({ error: 'Firebase credentials missing' });
  }

  let serviceAccount: ServiceAccount;
  try {
    let cleaned = serviceAccountKey.trim();
    if (cleaned.startsWith("'") && cleaned.endsWith("'")) {
      cleaned = cleaned.slice(1, -1);
    }
    const parsed: unknown = JSON.parse(cleaned);
    if (!isServiceAccount(parsed)) {
      return res.status(500).json({ error: 'Invalid Firebase credentials format' });
    }
    serviceAccount = parsed;
  } catch (parseErr: unknown) {
    console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT_KEY:', parseErr);
    return res.status(500).json({ error: 'Invalid Firebase credentials format' });
  }

  const { isValid, user } = verifyTelegramInitData(initData, botToken);
  if (!isValid || !user) {
    return res.status(401).json({ error: 'Invalid or expired Telegram initData' });
  }

  const telegramUid = `telegram:${user.id}`;
  const displayName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || 'Telegram User';

  try {
    // Generate Custom Token murni dengan RSA-SHA256 bawaan Node.js
    const customToken = createCustomTokenDirect(telegramUid, serviceAccount, {
      telegram: true,
      telegramId: String(user.id),
      username: user.username || null,
      displayName,
      photoURL: user.photo_url || null,
    });

    return res.status(200).json({
      customToken,
      user: {
        id: user.id,
        username: user.username,
        displayName,
        photoURL: user.photo_url || null,
      },
    });
  } catch (err: unknown) {
    console.error('Failed to create Firebase custom token in Vercel:', err);
    return res.status(500).json({ error: 'Failed to generate authentication token' });
  }
}
