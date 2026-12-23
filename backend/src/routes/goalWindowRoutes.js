const express = require("express");
const router = express.Router();
const goalWindowController = require("../controllers/goalWindowController");
const { verifyToken, verifyRole } = require("../middleware/authMiddleware");
const Roles = require("../constants/roles");

/**
 * Goal windows (Add Goal / Manager-HOD approval / CFO approval):
 * Admin opens or closes a window for a date range (kept in a JSON file on the server,
 * see models/goalWindowOverrideModel.js).
 *
 * GET    /api/v1/goal-windows/overrides       any logged-in user (the frontend
 *                                             applies them to its window checks)
 * GET    /api/v1/goal-windows/settings        Admin
 * POST   /api/v1/goal-windows/overrides       Admin  body: { window, mode, startDate, endDate, note? }
 * POST   /api/v1/goal-windows/close-now        Admin  body: { window }  (ends an Admin Open)
 * DELETE /api/v1/goal-windows/overrides/:id   Admin
 */
router.get("/overrides", verifyToken, goalWindowController.getActiveOverrides);
router.get("/settings", verifyToken, verifyRole([Roles.ADMIN]), goalWindowController.getSettings);
router.post("/overrides", verifyToken, verifyRole([Roles.ADMIN]), goalWindowController.addOverride);
router.post("/close-now", verifyToken, verifyRole([Roles.ADMIN]), goalWindowController.closeNow);
router.delete("/overrides/:id", verifyToken, verifyRole([Roles.ADMIN]), goalWindowController.removeOverride);

module.exports = router;
