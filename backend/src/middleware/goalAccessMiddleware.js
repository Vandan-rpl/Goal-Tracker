const { poolPromise, sql } = require("../config/db");
const { hasGoalTrackerAccess, hasTaskTrackerAccess } = require("../utils/goalAccess");
const jointAccountabilityModel = require("../models/jointAccountabilityModel");

// Error codes the frontend can look for (user is below the module's grade).
const GOAL_ACCESS_DENIED = "GOAL_ACCESS_DENIED";
const TASK_ACCESS_DENIED = "TASK_ACCESS_DENIED";

/**
 * Builds a middleware that 403s unless the user's grade is 303 or above (or
 * they are Admin). Runs after verifyToken. Reads Role and Grade from the DB,
 * not the token, so a grade change by Admin applies at once.
 */
const requireModuleAccess = ({ hasAccess, code, message, label }) => async (req, res, next) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .input("UserID", sql.Int, req.user?.userId)
            .query("SELECT Role, Grade FROM dbo.Users WHERE UserID = @UserID AND IsActive = 1");

        const user = result.recordset[0];
        if (!user || !hasAccess({ role: user.Role, grade: user.Grade })) {
            return res.status(403).json({ success: false, code, message });
        }

        next();
    } catch (error) {
        console.error(`${label} access check error:`, error);
        return res.status(500).json({ success: false, message: "Internal server error during access check." });
    }
};

// Goal Tracker APIs.
const requireGoalAccess = requireModuleAccess({
    hasAccess: hasGoalTrackerAccess,
    code: GOAL_ACCESS_DENIED,
    message: "Goal Tracker is available only to employees of grade 303 and above.",
    label: "Goal",
});

/**
 * GET /goals/:id in jointGoalRoutes. Users with Goal Tracker access (and any
 * non-numeric path such as /goals/sheet) go on to goalRoutes, which has the
 * grade check. A user below the grade gets the goal only when they are a
 * joint user on it; getGoalById then shows them just their joint part.
 */
const requireJointGoalView = async (req, res, next) => {
    if (!/^\d+$/.test(String(req.params.id || ""))) return next("router");
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .input("UserID", sql.Int, req.user?.userId)
            .query("SELECT Role, Grade FROM dbo.Users WHERE UserID = @UserID AND IsActive = 1");
        const user = result.recordset[0];
        if (!user) {
            return res.status(403).json({ success: false, code: GOAL_ACCESS_DENIED, message: "Your account is not authorized to view goals." });
        }
        if (hasGoalTrackerAccess({ role: user.Role, grade: user.Grade })) return next("router");

        const assignments = await jointAccountabilityModel.getUserJointAssignmentsForGoal(req.params.id, req.user.userId);
        if (assignments.length === 0) {
            return res.status(403).json({
                success: false,
                code: GOAL_ACCESS_DENIED,
                message: "Goal Tracker is available only to employees of grade 303 and above.",
            });
        }
        next();
    } catch (error) {
        console.error("Joint goal access check error:", error);
        return res.status(500).json({ success: false, message: "Internal server error during access check." });
    }
};

// Task Tracker APIs.
const requireTaskAccess = requireModuleAccess({
    hasAccess: hasTaskTrackerAccess,
    code: TASK_ACCESS_DENIED,
    message: "Task Tracker is not available to this user.",
    label: "Task",
});

module.exports = { requireGoalAccess, requireJointGoalView, requireTaskAccess, GOAL_ACCESS_DENIED, TASK_ACCESS_DENIED };
