import { onRequest } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";
import * as crypto from "crypto";

if (!admin.apps.length) {
  admin.initializeApp();
}

const ALLOWED_ORIGINS: string[] = [
  "https://app.habitku.web.id",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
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

interface TelegramUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
}

// Rate limit in-memory per IP: bersifat best-effort di serverless.
// State hanya berlaku selama satu instance hangat dan tidak dibagikan antar instance/cold start.
// Untuk proteksi produksi penuh, tambahkan rate limiting di Cloud Armor / edge.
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

function getClientIp(req: { ip?: string; headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }): string {
  if (typeof req.ip === "string" && req.ip.trim().length > 0) {
    return req.ip.trim().slice(0, 128);
  }
  const forwarded = req.headers["x-forwarded-for"];
  const rawForwarded = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof rawForwarded === "string" && rawForwarded.trim().length > 0) {
    return rawForwarded.split(",")[0].trim().slice(0, 128) || "unknown";
  }
  const remoteAddress = req.socket?.remoteAddress;
  if (typeof remoteAddress === "string" && remoteAddress.trim().length > 0) {
    return remoteAddress.trim().slice(0, 128);
  }
  return "unknown";
}

function getAuthErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Validates Telegram initData according to Telegram Mini Apps specifications.
 * Uses HMAC-SHA-256 with the secret key derived from bot token and "WebAppData".
 */
function verifyTelegramInitData(
  initDataStr: string,
  botToken: string
): { isValid: boolean; user?: TelegramUser } {
  try {
    if (!initDataStr || initDataStr.length > MAX_INIT_DATA_LENGTH) {
      return { isValid: false };
    }

    const urlParams = new URLSearchParams(initDataStr);
    const hash = urlParams.get("hash");
    if (!hash || !HEX_64_REGEX.test(hash)) {
      return { isValid: false };
    }

    urlParams.delete("hash");

    // Sort parameters alphabetically in format key=<value> with newline delimiter
    const keys = Array.from(urlParams.keys()).sort();
    const dataCheckString = keys
      .map((k) => `${k}=${urlParams.get(k)}`)
      .join("\n");

    // Secret key = HMAC-SHA-256(botToken, "WebAppData")
    const secretKey = crypto
      .createHmac("sha256", "WebAppData")
      .update(botToken)
      .digest();

    // Calculated hash = hex(HMAC-SHA-256(dataCheckString, secretKey))
    const calculatedHash = crypto
      .createHmac("sha256", secretKey)
      .update(dataCheckString)
      .digest("hex");

    const calculatedBuf = Buffer.from(calculatedHash, "hex");
    const hashBuf = Buffer.from(hash, "hex");
    if (calculatedBuf.length !== hashBuf.length) {
      return { isValid: false };
    }

    const isMatch = crypto.timingSafeEqual(calculatedBuf, hashBuf);
    if (!isMatch) return { isValid: false };

    // Require auth_date, digits only, finite/safe integer, <= 60s future skew, <= 3600s old
    const authDateStr = urlParams.get("auth_date");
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

    const userRaw = urlParams.get("user");
    if (!userRaw) return { isValid: false };

    const parsedUser: unknown = JSON.parse(userRaw);
    if (!parsedUser || typeof parsedUser !== "object" || Array.isArray(parsedUser)) {
      return { isValid: false };
    }

    const candidate = parsedUser as Record<string, unknown>;
    if (
      typeof candidate.id !== "number" ||
      !Number.isSafeInteger(candidate.id) ||
      candidate.id <= 0
    ) {
      return { isValid: false };
    }

    const user: TelegramUser = {
      id: candidate.id,
      first_name: typeof candidate.first_name === "string" ? candidate.first_name : undefined,
      last_name: typeof candidate.last_name === "string" ? candidate.last_name : undefined,
      username: typeof candidate.username === "string" ? candidate.username : undefined,
      photo_url: typeof candidate.photo_url === "string" ? candidate.photo_url : undefined,
    };

    return { isValid: true, user };
  } catch (err: unknown) {
    console.error("Error verifying initData:", err);
    return { isValid: false };
  }
}

export const telegramAuth = onRequest(
  {
    cors: ALLOWED_ORIGINS,
    maxInstances: 5,
    secrets: ["TELEGRAM_BOT_TOKEN"],
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: "Method not allowed" });
      return;
    }

    const clientIp = getClientIp(req);
    const rateLimit = checkRateLimit(clientIp);
    if (!rateLimit.allowed) {
      res.setHeader("Retry-After", String(rateLimit.retryAfterSec));
      res.status(429).json({ error: "Too many requests" });
      return;
    }

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as { initData?: unknown };
    const { initData } = body;
    if (!initData || typeof initData !== "string") {
      res.status(400).json({ error: "Missing initData parameter" });
      return;
    }
    if (initData.length > MAX_INIT_DATA_LENGTH) {
      res.status(413).json({ error: "initData payload too large" });
      return;
    }

    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      console.error("TELEGRAM_BOT_TOKEN secret is not set in environment");
      res.status(500).json({ error: "Server configuration error" });
      return;
    }

    const { isValid, user } = verifyTelegramInitData(initData, botToken);
    if (!isValid || !user) {
      res.status(401).json({ error: "Invalid or expired Telegram initData" });
      return;
    }

    const telegramUid = `telegram:${user.id}`;
    const displayName = [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || "Telegram User";

    try {
      // Upsert Firebase User
      try {
        await admin.auth().getUser(telegramUid);
        await admin.auth().updateUser(telegramUid, {
          displayName,
          photoURL: user.photo_url || undefined,
        });
      } catch (authErr: unknown) {
        if (getAuthErrorCode(authErr) === "auth/user-not-found") {
          await admin.auth().createUser({
            uid: telegramUid,
            displayName,
            photoURL: user.photo_url || undefined,
          });
        } else {
          throw authErr;
        }
      }

      // Generate Custom Token with custom claims
      const customToken = await admin.auth().createCustomToken(telegramUid, {
        telegram: true,
        telegramId: String(user.id),
        username: user.username || null,
      });

      res.status(200).json({
        customToken,
        user: {
          id: user.id,
          username: user.username,
          displayName,
          photoURL: user.photo_url || null,
        },
      });
    } catch (err: unknown) {
      console.error("Failed to create Firebase custom token:", err);
      res.status(500).json({ error: "Failed to generate authentication token" });
    }
  }
);
