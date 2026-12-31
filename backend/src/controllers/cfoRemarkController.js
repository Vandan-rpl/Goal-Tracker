const cfoRemarkService = require("../services/cfoRemarkService");
const { successResponse, errorResponse } = require("../utils/apiResponse");
const logger = require("../utils/logger");

const getRequesterId = (req) => req.user?.UserID || req.user?.userId;

// An AppError's status/message is sent as-is; anything else is logged and
// sent as a 500 with `fallbackMessage`.
const handle = (fallbackMessage, run) => async (req, res) => {
  try {
    const { message, data } = await run(req);
    return successResponse(res, 200, message, data);
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message, error.errors);
    }
    logger.error(`[CFO REMARK] ${fallbackMessage} ${error?.message || error}`);
    return errorResponse(res, 500, fallbackMessage);
  }
};

/**
 * GET /api/v1/goals/cfo-remarks/mine?quarter= (any Goal Tracker user)
 * Always the logged-in user's own remark; no quarter = the latest one.
 */
exports.getMyRemark = handle("Failed to load the CFO remark.", async (req) => ({
  message: "CFO remark fetched successfully.",
  data: await cfoRemarkService.getMyRemark(getRequesterId(req), req.query.quarter),
}));

/**
 * GET /api/v1/goals/cfo-remarks/:userId?quarter= (CFO only)
 */
exports.getUserRemark = handle("Failed to load the CFO remark.", async (req) => ({
  message: "CFO remark fetched successfully.",
  data: await cfoRemarkService.getUserRemark(getRequesterId(req), req.params.userId, req.query.quarter),
}));

/**
 * PUT /api/v1/goals/cfo-remarks/:userId (CFO only)  body: { quarter, remark }
 */
exports.saveUserRemark = handle("Failed to save the CFO remark.", async (req) => {
  const { remark, changed } = await cfoRemarkService.saveUserRemark(
    getRequesterId(req),
    req.params.userId,
    req.body,
  );
  return {
    message: changed ? "CFO remark saved successfully." : "No changes to save.",
    data: remark,
  };
});
