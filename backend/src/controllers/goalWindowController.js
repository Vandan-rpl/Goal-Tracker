const goalWindowOverrideService = require("../services/goalWindowOverrideService");
const { successResponse, errorResponse } = require("../utils/apiResponse");

/**
 * Wrap a service call: (req) => result, sent with `message`. An AppError's
 * status/message is sent as-is; anything else is a 500.
 */
const handle = (label, fallbackMessage, message, run) => async (req, res) => {
  try {
    return successResponse(res, 200, message, await run(req));
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message, error.errors);
    }
    console.error(`${label} Error:`, error);
    return errorResponse(res, 500, fallbackMessage, [error.message]);
  }
};

/**
 * GET /api/v1/goal-windows/overrides (any logged-in user)
 */
exports.getActiveOverrides = handle(
  "Get Goal Window Overrides", "Failed to fetch goal window overrides.", "Goal window overrides fetched successfully.",
  () => goalWindowOverrideService.getActiveOverrides()
);

/**
 * GET /api/v1/goal-windows/settings (Admin)
 */
exports.getSettings = handle(
  "Get Goal Window Settings", "Failed to fetch goal window settings.", "Goal window settings fetched successfully.",
  () => goalWindowOverrideService.getSettings()
);

/**
 * POST /api/v1/goal-windows/overrides (Admin)
 * body: { window, mode: OPEN|CLOSE, startDate, endDate, note? }
 */
exports.addOverride = handle(
  "Add Goal Window Override", "Failed to save the goal window change.", "Goal window updated successfully.",
  (req) => goalWindowOverrideService.addOverride(req.body, req.user)
);

/**
 * POST /api/v1/goal-windows/close-now (Admin)  body: { window }
 * Ends the Admin Open keeping that window open; the normal schedule applies.
 */
exports.closeNow = handle(
  "Close Goal Window", "Failed to close the goal window.", "Goal window closed successfully.",
  (req) => goalWindowOverrideService.closeNow(req.body, req.user)
);

/**
 * DELETE /api/v1/goal-windows/overrides/:id (Admin)
 */
exports.removeOverride = handle(
  "Remove Goal Window Override", "Failed to remove the goal window change.", "Goal window change removed successfully.",
  (req) => goalWindowOverrideService.removeOverride(req.params.id, req.user)
);
