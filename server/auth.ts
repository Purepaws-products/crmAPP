// Shared-password gate. When APP_PASSWORD is set, every API route except /health and /auth/*
// requires a signed session cookie. This is deliberately simple (one password for the team);
// replace with per-user accounts when the team grows.
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const COOKIE = 'crm_session';
const SESSION_DAYS = 30;

export interface AuthConfig {
  password?: string;
  secret: string;
}

export function authConfigFromEnv(): AuthConfig {
  const password = process.env.APP_PASSWORD || undefined;
  // SESSION_SECRET signs cookies. Falling back to a hash of the password keeps sessions valid across
  // restarts while still invalidating them whenever the password changes.
  const secret =
    process.env.SESSION_SECRET ||
    crypto.createHash('sha256').update(`crm-session:${password ?? crypto.randomUUID()}`).digest('hex');
  return { password, secret };
}

const sign = (payload: string, secret: string) =>
  crypto.createHmac('sha256', secret).update(payload).digest('base64url');

function makeToken(secret: string) {
  const payload = String(Date.now() + SESSION_DAYS * 86_400_000);
  return `${payload}.${sign(payload, secret)}`;
}

function verifyToken(token: string | undefined, secret: string) {
  if (!token) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const expected = sign(payload, secret);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  return Number(payload) > Date.now();
}

function readCookie(req: Request, name: string) {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

function passwordMatches(given: string, expected: string) {
  // Compare fixed-length digests so the comparison time doesn't leak the password length.
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// Basic brute-force protection: 10 failed attempts per IP per 15 minutes.
const failures = new Map<string, { count: number; resetAt: number }>();
function tooManyAttempts(ip: string) {
  const f = failures.get(ip);
  return !!f && f.resetAt > Date.now() && f.count >= 10;
}
function recordFailure(ip: string) {
  const now = Date.now();
  const f = failures.get(ip);
  if (!f || f.resetAt < now) failures.set(ip, { count: 1, resetAt: now + 15 * 60_000 });
  else f.count++;
}

export function isAuthenticated(req: Request, cfg: AuthConfig) {
  return !cfg.password || verifyToken(readCookie(req, COOKIE), cfg.secret);
}

export function authRoutes(cfg: AuthConfig) {
  return {
    me: (req: Request, res: Response) => {
      res.json({ required: !!cfg.password, authenticated: isAuthenticated(req, cfg) });
    },
    login: (req: Request, res: Response) => {
      if (!cfg.password) {
        res.json({ authenticated: true });
        return;
      }
      const ip = req.ip ?? 'unknown';
      if (tooManyAttempts(ip)) {
        res.status(429).json({ error: 'Too many attempts. Wait 15 minutes, then try again.' });
        return;
      }
      const given = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!passwordMatches(given, cfg.password)) {
        recordFailure(ip);
        res.status(401).json({ error: 'That password is incorrect.' });
        return;
      }
      failures.delete(ip);
      res.cookie(COOKIE, makeToken(cfg.secret), {
        httpOnly: true,
        secure: req.secure, // HTTPS in production (trust proxy is set), plain HTTP locally
        sameSite: 'lax',
        maxAge: SESSION_DAYS * 86_400_000,
        path: '/',
      });
      res.json({ authenticated: true });
    },
    logout: (_req: Request, res: Response) => {
      res.clearCookie(COOKIE, { path: '/' });
      res.json({ authenticated: false });
    },
  };
}

/** Blocks unauthenticated requests when a password is configured. */
export function requireAuth(cfg: AuthConfig) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (isAuthenticated(req, cfg)) return next();
    res.status(401).json({ error: 'Sign in to continue.' });
  };
}
