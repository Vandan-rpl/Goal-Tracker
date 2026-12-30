const cron = require("node-cron");
const { poolPromise } = require("../config/db");
const refreshTokenModel = require("../models/refreshTokenModel");
const {
    REFRESH_TOKEN_CLEANUP_DAYS,
    REFRESH_TOKEN_CLEANUP_CRON,
    REFRESH_TOKEN_CLEANUP_TZ,
} = require("../config/authConfig");
const logger = require("../utils/logger");

/**
 * ============================================================
 * Refresh Token Cleanup Job
 * Once a day, deletes dbo.RefreshTokens rows that expired more than
 * REFRESH_TOKEN_CLEANUP_DAYS days ago, in batches so the table is never
 * locked for long.
 *
 * Config (backend .env): REFRESH_TOKEN_CLEANUP_DAYS (default 7),
 * REFRESH_TOKEN_CLEANUP_CRON (default "30 2 * * *"),
 * REFRESH_TOKEN_CLEANUP_TZ (default Asia/Kolkata).
 * ============================================================
 */

const BATCH_SIZE = 5000;

let running = false;

const runRefreshTokenCleanup = async () => {
    if (running) return;
    running = true;
    try {
        const pool = await poolPromise;
        let total = 0;
        let deleted;
        do {
            deleted = await refreshTokenModel.deleteExpiredBatch(pool, REFRESH_TOKEN_CLEANUP_DAYS, BATCH_SIZE);
            total += deleted;
        } while (deleted === BATCH_SIZE);

        if (total > 0) {
            logger.info(`[REFRESH TOKEN CLEANUP] Deleted ${total} token(s) expired over ${REFRESH_TOKEN_CLEANUP_DAYS} day(s) ago.`);
        }
    } catch (error) {
        logger.error(`[REFRESH TOKEN CLEANUP] Failed: ${error.message}`);
    } finally {
        running = false;
    }
};

const startRefreshTokenCleanupJob = () => {
    if (!cron.validate(REFRESH_TOKEN_CLEANUP_CRON)) {
        logger.error(`[REFRESH TOKEN CLEANUP] Invalid REFRESH_TOKEN_CLEANUP_CRON "${REFRESH_TOKEN_CLEANUP_CRON}": job not started.`);
        return;
    }
    cron.schedule(REFRESH_TOKEN_CLEANUP_CRON, runRefreshTokenCleanup, { timezone: REFRESH_TOKEN_CLEANUP_TZ });
    logger.info(`[REFRESH TOKEN CLEANUP] Scheduled "${REFRESH_TOKEN_CLEANUP_CRON}" (${REFRESH_TOKEN_CLEANUP_TZ}).`);
};

module.exports = { startRefreshTokenCleanupJob, runRefreshTokenCleanup };
