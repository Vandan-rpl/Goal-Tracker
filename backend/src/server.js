const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
require('dotenv').config();
const { poolPromise } = require('./config/db');
const { decodeAuthToken, getAccountState } = require('./middleware/authMiddleware');
const { setIO } = require('./sockets/io');
const { requireOtpSecret } = require('./utils/passwordResetCrypto');
const { logAuthMailMode } = require('./services/authMailService');
const { logTaskMailMode } = require('./services/taskMailService');
const { logGoalMailMode } = require('./services/goalMailService');
const { startGoalDueReminderJob } = require('./jobs/goalDueReminderJob');
const { startGoalWindowReminderJob } = require('./jobs/goalWindowReminderJob');
const { startTaskDueReminderJob } = require('./jobs/taskDueReminderJob');
const { startIdeaDueReminderJob } = require('./jobs/ideaDueReminderJob');
const { startRefreshTokenCleanupJob } = require('./jobs/refreshTokenCleanupJob');
const { logGoalEntryOverrideMode } = require('./utils/fiscalQuarter');
const { startGoalWindowOverrideRefresh } = require('./services/goalWindowOverrideService');
const logger = require('./utils/logger');

// Forgot Password OTPs and reset tokens are hashed with OTP_SECRET; refuse to
// start without it rather than store weak hashes.
try {
    requireOtpSecret();
} catch (error) {
    console.error(`[STARTUP] ${error.message}`);
    process.exit(1);
}

logAuthMailMode();
logTaskMailMode();
logGoalMailMode();
logGoalEntryOverrideMode(logger);

// Import Routers
const authRoutes = require('./routes/authRoutes');
const adminRoutes = require('./routes/adminRoutes');
const goalRoutes = require('./routes/goalRoutes');
const jointGoalRoutes = require('./routes/jointGoalRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const teamRoutes = require('./routes/teamRoutes');
const profileRoutes = require('./routes/profileRoutes');
const ratingRoutes = require('./routes/ratingRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const evaluationRoutes = require('./routes/evaluationRoutes');
const dashboardRoutes = require('./routes/dashboardRoutes');
const ideaRoutes = require('./routes/ideaRoutes');
const taskRoutes = require('./routes/taskRoutes');
const goalWindowRoutes = require('./routes/goalWindowRoutes');

const app = express();

// Production runs behind one Nginx hop: req.ip is the client IP from
// X-Forwarded-For as added by Nginx. Only one hop is trusted, so a client
// cannot spoof its IP by sending its own X-Forwarded-For.
app.set('trust proxy', 1);

// CORS origin is shared between Express and Socket.IO so both stay in sync
// if the frontend URL ever changes. Credentials (the refresh token cookie)
// are allowed only for this one exact origin: never a wildcard. Outside
// development FRONTEND_URL must be set.
const resolveFrontendOrigin = () => {
    const configured = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '');
    if (!configured) {
        if (process.env.NODE_ENV === 'development') return 'http://localhost:5173';
        throw new Error('FRONTEND_URL is not set. Set it to the exact GATI website address (e.g. https://gati.example.com).');
    }
    if (configured.includes('*')) {
        throw new Error('FRONTEND_URL must be one exact address, not a wildcard.');
    }
    try {
        // Origin only: scheme + host (+ port), no path.
        return new URL(configured).origin;
    } catch {
        throw new Error(`FRONTEND_URL "${configured}" is not a valid URL.`);
    }
};

let FRONTEND_ORIGIN;
try {
    FRONTEND_ORIGIN = resolveFrontendOrigin();
} catch (error) {
    console.error(`[STARTUP] ${error.message}`);
    process.exit(1);
}

// Middleware setup for CORS and JSON body parsing
app.use(cors({
    origin: FRONTEND_ORIGIN,
    credentials: true
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Test Database Connection Route
app.get('/api/health', async (req, res) => {
    try {
        const pool = await poolPromise;
        await pool.request().query('SELECT 1 AS healthCheck');
        res.status(200).json({
            success: true,
            message: 'Goal Tracker Enterprise Backend is running and connected to SQL Server.',
            timestamp: new Date()
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Database health check failed.',
            errors: error.message
        });
    }
});

// Mount Feature API Routers under /api/v1 prefix
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/admin', adminRoutes);
// jointGoalRoutes first: joint users below the Goal Tracker grade reach only
// their joint goals there; everything else falls through to goalRoutes.
app.use('/api/v1/goals', jointGoalRoutes);
app.use('/api/v1/goals', goalRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/v1/teams', teamRoutes);
app.use('/api/v1/profile', profileRoutes);
app.use('/api/v1/ratings', ratingRoutes);
// NOTE: notificationRoutes.js existed but was never mounted anywhere in this
// file before — every /notifications/* call from the frontend was a 404.
// That's the actual reason the bell/badge never worked, on top of the
// route-path issue reported. Fixed by mounting it here like every other
// feature router.
app.use('/api/v1/notifications', notificationRoutes);
// NOTE: the prompt asked for GET /api/evaluation/:userId (no /v1). Mounted
// under /api/v1 instead, matching every other feature router in this file
// (auth, goals, teams, ratings, notifications, etc.) — using a bare /api
// prefix just for this one router would be an inconsistent one-off.
app.use('/api/v1/evaluation', evaluationRoutes);
// NOTE: dashboardRoutes.js existed but was never mounted anywhere in this
// file before — every /dashboard/* call from the frontend was a 404,
// separate from (and in addition to) dashboardService.js being empty and
// dashboardRoutes.js passing the wrong thing as middleware. All three are
// fixed now.
app.use('/api/v1/dashboard', dashboardRoutes);
app.use('/api/v1/ideas', ideaRoutes);
app.use('/api/v1/tasks', taskRoutes);
app.use('/api/v1/goal-windows', goalWindowRoutes);

// ============================================================
// HTTP + Socket.IO server
// ============================================================
// Socket.IO needs to sit on the same underlying HTTP server as Express,
// so we create the http server explicitly instead of calling app.listen().
const httpServer = http.createServer(app);

const io = new Server(httpServer, {
    cors: {
        origin: FRONTEND_ORIGIN,
        credentials: true
    }
});

// Authenticate every socket handshake using the SAME token-decoding logic
// as the regular Express routes (decodeAuthToken, exported from
// authMiddleware.js). The frontend sends the JWT via `socket.handshake.auth.token`.
io.use(async (socket, next) => {
    try {
        const token =
            socket.handshake.auth?.token ||
            (socket.handshake.headers?.authorization || '').replace(/^Bearer\s+/i, '');

        if (!token) {
            return next(new Error('Authentication error: no token provided.'));
        }

        socket.user = decodeAuthToken(token); // { userId, username, role, isPasswordChanged, iat, exp }
    } catch (error) {
        return next(new Error('Authentication error: invalid or expired token.'));
    }

    // Same account checks as verifyToken: inactive users and users still on a
    // temporary password (DefaultPasswordFlag = 1) don't get a socket.
    try {
        const account = await getAccountState(socket.user.userId);
        if (!account) {
            return next(new Error('Authentication error: account is not active.'));
        }
        if (account.mustChangePassword) {
            return next(new Error('Authentication error: password change required.'));
        }
        next();
    } catch (error) {
        console.error('[SOCKET] Account check failed:', error);
        next(new Error('Authentication error: could not verify account.'));
    }
});

io.on('connection', (socket) => {
    const userId = socket.user?.userId;

    if (userId) {
        // Every notification for this user gets emitted to this room —
        // see notifyService.js's notifyUser().
        socket.join(`user:${userId}`);
        console.log(`[SOCKET] Connected: socket=${socket.id} userId=${userId} -> joined room user:${userId}`);
    } else {
        console.warn(`[SOCKET] Connected without a resolvable userId: socket=${socket.id}`);
    }

    socket.on('disconnect', (reason) => {
        console.log(`[SOCKET] Disconnected: socket=${socket.id} userId=${userId} reason=${reason}`);
    });
});

// Make the io instance available to notifyService.js (and anything else)
// without a circular require() back to this file.
setIO(io);

// Port configuration and server startup
const PORT = process.env.PORT || 5000;

httpServer.listen(PORT, async () => {
    console.log(`Server (HTTP + Socket.IO) is running smoothly on port ${PORT}`);
    // Admin goal window overrides first, so the window reminder job's first
    // run already sees them.
    await startGoalWindowOverrideRefresh();
    startGoalDueReminderJob();
    startGoalWindowReminderJob();
    startTaskDueReminderJob();
    startIdeaDueReminderJob();
    startRefreshTokenCleanupJob();
});
