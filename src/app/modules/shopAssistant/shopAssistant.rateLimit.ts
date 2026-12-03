/**
 * In-memory rate limits for the public shop assistant, to cap AI cost.
 *
 * Kept in process memory (the server runs as one long-lived process), so the
 * counters reset on restart. `app.set("trust proxy", 1)` in app.ts makes
 * req.ip the real client address behind the reverse proxy.
 */

import { NextFunction, Request, Response } from "express";
import httpStatus from "http-status-codes";
import AppError from "../../errorHelpers/appError";

/** Messages one visitor (IP) may send per window. */
const PER_IP_LIMIT = 20;
const PER_IP_WINDOW_MS = 10 * 60 * 1000;
/** Messages the whole site may send per day (server time). */
const DAILY_LIMIT = Number(process.env.SHOP_ASSISTANT_DAILY_LIMIT) || 3000;

const hitsByIp = new Map<string, number[]>();
let day = new Date().toDateString();
let dailyCount = 0;

function pruneOld(now: number) {
  for (const [ip, hits] of hitsByIp) {
    const recent = hits.filter((t) => now - t < PER_IP_WINDOW_MS);
    if (recent.length) hitsByIp.set(ip, recent);
    else hitsByIp.delete(ip);
  }
}

export const shopAssistantRateLimit = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  const now = Date.now();

  const today = new Date(now).toDateString();
  if (today !== day) {
    day = today;
    dailyCount = 0;
  }
  if (dailyCount >= DAILY_LIMIT) {
    return next(
      new AppError(
        httpStatus.TOO_MANY_REQUESTS,
        "The shop assistant is busy right now. Please try again later.",
      ),
    );
  }

  if (hitsByIp.size > 10000) pruneOld(now);

  const ip = req.ip || "unknown";
  const recent = (hitsByIp.get(ip) ?? []).filter(
    (t) => now - t < PER_IP_WINDOW_MS,
  );
  if (recent.length >= PER_IP_LIMIT) {
    hitsByIp.set(ip, recent);
    return next(
      new AppError(
        httpStatus.TOO_MANY_REQUESTS,
        "You have sent a lot of messages. Please wait a few minutes and try again.",
      ),
    );
  }

  recent.push(now);
  hitsByIp.set(ip, recent);
  dailyCount += 1;
  next();
};
