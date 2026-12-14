const express = require('express');
const router = express.Router();
const {
    getJointGoals,
    getGoalById,
    getGoalHistory,
    updateJointAccountabilityStatus,
} = require('../controllers/goalController');
const { verifyToken } = require('../middleware/authMiddleware');
const { requireJointGoalView } = require('../middleware/goalAccessMiddleware');

/**
 * Joint-goal endpoints, mounted on /goals BEFORE goalRoutes. Users below the
 * Goal Tracker grade can still be made joint users on someone else's goal,
 * so these stay open to them:
 *  - their own joint goal list and accept / decline of their own rows (the
 *    controller only ever reads or changes the requester's rows), and
 *  - GET /goals/:id and its history for a goal they are a joint user on (requireJointGoalView
 *    hands every other request on to goalRoutes and its grade check).
 */
router.get('/joint-accountability', verifyToken, getJointGoals);
router.patch('/joint-accountability/:id/status', verifyToken, updateJointAccountabilityStatus);
router.get('/:id/history', verifyToken, requireJointGoalView, getGoalHistory);
router.get('/:id', verifyToken, requireJointGoalView, getGoalById);

module.exports = router;
