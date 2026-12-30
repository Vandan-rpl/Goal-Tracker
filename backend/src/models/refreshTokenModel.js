const { sql } = require("../config/db");

/**
 * ============================================================
 * dbo.RefreshTokens
 * One row (and one SessionID) per login / device; each refresh extends
 * ExpiresAt of the same row. Only the SHA-256 hash of a token is stored. Every date is UTC and is computed in
 * SQL with SYSUTCDATETIME(), so all checks use one clock.
 *
 * `db` is a pool or a transaction (anything with .request()).
 * ============================================================
 */

// Older rows may also say Rotated or Reuse (tokens used to be replaced on
// every refresh); like any revoked token they are simply refused.
const RevokedReason = Object.freeze({
    LOGOUT: "Logout",
    PASSWORD_CHANGE: "PasswordChange",
    PASSWORD_RESET: "PasswordReset",
    DEACTIVATED: "Deactivated",
});

const insertToken = async (db, { userId, sessionId, tokenHash, days }) => {
    await db.request()
        .input("UserID", sql.Int, userId)
        .input("SessionID", sql.UniqueIdentifier, sessionId)
        .input("TokenHash", sql.Char(64), tokenHash)
        .input("Days", sql.Int, days)
        .query(`
            INSERT INTO dbo.RefreshTokens (UserID, SessionID, TokenHash, ExpiresAt, CreatedDate)
            VALUES (@UserID, @SessionID, @TokenHash, DATEADD(DAY, @Days, SYSUTCDATETIME()), SYSUTCDATETIME())
        `);
};

/**
 * Extends a live token (not revoked, not expired) by `days` from now.
 * One atomic UPDATE, so parallel refreshes all succeed and a token revoked
 * meanwhile is never revived. Returns { UserID, SessionID } or null.
 */
const extendToken = async (db, tokenHash, days) => {
    const result = await db.request()
        .input("TokenHash", sql.Char(64), tokenHash)
        .input("Days", sql.Int, days)
        .query(`
            UPDATE dbo.RefreshTokens
            SET ExpiresAt = DATEADD(DAY, @Days, SYSUTCDATETIME())
            OUTPUT INSERTED.UserID, INSERTED.SessionID
            WHERE TokenHash = @TokenHash
              AND RevokedDate IS NULL
              AND ExpiresAt > SYSUTCDATETIME()
        `);
    return result.recordset[0] || null;
};

const getTokenByHash = async (db, tokenHash) => {
    const result = await db.request()
        .input("TokenHash", sql.Char(64), tokenHash)
        .query("SELECT RefreshTokenID, UserID, SessionID FROM dbo.RefreshTokens WHERE TokenHash = @TokenHash");
    return result.recordset[0] || null;
};

/** Revokes every live token of one session. */
const revokeSession = async (db, sessionId, reason) => {
    await db.request()
        .input("SessionID", sql.UniqueIdentifier, sessionId)
        .input("Reason", sql.VarChar(30), reason)
        .query(`
            UPDATE dbo.RefreshTokens
            SET RevokedDate = SYSUTCDATETIME(), RevokedReason = @Reason
            WHERE SessionID = @SessionID AND RevokedDate IS NULL
        `);
};

/** Revokes every live token of a user: all sessions on all devices. */
const revokeAllForUser = async (db, userId, reason) => {
    await db.request()
        .input("UserID", sql.Int, userId)
        .input("Reason", sql.VarChar(30), reason)
        .query(`
            UPDATE dbo.RefreshTokens
            SET RevokedDate = SYSUTCDATETIME(), RevokedReason = @Reason
            WHERE UserID = @UserID AND RevokedDate IS NULL
        `);
};

/** Revokes every live token of every inactive user (bulk deactivation). */
const revokeAllForInactiveUsers = async (db) => {
    const result = await db.request()
        .input("Reason", sql.VarChar(30), RevokedReason.DEACTIVATED)
        .query(`
            UPDATE rt
            SET RevokedDate = SYSUTCDATETIME(), RevokedReason = @Reason
            FROM dbo.RefreshTokens rt
            JOIN dbo.Users u ON u.UserID = rt.UserID
            WHERE u.IsActive = 0 AND rt.RevokedDate IS NULL
        `);
    return result.rowsAffected[0] || 0;
};

/** Deletes up to `batchSize` tokens that expired more than `days` days ago. */
const deleteExpiredBatch = async (db, days, batchSize) => {
    const result = await db.request()
        .input("Days", sql.Int, days)
        .input("BatchSize", sql.Int, batchSize)
        .query(`
            DELETE TOP (@BatchSize) FROM dbo.RefreshTokens
            WHERE ExpiresAt < DATEADD(DAY, -@Days, SYSUTCDATETIME())
        `);
    return result.rowsAffected[0] || 0;
};

module.exports = {
    RevokedReason,
    insertToken,
    extendToken,
    getTokenByHash,
    revokeSession,
    revokeAllForUser,
    revokeAllForInactiveUsers,
    deleteExpiredBatch,
};
