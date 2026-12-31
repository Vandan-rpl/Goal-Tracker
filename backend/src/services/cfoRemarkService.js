const { poolPromise } = require("../config/db");
const AppError = require("../utils/AppError");
const StatusCodes = require("../constants/statusCodes");
const Roles = require("../constants/roles");
const withTransaction = require("../utils/withTransaction");
const cfoRemarkModel = require("../models/cfoRemarkModel");
const { sendGoalMail } = require("./goalMailService");
const { GoalMailEvent } = require("../constants/goalConstants");
const { CFO_REMARK_MAX_LENGTH } = require("../constants/cfoRemarkConstants");
const {
  getFiscalQuarterBoundsFromLabel,
  isCfoApprovalOpenForQuarter,
} = require("../utils/fiscalQuarter");

/**
 * ============================================================
 * CFO Remarks: one overall remark by the CFO (BusinessHead role) on a user
 * for a quarter. Only the CFO and that user may read it, so it has its own
 * endpoints and must never be added to a goal, team or evaluation response.
 * It is separate from goal approval and never affects it.
 * ============================================================
 */

const toRemark = (row) =>
  row
    ? {
        quarter: row.Quarter,
        remark: row.Remark,
        updatedDate: row.ModifiedDate || row.CreatedDate,
      }
    : null;

const parseQuarter = (value) => {
  const quarter = typeof value === "string" ? value.trim() : "";
  if (!getFiscalQuarterBoundsFromLabel(quarter)) {
    throw new AppError("A valid quarter is required.", StatusCodes.BAD_REQUEST);
  }
  return quarter;
};

const parseUserId = (value) => {
  const userId = Number(value);
  if (!Number.isInteger(userId) || userId <= 0 || userId > 2147483647) {
    throw new AppError("A valid user is required.", StatusCodes.BAD_REQUEST);
  }
  return userId;
};

// The role is read from the DB, not the token, so a role change by Admin
// applies at once.
const requireCfo = async (pool, requesterId) => {
  const role = await cfoRemarkModel.getActiveUserRole(pool, requesterId);
  if (String(role || "").trim().toUpperCase() !== Roles.BUSINESS_HEAD.toUpperCase()) {
    throw new AppError("Only the CFO can access CFO remarks of other users.", StatusCodes.FORBIDDEN);
  }
};

/**
 * The logged-in user's own remark: for `quarter`, or for their latest
 * quarter that has one. Null when there is none.
 */
const getMyRemark = async (requesterId, quarter) => {
  const pool = await poolPromise;
  return toRemark(
    quarter
      ? await cfoRemarkModel.getRemark(pool, requesterId, parseQuarter(quarter))
      : await cfoRemarkModel.getLatestRemark(pool, requesterId),
  );
};

/**
 * CFO: a user's remark for a quarter, whether the box applies (the user has
 * a submitted goal in it) and whether it can be edited now.
 */
const getUserRemark = async (requesterId, userIdValue, quarterValue) => {
  const pool = await poolPromise;
  await requireCfo(pool, requesterId);
  const userId = parseUserId(userIdValue);
  const quarter = parseQuarter(quarterValue);

  const [row, hasSubmittedGoals] = await Promise.all([
    cfoRemarkModel.getRemark(pool, userId, quarter),
    cfoRemarkModel.hasSubmittedGoal(pool, userId, quarter),
  ]);

  return {
    remark: toRemark(row),
    hasSubmittedGoals,
    canEdit:
      hasSubmittedGoals && userId !== Number(requesterId) && isCfoApprovalOpenForQuarter(quarter),
  };
};

/**
 * CFO: add or change a user's remark for a quarter, while its CFO approval
 * window is open. Unchanged text changes nothing and sends no email.
 */
const saveUserRemark = async (requesterId, userIdValue, body = {}) => {
  const pool = await poolPromise;
  await requireCfo(pool, requesterId);
  const userId = parseUserId(userIdValue);
  const quarter = parseQuarter(body?.quarter);
  const remark = typeof body?.remark === "string" ? body.remark.trim() : "";

  if (userId === Number(requesterId)) {
    throw new AppError("You cannot add a CFO remark for yourself.", StatusCodes.FORBIDDEN);
  }
  if (!remark) {
    throw new AppError("Remark cannot be empty.", StatusCodes.BAD_REQUEST);
  }
  if (remark.length > CFO_REMARK_MAX_LENGTH) {
    throw new AppError(
      `Remark cannot be longer than ${CFO_REMARK_MAX_LENGTH} characters.`,
      StatusCodes.BAD_REQUEST,
    );
  }
  if (!isCfoApprovalOpenForQuarter(quarter)) {
    throw new AppError(
      "CFO remarks can be added or edited only while the CFO approval window for this quarter is open.",
      StatusCodes.FORBIDDEN,
    );
  }
  if (!(await cfoRemarkModel.hasSubmittedGoal(pool, userId, quarter))) {
    throw new AppError("This user has no submitted goals for this quarter.", StatusCodes.BAD_REQUEST);
  }

  const { row, changed } = await withTransaction(async (transaction) => {
    const existing = await cfoRemarkModel.getRemarkForUpdate(transaction, userId, quarter);
    if (existing && existing.Remark === remark) return { row: existing, changed: false };

    const values = { userId, quarter, remark, remarkBy: requesterId };
    if (existing) await cfoRemarkModel.updateRemark(transaction, values);
    else await cfoRemarkModel.insertRemark(transaction, values);
    return {
      row: await cfoRemarkModel.getRemark(transaction, userId, quarter),
      changed: true,
    };
  });

  // After the commit, and not awaited: a slow or failed email (logged by
  // sendGoalMail, which never throws) does not hold up or undo the save.
  if (changed) {
    sendGoalMail(GoalMailEvent.CFO_REMARK, { recipientId: userId, quarter, remark });
  }

  return { remark: toRemark(row), changed };
};

module.exports = { getMyRemark, getUserRemark, saveUserRemark };
