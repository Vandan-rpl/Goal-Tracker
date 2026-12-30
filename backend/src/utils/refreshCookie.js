const {
    REFRESH_COOKIE_NAME,
    REFRESH_COOKIE_PATH,
    REFRESH_COOKIE_SECURE,
    REFRESH_TOKEN_DAYS,
} = require("../config/authConfig");

/**
 * The refresh token cookie: httpOnly (JavaScript can't read it), Secure
 * (HTTPS only, except NODE_ENV=development), SameSite=Strict, and sent by the
 * browser only to the auth routes (REFRESH_COOKIE_PATH).
 */
const cookieOptions = () => ({
    httpOnly: true,
    secure: REFRESH_COOKIE_SECURE,
    sameSite: "strict",
    path: REFRESH_COOKIE_PATH,
});

const setRefreshCookie = (res, refreshToken) => {
    res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
        ...cookieOptions(),
        maxAge: REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000,
    });
};

const clearRefreshCookie = (res) => {
    res.clearCookie(REFRESH_COOKIE_NAME, cookieOptions());
};

// Reads the cookie straight from the Cookie header (no cookie-parser needed).
const readRefreshCookie = (req) => {
    const header = req.headers?.cookie;
    if (!header) return null;

    for (const part of header.split(";")) {
        const index = part.indexOf("=");
        if (index === -1) continue;
        if (part.slice(0, index).trim() !== REFRESH_COOKIE_NAME) continue;

        const value = part.slice(index + 1).trim();
        try {
            return decodeURIComponent(value) || null;
        } catch {
            return null;
        }
    }
    return null;
};

module.exports = { setRefreshCookie, clearRefreshCookie, readRefreshCookie };
