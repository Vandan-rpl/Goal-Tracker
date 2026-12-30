const crypto = require("crypto");
const { poolPromise, sql } = require("../config/db");
const refreshTokenModel = require("../models/refreshTokenModel");
const { REFRESH_TOKEN_DAYS } = require("../config/authConfig");

const { RevokedReason } = refreshTokenModel;

/**
 * ============================================================
 * Login sessions (refresh tokens)
 *
 * login        startSession: new SessionID + refresh token
 * refresh      refreshSession: the same token stays valid for another
 *              REFRESH_TOKEN_DAYS. It is not replaced, so several tabs,
 *              quick reloads or a lost response can't end the session.
 * logout       endSession: the session's tokens are revoked
 * password / deactivation   revokeAllUserSessions: every device
 * ============================================================
 */

// 32 random bytes as base64url: 43 characters.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const newRawToken = () => crypto.randomBytes(32).toString("base64url");

const hashToken = (rawToken) => crypto.createHash("sha256").update(rawToken).digest("hex");

const isTokenFormat = (rawToken) => typeof rawToken === "string" && TOKEN_PATTERN.test(rawToken);

/** The user's current details for a new access token; null if inactive or gone. */
const getActiveUser = async (db, userId) => {
    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .query(`
            SELECT UserID, Username, FirstName, LastName, Email, Role, Grade, DefaultPasswordFlag
            FROM dbo.Users
            WHERE UserID = @UserID AND IsActive = 1
        `);
    return result.recordset[0] || null;
};

const issueToken = async (db, userId, sessionId) => {
    const refreshToken = newRawToken();
    await refreshTokenModel.insertToken(db, {
        userId,
        sessionId,
        tokenHash: hashToken(refreshToken),
        days: REFRESH_TOKEN_DAYS,
    });
    return refreshToken;
};

/**
 * New session (one per login / device). `db` may be a transaction, so a
 * session can be started in the same transaction as a password change.
 * Returns the raw refresh token for the cookie.
 */
const startSession = async (userId, db = null) => {
    const conn = db || (await poolPromise);
    return issueToken(conn, userId, crypto.randomUUID());
};

/**
 * Extends the session of a valid refresh token.
 * Returns { ok: true, user } or { ok: false } (token missing, unknown,
 * expired or revoked, or the user is inactive).
 */
const refreshSession = async (rawToken) => {
    if (!isTokenFormat(rawToken)) return { ok: false };

    const pool = await poolPromise;
    const row = await refreshTokenModel.extendToken(pool, hashToken(rawToken), REFRESH_TOKEN_DAYS);
    if (!row) return { ok: false };

    const user = await getActiveUser(pool, row.UserID);
    if (!user) {
        await refreshTokenModel.revokeSession(pool, row.SessionID, RevokedReason.DEACTIVATED);
        return { ok: false };
    }

    return { ok: true, user };
};

/** Logout: revokes every token of the cookie's session. No-op for an unknown token. */
const endSession = async (rawToken) => {
    if (!isTokenFormat(rawToken)) return;

    const pool = await poolPromise;
    const row = await refreshTokenModel.getTokenByHash(pool, hashToken(rawToken));
    if (row) {
        await refreshTokenModel.revokeSession(pool, row.SessionID, RevokedReason.LOGOUT);
    }
};

/** Every session of the user on every device. `db`: pool or the caller's transaction. */
const revokeAllUserSessions = async (db, userId, reason) => {
    await refreshTokenModel.revokeAllForUser(db, userId, reason);
};

/** Every session of every inactive user (bulk deactivation). */
const revokeSessionsOfInactiveUsers = async (db) => refreshTokenModel.revokeAllForInactiveUsers(db);

module.exports = {
    RevokedReason,
    getActiveUser,
    startSession,
    refreshSession,
    endSession,
    revokeAllUserSessions,
    revokeSessionsOfInactiveUsers,
};
