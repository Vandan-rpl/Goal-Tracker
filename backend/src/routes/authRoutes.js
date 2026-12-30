const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const passwordResetController = require('../controllers/passwordResetController');
const { verifyToken, verifyTokenForPasswordChange } = require('../middleware/authMiddleware');

/**
 * ============================================================
 * Authentication Routes
 * Enterprise Goal Tracker Management System
 * ============================================================
 */

// User Login Route
router.post('/login', authController.login);

// Refresh token (httpOnly cookie, sent only to /auth routes): a new access
// token, and the refresh token is extended. Logout ends this device's session. Neither
// needs an access token, so both work after it has expired.
router.post('/refresh', authController.refresh);
router.post('/logout', authController.logout);

// Forgot Password (emailed OTP) - public routes
router.post('/forgot-password/request-otp', passwordResetController.requestOtp);
router.post('/forgot-password/verify-otp', passwordResetController.verifyOtp);
router.post('/forgot-password/reset-password', passwordResetController.resetPassword);

// Old emailed reset links no longer work; the page only reports that it was opened
router.post('/forgot-password/legacy-link-opened', passwordResetController.legacyLinkOpened);

// Protected route for logged-in user forced reset. The only protected route
// a user on a temporary password (DefaultPasswordFlag = 1) can reach.
router.post('/reset-password', verifyTokenForPasswordChange, authController.forceResetPassword);

// Current module access of the logged-in user, read from the DB (the
// frontend asks on every app load, so a grade change applies without re-login).
router.get('/access', verifyToken, authController.getAccess);

module.exports = router;
