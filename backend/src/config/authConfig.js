require("dotenv").config();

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
