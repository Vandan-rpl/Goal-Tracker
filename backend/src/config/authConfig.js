require("dotenv").config();

/**
 * ============================================================
 * Login session settings (access token + refresh token)
 *
 * Access token: a JWT sent as "Authorization: Bearer ...", kept only in the
 * browser's memory. Short-lived.
 * Refresh token: a long random value (not a JWT) sent only as an httpOnly
 * cookie limited to the auth routes. Each use extends it for another
 * REFRESH_TOKEN_EXPIRES_DAYS, so a session stays open as long as it is used
 * at least once in that many days. Only its SHA-256
 * hash is stored (dbo.RefreshTokens, all dates UTC).
 *
 * Backend .env (all optional, defaults shown):
 *   ACCESS_TOKEN_EXPIRES_IN=15m                (jsonwebtoken format: 15m, 900s ...)
 *   REFRESH_TOKEN_EXPIRES_DAYS=30
 *   REFRESH_COOKIE_NAME=gati_rt
 *   REFRESH_COOKIE_PATH=/api/v1/auth           must match the path the BROWSER uses for the auth routes
 *   REFRESH_TOKEN_CLEANUP_DAYS=7               delete tokens this many days after they expired
 *   REFRESH_TOKEN_CLEANUP_CRON=30 2 * * *
 *   REFRESH_TOKEN_CLEANUP_TZ=Asia/Kolkata
 * The cookie is Secure (HTTPS only) unless NODE_ENV=development.
 * ============================================================
 */

const positiveNumber = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
};

const isDevelopment = process.env.NODE_ENV === "development";

const refreshTokenDays = Math.floor(positiveNumber(process.env.REFRESH_TOKEN_EXPIRES_DAYS, 30)) || 30;

module.exports = {
    JWT_SECRET: process.env.JWT_SECRET || "default_jwt_secret",
    ACCESS_TOKEN_EXPIRES_IN: process.env.ACCESS_TOKEN_EXPIRES_IN || "15m",

    REFRESH_TOKEN_DAYS: refreshTokenDays,

    REFRESH_COOKIE_NAME: process.env.REFRESH_COOKIE_NAME || "gati_rt",
    REFRESH_COOKIE_PATH: process.env.REFRESH_COOKIE_PATH || "/api/v1/auth",
    REFRESH_COOKIE_SECURE: !isDevelopment,

    REFRESH_TOKEN_CLEANUP_DAYS: Math.floor(positiveNumber(process.env.REFRESH_TOKEN_CLEANUP_DAYS, 7)) || 7,
    REFRESH_TOKEN_CLEANUP_CRON: process.env.REFRESH_TOKEN_CLEANUP_CRON || "30 2 * * *",
    REFRESH_TOKEN_CLEANUP_TZ: process.env.REFRESH_TOKEN_CLEANUP_TZ || "Asia/Kolkata",
};
