const { poolPromise, sql } = require("../config/db");
const crypto = require("crypto");
const jointAccountabilityModel = require("../models/jointAccountabilityModel");
const goalModel = require("../models/goalModel");
const { notifyUser } = require("../services/notifyService");
const { sendGoalMail } = require("../services/goalMailService");
const {
  GoalMailEvent,
  getGoalStatusLabel,
} = require("../constants/goalConstants");
const { validateSmartGoal } = require("../utils/smartGoalValidator");
const {
  GoalImportError,
  buildGoalImportTemplate,
  parseGoalImportFile,
  matchKey: goalImportMatchKey,
} = require("../utils/goalImportParser");
const {
  calculateQuarterAllocationAndAchievement,
} = require("../utils/quarterPerformance");
const {
  getFiscalQuarter,
  getFiscalQuarterBounds,
  getFiscalQuarterBoundsFromLabel,
  getFiscalYearQuarters,
  toDateKey,
  formatLocalDateKey,
  getNextFiscalQuarter,
  getQuarterStartDate,
  getGoalCreationWindow,
  getManagerHodApprovalWindow,
  getCfoApprovalWindow,
  isGoLiveOpenQuarter,
  getOpenGoalEntryQuarters,
} = require("../utils/fiscalQuarter");
const { canAccessEvaluation } = require("./evaluationController");
const {
  daysLateSql,
  fullCreditSql,
  lateAdjustedCreditSql,
} = require("../constants/lateCompletion");

// Window Date (built from local Y/M/D) -> 'DD/MM/YYYY' for messages shown to
// the user, independent of the server's locale.
const formatWindowDate = (date) =>
  `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}/${date.getFullYear()}`;
const {
  isAllocatedGoal,
  isBroughtForwardGoal,
  ownAchievedWeightage,
  isBroughtForwardAchieved,
  completionMarkedDate,
  isCompletedWithin,
  evaluationCategory,
  isOverdueGoal,
} = require("../constants/goalQuarterRules");

// These statuses are set only by the completion request/approve endpoints.
const COMPLETION_STATUSES = ["Completion Submitted", "Completed"];
const COMPLETION_STATUS_MESSAGE =
  "Goal completion must be requested and approved through the completion workflow.";

// The employee edits a goal (dates included) only in these statuses.
const GOAL_OWNER_EDITABLE_STATUSES = ["Draft", "Rejected"];
// Pending approval, before final approval: the owner's Manager/HOD and the
// CFO/Business Head (and Admin) may edit the goal, dates included. Once the
// goal is finally 'Approved' no one can edit it.
const PENDING_APPROVAL_STATUSES = [
  "Submitted",
  "Manager Approved",
  "HOD Approved",
  "Reviewed By HOD",
  "Review By Business Head",
  "Business Head Approved",
];

// Status filter for goal lists. "Completion Rejected" is not stored: it is
// a Final Approved goal whose completion request was rejected (remark kept
// until completion is requested again). "Approved" then means the rest of
// the Final Approved goals, so each goal matches exactly one filter. Other
// statuses compare against @Status.
const COMPLETION_REJECTED_STATUS = "Completion Rejected";
// Not a stored status either: every goal past Manager/HOD approval that is
// waiting for the CFO's final approval.
const PENDING_CFO_APPROVAL_STATUS = "Pending CFO Approval";
const goalStatusFilterSql = (alias, status) => {
  if (status === PENDING_CFO_APPROVAL_STATUS) {
    return `${alias}.GoalStatus IN ('Manager Approved', 'HOD Approved', 'Reviewed By HOD', 'Review By Business Head')`;
  }
  if (status === COMPLETION_REJECTED_STATUS) {
    return `(${alias}.GoalStatus = 'Approved' AND ${alias}.CompletionRemark IS NOT NULL)`;
  }
  if (status === "Approved") {
    return `(${alias}.GoalStatus = 'Approved' AND ${alias}.CompletionRemark IS NULL)`;
  }
  return `${alias}.GoalStatus = @Status`;
};

const MAX_GOALS_PER_QUARTER = 10;
const MIN_GOAL_WEIGHTAGE = 5;
const MAX_GOAL_WEIGHTAGE = 100;

const getQuarterGoalAllocation = async (
  transaction,
  userId,
  quarter,
  excludeGoalId = null,
) => {
  const request = new sql.Request(transaction)
    .input("UserID", sql.Int, userId)
    .input("Quarter", sql.VarChar, quarter);
  let query = `
    SELECT COUNT(*) AS GoalCount, ISNULL(SUM(Weightage), 0) AS TotalWeightage
    FROM dbo.Goals WITH (UPDLOCK, HOLDLOCK)
    WHERE UserID = @UserID
      AND Quarter = @Quarter
      AND GoalStatus NOT IN ('Rejected', 'Cancelled')
  `;

  if (excludeGoalId) {
    request.input("ExcludeGoalID", sql.BigInt, excludeGoalId);
    query += " AND GoalID <> @ExcludeGoalID";
  }

  const result = await request.query(query);
  const allocation = result.recordset[0];
  return {
    goalCount: Number(allocation?.GoalCount || 0),
    totalWeightageHundredths: Math.round(
      Number(allocation?.TotalWeightage || 0) * 100,
    ),
  };
};

const getGoalWeightageError = (weightage) => {
  const numericWeightage = Number(weightage);
  if (
    weightage === undefined ||
    weightage === null ||
    weightage === "" ||
    !Number.isFinite(numericWeightage) ||
    numericWeightage < MIN_GOAL_WEIGHTAGE ||
    numericWeightage > MAX_GOAL_WEIGHTAGE ||
    Math.abs(numericWeightage * 100 - Math.round(numericWeightage * 100)) > 1e-8
  ) {
    return `Each goal must have a weightage from ${MIN_GOAL_WEIGHTAGE}% to ${MAX_GOAL_WEIGHTAGE}%, with no more than two decimal places.`;
  }
  return null;
};

const getQuarterAllocationError = (allocation, weightage) => {
  if (allocation.goalCount >= MAX_GOALS_PER_QUARTER) {
    return {
      field: "GoalCount",
      message: `A maximum of ${MAX_GOALS_PER_QUARTER} goals can be added per quarter.`,
    };
  }

  // TODO: re-enable after testing
  // const weightageHundredths = Math.round(Number(weightage) * 100);
  // const projectedTotalHundredths =
  //   allocation.totalWeightageHundredths + weightageHundredths;
  // if (projectedTotalHundredths > 10000) {
  //   return {
  //     field: "Weightage",
  //     message: `Quarterly goal weightage cannot exceed 100%. There is ${Math.max(0, 10000 - allocation.totalWeightageHundredths) / 100}% remaining.`,
  //   };
  // }
  return null;
};

const normalizeForDiff = (value) => {
  if (value === undefined || value === null || value === "") return null;
  if (value instanceof Date) return value.toISOString().split("T")[0];
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") return value.trim();
  return value;
};

const valuesEqual = (a, b) => {
  const na = normalizeForDiff(a);
  const nb = normalizeForDiff(b);
  if (typeof na === "number" || typeof nb === "number") {
    return Number(na) === Number(nb);
  }
  return String(na) === String(nb);
};

const buildGoalDiff = (oldRow, newValuesMap) => {
  const oldValues = {};
  const newValues = {};
  for (const [field, newVal] of Object.entries(newValuesMap)) {
    const oldVal = oldRow[field];
    if (!valuesEqual(oldVal, newVal)) {
      oldValues[field] = normalizeForDiff(oldVal);
      newValues[field] = normalizeForDiff(newVal);
    }
  }
  return { oldValues, newValues };
};

const hasJointAssignment = async (goalId, userId, transaction) => {
  const pool = transaction ? null : await poolPromise;
  const request = transaction ? new sql.Request(transaction) : pool.request();
  const result = await request
    .input("GoalID", sql.BigInt, goalId)
    .input("UserID", sql.Int, userId).query(`
      SELECT TOP 1 1 AS IsAssigned
      FROM dbo.GoalJointAccountability ja
      JOIN dbo.Goals g ON g.GoalID = ja.GoalID
      WHERE ja.GoalID = @GoalID AND ja.UserID = @UserID
        AND g.GoalStatus NOT IN ('Draft', 'Rejected') -- drafts and rejected goals are hidden from joint participants
    `);
  return result.recordset.length > 0;
};

// Main goal weightage fields, withheld from a user who is a joint user only
// on sub-goals of the goal.
const MAIN_GOAL_WEIGHTAGE_FIELDS = ["Weightage", "AchievedWeightage"];

// A GoalHistory OldValue/NewValue JSON string without the main goal
// weightage fields (unparseable values are dropped).
const stripMainGoalWeightageJson = (value) => {
  if (!value) return value;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return value;
    for (const field of MAIN_GOAL_WEIGHTAGE_FIELDS) delete parsed[field];
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
};

//For the goal history
const TRACKED_GOAL_FIELDS = [
  "GoalNumber",
  "GoalTitle",
  "GoalDescription",
  "Measurability",
  "JointAccountability",
  "Weightage",
  "Priority",
  "Timeline",
  "ValidationSource",
  "CrossFunctionalGoal",
  "GoalCategory",
];

// Parse a JSON diff string and keep only tracked fields.
// Returns null for plain-text values (e.g. "Approved"), which are status
// events rather than content changes.
const pickTrackedFields = (json) => {
  if (!json) return null;
  try {
    const obj = JSON.parse(json);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    return Object.fromEntries(
      TRACKED_GOAL_FIELDS.filter((field) => field in obj).map((field) => [
        field,
        obj[field],
      ]),
    );
  } catch {
    return null;
  }
};

// Helper function to log goal history using the values allowed by GoalHistory.Action.
const logGoalHistory = async (
  transaction,
  goalId,
  action,
  oldValue,
  newValue,
  remarks,
  performedBy,
) => {
  try {
    if (action !== "CREATE") {
      const oldTracked = pickTrackedFields(oldValue) || {};
      const newTracked = pickTrackedFields(newValue) || {};
      const changedFields = [
        ...new Set([...Object.keys(oldTracked), ...Object.keys(newTracked)]),
      ];

      // Status-only events (approve, reject, review, resubmit) are not logged
      if (changedFields.length === 0) return;

      oldValue = JSON.stringify(oldTracked);
      newValue = JSON.stringify(newTracked);

      // Rebuild the auto-generated remark so it no longer lists GoalStatus;
      // keep any custom remark a caller passed in
      if (!remarks || remarks.startsWith("Updated:")) {
        remarks = `Updated: ${changedFields.join(", ")}`;
      }
    }

    const req = new sql.Request(transaction);
    await req
      .input("GoalID", sql.BigInt, goalId)
      .input("Action", sql.VarChar, action === "CREATE" ? "Created" : "Updated")
      .input("OldValue", sql.NVarChar, oldValue || null)
      .input("NewValue", sql.NVarChar, newValue || null)
      .input("Remarks", sql.NVarChar, remarks || null)
      .input("PerformedBy", sql.Int, performedBy || null).query(`
        INSERT INTO dbo.GoalHistory (GoalID, Action, OldValue, NewValue, Remarks, PerformedBy, PerformedDate)
        VALUES (@GoalID, @Action, @OldValue, @NewValue, @Remarks, @PerformedBy, GETDATE())
      `);
  } catch (err) {
    console.error("Goal History Logging Error:", err);
  }
};

// Helper: fetch a user's basic contact/hierarchy info in one place.
// Reused by the notification call sites below so we don't repeat the same
// Users lookup query four different ways.
const hasFirstStageApprover = (owner) =>
  Boolean(owner && (owner.ReportingManagerID || owner.HODID));

const getUserContact = async (pool, userId) => {
  const result = await pool.request().input("UserID", sql.Int, userId).query(`
            SELECT UserID, FirstName, LastName, Email, ReportingManagerID, HODID, BusinessHeadID
            FROM dbo.Users
            WHERE UserID = @UserID
        `);
  return result.recordset[0] || null;
};

// Notify the relevant hierarchy above the employee that a goal was submitted/updated for review.
const notifyGoalHierarchy = async (
  userId,
  newGoalID,
  GoalTitle,
  goalStatus,
) => {
  if (goalStatus !== "Submitted") return [];

  const pool = await poolPromise;
  const employee = await getUserContact(pool, userId);

  if (!employee) return [];

  const employeeName =
    `${employee.FirstName || ""} ${employee.LastName || ""}`.trim() ||
    "Employee";

  const directApproverIds = [];

  if (
    employee.ReportingManagerID !== null &&
    employee.ReportingManagerID !== undefined &&
    employee.ReportingManagerID !== ""
  ) {
    directApproverIds.push(Number(employee.ReportingManagerID));
  }

  if (
    employee.HODID !== null &&
    employee.HODID !== undefined &&
    employee.HODID !== ""
  ) {
    directApproverIds.push(Number(employee.HODID));
  }

  if (
    employee.BusinessHeadID !== null &&
    employee.BusinessHeadID !== undefined &&
    employee.BusinessHeadID !== "" &&
    (!employee.ReportingManagerID || employee.ReportingManagerID === "") &&
    (!employee.HODID || employee.HODID === "")
  ) {
    directApproverIds.push(Number(employee.BusinessHeadID));
  }

  const superiorIds = directApproverIds
    .filter((id) => !Number.isNaN(id) && id !== userId)
    .filter((id, index, arr) => arr.indexOf(id) === index);

  if (superiorIds.length === 0) return [];

  // In-app only: approvers are emailed by the window reminder job
  // (jobs/goalWindowReminderJob.js), not on every submission.
  const notifiedIds = [];

  for (const superiorId of superiorIds) {
    const superior = await getUserContact(pool, superiorId);

    if (!superior) continue;

    await notifyUser(pool, {
      userId: superiorId,
      title: "Goal Submitted / Updated",
      message: `Goal submitted by ${employeeName} awaiting your approval.`,
      type: "GOAL_SUBMITTED",
      referenceId: Number(newGoalID),
      referenceType: "Goal",
      createdBy: userId,
    });

    notifiedIds.push(superiorId);
  }

  return notifiedIds;
};

// Emails the owner's Reporting Manager (not the HOD or CFO) when rejected
// goals are resubmitted: one mail listing all of them. A first submission is
// not emailed (see notifyGoalHierarchy). `goals` is [{ goalId, title }].
// Call it un-awaited after the commit; it never throws.
const mailResubmittedGoals = async (ownerId, quarter, goals) => {
  try {
    const owner = await getUserContact(await poolPromise, ownerId);
    const managerId = Number(owner?.ReportingManagerID);
    if (!managerId || managerId === Number(ownerId)) return;

    await sendGoalMail(GoalMailEvent.RESUBMITTED, {
      recipientId: managerId,
      ownerId,
      ownerName:
        `${owner.FirstName || ""} ${owner.LastName || ""}`.trim() || "Employee",
      quarter,
      goals,
    });
  } catch (error) {
    console.error(`[GOAL MAIL FAILED] resubmitted goals. ownerId=${ownerId}:`, error);
  }
};

const JOINT_ACCOUNTABILITY_NOTIFICATION_TYPE = "GOAL_JOINT_ADDED";

// Tells each person in a goal's joint accountability that they were added
// (in-app notification + email): once per person per goal for a main-goal
// joint user, once per person per sub-goal for a sub-goal joint user.
// Nothing is sent while the goal is a Draft or Rejected (rejected goals are
// hidden from joint participants), so adding and removing people then sends
// nothing; they are told when the goal is submitted or resubmitted, or right
// away when added to a goal that is already submitted. The notification row
// (type GOAL_JOINT_ADDED; ReferenceType 'Goal' + GoalID for the main goal,
// 'SubGoal' + SubGoalID for a sub-goal) is the "already told" record, so a
// later save only reaches newly added people. Call after the transaction has
// committed. Never throws.
const notifyJointAccountabilityUsers = async (goalId, actorUserId) => {
  try {
    const pool = await poolPromise;
    const result = await pool
      .request()
      .input("GoalID", sql.Int, Number(goalId))
      .input(
        "NotificationType",
        sql.NVarChar(50),
        JOINT_ACCOUNTABILITY_NOTIFICATION_TYPE,
      ).query(`
        SELECT ja.UserID, ja.SubGoalID, sg.SubGoalNo, sg.SubGoalTitle,
               g.GoalTitle,
               CONCAT(owner.FirstName, ' ', owner.LastName) AS OwnerName
        FROM dbo.GoalJointAccountability ja
        JOIN dbo.Goals g ON g.GoalID = ja.GoalID
        JOIN dbo.Users owner ON owner.UserID = g.UserID
        LEFT JOIN dbo.GoalSubGoals sg ON sg.SubGoalID = ja.SubGoalID
        WHERE ja.GoalID = @GoalID
          AND ja.Status = 'Pending'
          AND g.GoalStatus NOT IN ('Draft', 'Rejected', 'Cancelled')
          AND NOT EXISTS (
            SELECT 1 FROM dbo.Notifications n
            WHERE n.UserId = ja.UserID
              AND n.NotificationType = @NotificationType
              AND (
                (ja.SubGoalID IS NULL
                  AND n.ReferenceType = 'Goal'
                  AND n.ReferenceId = ja.GoalID)
                OR (ja.SubGoalID IS NOT NULL
                  AND n.ReferenceType = 'SubGoal'
                  AND n.ReferenceId = ja.SubGoalID)
              )
          )
      `);

    for (const row of result.recordset) {
      const isSubGoal = row.SubGoalID !== null && row.SubGoalID !== undefined;
      const { notified } = await notifyUser(pool, {
        userId: row.UserID,
        title: "Added to joint accountability",
        message: isSubGoal
          ? `${row.OwnerName} has added you to the joint accountability of sub-goal ${row.SubGoalNo} "${row.SubGoalTitle}" of the goal "${row.GoalTitle}". Please accept or decline it in Joint Goals.`
          : `${row.OwnerName} has added you to the joint accountability of the goal "${row.GoalTitle}". Please accept or decline it in Joint Goals.`,
        type: JOINT_ACCOUNTABILITY_NOTIFICATION_TYPE,
        referenceId: isSubGoal ? Number(row.SubGoalID) : Number(goalId),
        referenceType: isSubGoal ? "SubGoal" : "Goal",
        createdBy: actorUserId,
      });
      // The notification row is the "already told" record; without it the
      // email would go again on the next save, so skip it.
      if (!notified) continue;
      sendGoalMail(GoalMailEvent.JOINT_ACCOUNTABILITY_ADDED, {
        goalId: Number(goalId),
        recipientId: row.UserID,
        ...(isSubGoal && {
          subGoalNo: row.SubGoalNo,
          subGoalTitle: row.SubGoalTitle,
        }),
      });
    }
  } catch (error) {
    console.error(
      `[NOTIF FAILED] joint accountability notification. goalId=${goalId}:`,
      error,
    );
  }
};

// 1. Get All Goals
const getEmployeeDashboardSummary = (goals, now = new Date()) => {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const parseDate = (value) => {
    if (!value) return null;
    if (value instanceof Date) {
      return new Date(value.getFullYear(), value.getMonth(), value.getDate());
    }
    const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime())
      ? null
      : new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
  };
  const originalQuarterOf = (goal) => {
    const createdDate = parseDate(goal.CreatedDate);
    return (
      goal.Quarter || (createdDate ? getFiscalQuarter(createdDate).label : "")
    );
  };
  // End Date in a later quarter than the start quarter (calculated).
  const isBroughtForward = (goal) => {
    const quarterEnd = parseDate(goal.QuarterEndDate);
    const timeline = parseDate(goal.Timeline);
    return Boolean(quarterEnd && timeline && timeline > quarterEnd);
  };
  const dayDifference = (date) =>
    Math.round((date.getTime() - today.getTime()) / 86400000);
  const statusOf = (goal) =>
    String(goal.GoalStatus || "")
      .trim()
      .toLowerCase();

  const currentQuarter = getFiscalQuarter(now);
  const currentQuarterGoals = goals.filter(
    (goal) => originalQuarterOf(goal) === currentQuarter.label,
  );
  const allocatedGoals = currentQuarterGoals.filter(
    (goal) => !["rejected", "cancelled"].includes(statusOf(goal)),
  );
  const currentQuarterPerformance =
    calculateQuarterAllocationAndAchievement(allocatedGoals);
  const { allocatedPercentage, achievedPercentage, performancePercentage } =
    currentQuarterPerformance;

  const statusGroups = {
    Draft: ["draft"],
    "Pending approval": [
      "submitted",
      "manager approved",
      "hod approved",
      "reviewed by hod",
      "review by business head",
    ],
    Approved: ["approved", "business head approved", "running"],
    "Pending completion": ["completion submitted"],
    Rejected: ["rejected"],
    Completed: ["completed"],
  };
  const goalStatusCounts = Object.fromEntries(
    Object.entries(statusGroups).map(([label, statuses]) => [
      label,
      goals.filter((goal) => statuses.includes(statusOf(goal))).length,
    ]),
  );

  const quarterPeriods = [];
  let period = currentQuarter;
  for (let index = 0; index < 4; index += 1) {
    quarterPeriods.unshift(period);
    const quarterStart = getQuarterStartDate(period.quarterEndDate);
    quarterStart.setDate(quarterStart.getDate() - 1);
    period = getFiscalQuarter(quarterStart);
  }
  const includedQuarterLabels = new Set(
    quarterPeriods.map((quarter) => quarter.label),
  );
  for (const goal of goals) {
    const quarterMatch = /^Q([1-4])-(\d{4})$/.exec(originalQuarterOf(goal));
    if (!quarterMatch) continue;

    const quarterNumber = Number(quarterMatch[1]);
    const fiscalYear = Number(quarterMatch[2]);
    const quarterEndMonth = [5, 8, 11, 2][quarterNumber - 1];
    const quarterEndYear = fiscalYear - (quarterNumber < 4 ? 1 : 0);
    const goalQuarter = getFiscalQuarter(
      new Date(quarterEndYear, quarterEndMonth, 1),
    );
    if (
      goalQuarter.quarterEndDate > currentQuarter.quarterEndDate &&
      !includedQuarterLabels.has(goalQuarter.label)
    ) {
      includedQuarterLabels.add(goalQuarter.label);
      quarterPeriods.push(goalQuarter);
    }
  }
  quarterPeriods.sort(
    (left, right) => left.quarterEndDate - right.quarterEndDate,
  );
  const quarterHistory = quarterPeriods.map((quarter) => {
    const quarterGoals = goals.filter(
      (goal) => originalQuarterOf(goal) === quarter.label,
    );
    const quarterProgressGoals = quarterGoals;
    const allocated = quarterGoals.filter(
      (goal) => !["rejected", "cancelled"].includes(statusOf(goal)),
    );
    const allocatedIds = new Set(allocated.map((goal) => String(goal.GoalID)));
    const performance = calculateQuarterAllocationAndAchievement(
      quarterProgressGoals.filter((goal) =>
        allocatedIds.has(String(goal.GoalID)),
      ),
    );
    return {
      quarter: quarter.label,
      ...performance,
      completedGoals: quarterGoals.filter(
        (goal) => statusOf(goal) === "completed",
      ).length,
      carriedForwardGoals: quarterGoals.filter(isBroughtForward).length,
    };
  });

  const overdueGoals = goals
    .filter((goal) => {
      const timeline = parseDate(goal.Timeline);
      return (
        statusOf(goal) !== "rejected" &&
        !["completion submitted", "completed", "cancelled"].includes(
          statusOf(goal),
        ) &&
        timeline &&
        timeline < today
      );
    })
    .map((goal) => ({ ...goal, AttentionReason: "Overdue" }));
  const needsAttention = overdueGoals.slice(0, 5);

  const upcomingDeadlines = goals
    .map((goal) => {
      const timeline = parseDate(goal.Timeline);
      return timeline
        ? { goal, daysUntilDeadline: dayDifference(timeline) }
        : null;
    })
    .filter(
      (entry) =>
        entry &&
        entry.daysUntilDeadline >= 0 &&
        entry.daysUntilDeadline <= 14 &&
        !["completed", "cancelled"].includes(statusOf(entry.goal)),
    )
    .sort((a, b) => a.daysUntilDeadline - b.daysUntilDeadline)
    .slice(0, 5)
    .map(({ goal, daysUntilDeadline }) => ({
      ...goal,
      DaysUntilDeadline: daysUntilDeadline,
    }));

  return {
    currentQuarterWeightage: {
      quarter: currentQuarter.label,
      goalCount: allocatedGoals.length,
      quarterGoalCount: allocatedGoals.length,
      allocated: allocatedPercentage,
      achieved: achievedPercentage,
      performancePercentage,
      unallocated: Math.max(0, 100 - allocatedPercentage),
      allocatedPercentage,
      achievedPercentage,
      unallocatedPercentage: Math.max(0, 100 - allocatedPercentage),
    },
    goalStatusCounts,
    subGoalStatusCounts: {
      completed: currentQuarterGoals.reduce(
        (total, goal) => total + Number(goal.CompletedSubGoalCount || 0),
        0,
      ),
      pending: currentQuarterGoals.reduce(
        (total, goal) => total + Number(goal.PendingSubGoalCount || 0),
        0,
      ),
    },
    needsAttention,
    upcomingDeadlines,
    quarterHistory,
  };
};

const getGoals = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;
  const { quarter, status } = req.query;

  try {
    const pool = await poolPromise;
    let query = `
              SELECT g.*, u.Username, u.FirstName, u.LastName,
                CAST(CASE WHEN g.UserID = @UserID THEN 1 ELSE 0 END AS BIT) AS IsGoalOwner,
                -- Feeds the achieved % in calculateQuarterAllocationAndAchievement.
                -- A goal earns its full weightage only once completion is approved;
                -- sub-goal weightage is not used for scoring.
                CAST(CASE WHEN g.GoalStatus = 'Completed' THEN 100 ELSE 0 END AS DECIMAL(5,2))
                  AS SubGoalCompletionPercentage,
                progress.CompletedSubGoalCount,
                progress.PendingSubGoalCount,
                progress.TotalSubGoalCount
            FROM dbo.Goals g
            JOIN dbo.Users u ON g.UserID = u.UserID
            OUTER APPLY (
              -- Sub-goals are Pending or Completed; legacy 'In Progress' /
              -- 'Cancelled' rows count as Pending.
              SELECT
                ISNULL(SUM(CASE WHEN sg.Status = 'Completed' THEN 1 ELSE 0 END), 0) AS CompletedSubGoalCount,
                COUNT(sg.SubGoalID) AS TotalSubGoalCount,
                ISNULL(SUM(CASE WHEN sg.Status <> 'Completed' THEN 1 ELSE 0 END), 0) AS PendingSubGoalCount
              FROM dbo.GoalSubGoals sg
              WHERE sg.GoalID = g.GoalID
            ) progress
            WHERE g.UserID = @UserID
    `;

    const request = pool.request();
    request.input("UserID", sql.Int, userId);

    if (quarter) {
      query += ` AND g.Quarter = @Quarter`;
      request.input("Quarter", sql.VarChar, quarter);
    }

    if (status) {
      query += ` AND ${goalStatusFilterSql("g", status)}`;
      request.input("Status", sql.VarChar, status);
    }

    query += ` ORDER BY g.CreatedDate DESC`;

    const result = await request.query(query);
    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      data: result.recordset,
      summary: getEmployeeDashboardSummary(result.recordset),
    });
  } catch (error) {
    console.error("Get Goals Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching goals.",
      errors: error.message,
    });
  }
};

// Per-quarter summary of the employee's goals for the current fiscal year.
// A goal belongs to its start quarter (Goals.Quarter) and is allocated there
// once approved. A goal whose End Date is in a later quarter than its start
// quarter is brought forward (calculated, no user action); one completed
// after its own quarter counts as brought forward achieved in the quarter
// the user marked it complete, not as Achieved in its own quarter.
// Overdue: this quarter's goals whose End Date has passed and that are not
// marked complete (count and weightage).
// Overdue achieved / Brought forward overdue achieved: weightage of goals
// completed in this quarter in those Final Evaluation categories
// (evaluationCategory), so they match the Final Evaluation figures.
// "Earlier" is decided by QuarterEndDate, never by comparing quarter labels.
const getMyQuarterSummary = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;

  try {
    const pool = await poolPromise;
    const currentQuarter = getFiscalQuarterBounds();
    const fiscalYearQuarters = getFiscalYearQuarters();

    const request = pool
      .request()
      .input("UserID", sql.Int, userId)
      .input("Today", sql.Date, formatLocalDateKey(new Date()));
    fiscalYearQuarters.forEach((quarter, index) => {
      request
        .input(`Q${index}Label`, sql.VarChar, quarter.label)
        .input(`Q${index}Start`, sql.Date, quarter.startKey)
        .input(`Q${index}End`, sql.Date, quarter.endKey);
    });
    const quarterRows = fiscalYearQuarters
      .map((_, index) => `(@Q${index}Label, @Q${index}Start, @Q${index}End)`)
      .join(",\n                ");

    const result = await request.query(`
      WITH FiscalQuarters AS (
        SELECT Label, StartDate, EndDate
        FROM (VALUES
                ${quarterRows}
        ) quarters(Label, StartDate, EndDate)
      )
      SELECT q.Label, q.EndDate,
             ISNULL(own.Allocated, 0) AS Allocated,
             ISNULL(own.Achieved, 0) AS Achieved,
             ISNULL(own.CompletedCount, 0) AS CompletedCount,
             ISNULL(own.CountedGoalCount, 0) AS CountedGoalCount,
             ISNULL(broughtForward.Achieved, 0) AS BroughtForwardAchieved,
             ISNULL(overdue.OverdueCount, 0) AS OverdueCount,
             ISNULL(overdue.OverdueWeightage, 0) AS OverdueWeightage,
             ISNULL(lateCompleted.OverdueAchieved, 0) AS OverdueAchieved,
             ISNULL(lateCompleted.BroughtForwardOverdueAchieved, 0) AS BroughtForwardOverdueAchieved
      FROM FiscalQuarters q
      -- Rules: constants/goalQuarterRules.js
      OUTER APPLY (
        SELECT SUM(g.Weightage) AS Allocated,
               SUM(${ownAchievedWeightage("g")}) AS Achieved,
               SUM(CASE WHEN g.GoalStatus = 'Completed' THEN 1 ELSE 0 END) AS CompletedCount,
               COUNT(*) AS CountedGoalCount
        FROM dbo.Goals g
        WHERE g.UserID = @UserID
          AND g.Quarter = q.Label
          AND ${isAllocatedGoal("g")}
      ) own
      OUTER APPLY (
        SELECT SUM(COALESCE(g.AchievedWeightage, 0)) AS Achieved
        FROM dbo.Goals g
        WHERE g.UserID = @UserID
          AND ${isBroughtForwardAchieved("g", "q.StartDate", "q.EndDate")}
      ) broughtForward
      OUTER APPLY (
        SELECT COUNT(*) AS OverdueCount, SUM(g.Weightage) AS OverdueWeightage
        FROM dbo.Goals g
        WHERE g.UserID = @UserID
          AND g.Quarter = q.Label
          AND ${isOverdueGoal("g", "@Today")}
      ) overdue
      OUTER APPLY (
        SELECT SUM(CASE WHEN c.Category = 'OverdueAchieved' THEN c.Weightage ELSE 0 END) AS OverdueAchieved,
               SUM(CASE WHEN c.Category = 'BroughtForwardOverdue' THEN c.Weightage ELSE 0 END) AS BroughtForwardOverdueAchieved
        FROM dbo.Goals g
        CROSS APPLY (
          SELECT ${evaluationCategory("g", "q.StartDate")} AS Category,
                 COALESCE(g.AchievedWeightage, g.Weightage, 0) AS Weightage
        ) c
        WHERE g.UserID = @UserID
          AND ${isCompletedWithin("g", "q.StartDate", "q.EndDate")}
      ) lateCompleted
      ORDER BY q.EndDate
    `);

    const roundPercent = (value) => Math.round(Number(value || 0) * 100) / 100;

    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      data: {
        fiscalYear: currentQuarter.label.slice(-4),
        currentQuarter: currentQuarter.label,
        quarters: result.recordset.map((row) => {
          const quarterEndDate = toDateKey(row.EndDate);
          return {
            quarter: row.Label,
            quarterEndDate,
            isFuture: quarterEndDate > currentQuarter.endKey,
            allocated: roundPercent(row.Allocated),
            achieved: roundPercent(row.Achieved),
            broughtForwardAchieved: roundPercent(row.BroughtForwardAchieved),
            completedCount: row.CompletedCount,
            countedGoalCount: row.CountedGoalCount,
            overdueCount: row.OverdueCount,
            overdueWeightage: roundPercent(row.OverdueWeightage),
            overdueAchieved: roundPercent(row.OverdueAchieved),
            broughtForwardOverdueAchieved: roundPercent(
              row.BroughtForwardOverdueAchieved,
            ),
          };
        }),
      },
    });
  } catch (error) {
    console.error("Get Quarter Summary Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching your quarterly goals.",
      errors: error.message,
    });
  }
};

// The goals behind one row of the quarter summary, for an employee (default:
// the caller). The WHERE clauses repeat getMyQuarterSummary's exactly, so the
// totals returned here always equal that row's figures.
//   ownGoals:      Allocated / Achieved / Completed
//   overdue:       this quarter's goals past their End Date, not marked complete
//   broughtForward: Brought forward achieved (completed in this quarter)
// Rules live in constants/goalQuarterRules.js: a brought-forward goal
// completed after its quarter ended adds nothing to Achieved (it is counted
// only as brought forward achieved where it was completed).
// achievementRule=evaluation (Final Evaluation / Team Reports, Manager/HOD/
// CFO only) also returns `evaluation`: the goals completed in this quarter
// grouped into the four Final Evaluation categories, plus this quarter's
// overdue (not marked complete) goals.
const getQuarterGoalDetails = async (req, res) => {
  const requesterId = req.user?.UserID || req.user?.userId;
  const targetUserId =
    req.query.userId == null ? Number(requesterId) : Number(req.query.userId);
  const isEvaluationView = req.query.achievementRule === "evaluation";
  const quarterBounds = getFiscalQuarterBoundsFromLabel(req.query.quarter);

  if (!quarterBounds) {
    return res
      .status(400)
      .json({
        success: false,
        message: "A valid quarter such as Q3-2027 is required.",
      });
  }
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid employee." });
  }

  try {
    const pool = await poolPromise;
    if (
      (isEvaluationView && Number(requesterId) === targetUserId) ||
      !(await canAccessEvaluation(pool, requesterId, targetUserId))
    ) {
      return res.status(403).json({
        success: false,
        message: "You do not have access to this employee's goals.",
      });
    }

    const result = await pool
      .request()
      .input("UserID", sql.Int, targetUserId)
      .input("Quarter", sql.VarChar, quarterBounds.label)
      .input("QStart", sql.Date, quarterBounds.startKey)
      .input("QEnd", sql.Date, quarterBounds.endKey)
      .input("Today", sql.Date, formatLocalDateKey(new Date())).query(`
        SELECT g.GoalID, g.GoalNumber, g.GoalTitle, g.Weightage,
               g.AchievedWeightage, g.Timeline, g.GoalStatus,
               g.CompletedDate, g.CompletionRemark, g.Quarter,
               g.QuarterEndDate,
               ${completionMarkedDate("g")} AS CompletionMarkedDate,
               progress.CompletedSubGoalCount, progress.TotalSubGoalCount,
               ${ownAchievedWeightage("g")} AS OwnAchievedWeightage,
               CASE WHEN g.Quarter = @Quarter
                     AND ${isAllocatedGoal("g")}
                    THEN 1 ELSE 0 END AS IsOwnGoal,
               CASE WHEN g.Quarter = @Quarter
                     AND ${isOverdueGoal("g", "@Today")}
                    THEN 1 ELSE 0 END AS IsOverdue,
               CASE WHEN ${isBroughtForwardAchieved("g", "@QStart", "@QEnd")}
                    THEN 1 ELSE 0 END AS IsBroughtForwardAchieved
        FROM dbo.Goals g
        OUTER APPLY (
          SELECT ISNULL(SUM(CASE WHEN sg.Status = 'Completed' THEN 1 ELSE 0 END), 0) AS CompletedSubGoalCount,
                 COUNT(sg.SubGoalID) AS TotalSubGoalCount
          FROM dbo.GoalSubGoals sg
          WHERE sg.GoalID = g.GoalID
        ) progress
        WHERE g.UserID = @UserID
          AND (
            (g.Quarter = @Quarter AND ${isAllocatedGoal("g")})
            OR ${isBroughtForwardAchieved("g", "@QStart", "@QEnd")}
          )
        ORDER BY g.GoalNumber, g.GoalID
      `);

    const roundPercent = (value) => Math.round(Number(value || 0) * 100) / 100;
    const sumBy = (rows, pick) =>
      roundPercent(
        rows.reduce((total, row) => total + Number(pick(row) || 0), 0),
      );

    const toGoal = (row) => {
      const timelineKey = toDateKey(row.Timeline);
      const quarterEndKey = toDateKey(row.QuarterEndDate);
      return {
        goalId: row.GoalID,
        goalNumber: row.GoalNumber,
        title: row.GoalTitle,
        weightage: roundPercent(row.Weightage),
        endDate: timelineKey,
        status: row.GoalStatus,
        completedDate: toDateKey(row.CompletedDate),
        completionRemark: row.CompletionRemark || null,
        fromQuarter: row.Quarter,
        // End Date in a later quarter than the start quarter: brought
        // forward to that quarter. (Date keys compare correctly as strings;
        // quarter labels do not.)
        movedToQuarter:
          timelineKey && quarterEndKey && timelineKey > quarterEndKey
            ? getFiscalQuarter(timelineKey).label
            : null,
        completionMarkedDate: toDateKey(row.CompletionMarkedDate),
        completedSubGoals: Number(row.CompletedSubGoalCount || 0),
        totalSubGoals: Number(row.TotalSubGoalCount || 0),
      };
    };

    const ownRows = result.recordset.filter((row) => row.IsOwnGoal === 1);
    const overdueRows = result.recordset.filter((row) => row.IsOverdue === 1);
    const achievedRows = result.recordset.filter(
      (row) => row.IsBroughtForwardAchieved === 1,
    );

    // Final Evaluation categories: goals whose completion was marked in this
    // quarter and approved, grouped by category; plus this quarter's goals
    // that are overdue (End Date passed, not marked complete).
    let evaluation;
    if (isEvaluationView) {
      const evaluationResult = await pool
        .request()
        .input("UserID", sql.Int, targetUserId)
        .input("Quarter", sql.VarChar, quarterBounds.label)
        .input("QStart", sql.Date, quarterBounds.startKey)
        .input("QEnd", sql.Date, quarterBounds.endKey)
        .input("Today", sql.Date, formatLocalDateKey(new Date())).query(`
          SELECT g.GoalID, g.GoalNumber, g.GoalTitle, g.Weightage,
                 g.AchievedWeightage, g.Timeline, g.GoalStatus,
                 g.CompletedDate, g.CompletionRemark, g.Quarter,
                 g.QuarterEndDate,
                 ${completionMarkedDate("g")} AS CompletionMarkedDate,
                 progress.CompletedSubGoalCount, progress.TotalSubGoalCount,
                 ${daysLateSql("g")} AS DaysLate,
                 ${fullCreditSql("g")} AS FullCredit,
                 ${lateAdjustedCreditSql("g")} AS LateAdjustedCredit,
                 CASE WHEN ${isCompletedWithin("g", "@QStart", "@QEnd")}
                      THEN ${evaluationCategory("g", "@QStart")}
                      WHEN g.Quarter = @Quarter AND ${isOverdueGoal("g", "@Today")}
                      THEN 'Overdue'
                 END AS EvaluationCategory
          FROM dbo.Goals g
          OUTER APPLY (
            SELECT ISNULL(SUM(CASE WHEN sg.Status = 'Completed' THEN 1 ELSE 0 END), 0) AS CompletedSubGoalCount,
                   COUNT(sg.SubGoalID) AS TotalSubGoalCount
            FROM dbo.GoalSubGoals sg
            WHERE sg.GoalID = g.GoalID
          ) progress
          WHERE g.UserID = @UserID
            AND (
              ${isCompletedWithin("g", "@QStart", "@QEnd")}
              OR (g.Quarter = @Quarter AND ${isOverdueGoal("g", "@Today")})
            )
          ORDER BY g.GoalNumber, g.GoalID
        `);
      const rowsIn = (category) =>
        evaluationResult.recordset.filter(
          (row) => row.EvaluationCategory === category,
        );
      // Carried-in goals: from an earlier start quarter and still open when
      // this quarter began (not marked complete and approved before it),
      // whether or not they were completed in this quarter. Their weightage
      // per category is that category's total (the Quarter Score adds it to
      // the denominator). Achieved is the part completed in this quarter;
      // the rest are listed as pending (contribute 0) so the section shows
      // every goal behind its total.
      const carriedInResult = await pool
        .request()
        .input("UserID", sql.Int, targetUserId)
        .input("QStart", sql.Date, quarterBounds.startKey)
        .input("QEnd", sql.Date, quarterBounds.endKey).query(`
          SELECT g.GoalID, g.GoalNumber, g.GoalTitle, g.Weightage,
                 g.AchievedWeightage, g.Timeline, g.GoalStatus,
                 g.CompletedDate, g.CompletionRemark, g.Quarter,
                 g.QuarterEndDate,
                 ${completionMarkedDate("g")} AS CompletionMarkedDate,
                 progress.CompletedSubGoalCount, progress.TotalSubGoalCount,
                 CASE WHEN ${isBroughtForwardGoal("g")} AND g.Timeline >= @QStart
                        THEN 'BroughtForward'
                      WHEN ${isBroughtForwardGoal("g")}
                        THEN 'BroughtForwardOverdue'
                      ELSE 'OverdueAchieved'
                 END AS CarriedInCategory,
                 CASE WHEN ${isCompletedWithin("g", "@QStart", "@QEnd")}
                      THEN 1 ELSE 0 END AS IsCompletedInQuarter
          FROM dbo.Goals g
          OUTER APPLY (
            SELECT ISNULL(SUM(CASE WHEN sg.Status = 'Completed' THEN 1 ELSE 0 END), 0) AS CompletedSubGoalCount,
                   COUNT(sg.SubGoalID) AS TotalSubGoalCount
            FROM dbo.GoalSubGoals sg
            WHERE sg.GoalID = g.GoalID
          ) progress
          WHERE g.UserID = @UserID
            AND ${isAllocatedGoal("g")}
            AND g.QuarterEndDate < @QStart
            AND NOT (
              g.GoalStatus = 'Completed'
              AND ${completionMarkedDate("g")} < @QStart
            )
          ORDER BY g.GoalNumber, g.GoalID
        `);
      const carriedInRows = (category) =>
        carriedInResult.recordset.filter(
          (row) => row.CarriedInCategory === category,
        );
      const totals = {
        BroughtForwardTotal: sumBy(
          carriedInRows("BroughtForward"),
          (row) => row.Weightage,
        ),
        BroughtForwardOverdueTotal: sumBy(
          carriedInRows("BroughtForwardOverdue"),
          (row) => row.Weightage,
        ),
        OverdueAchievedTotal: sumBy(
          carriedInRows("OverdueAchieved"),
          (row) => row.Weightage,
        ),
      };
      // Still pending in this quarter (not completed within it).
      const pendingCarriedIn = (category) =>
        carriedInRows(category)
          .filter((row) => row.IsCompletedInQuarter !== 1)
          .map((row) => ({ ...toGoal(row), pending: true }));

      // Completed goals carry their late-completion figures (credit is the
      // goal % after the deduction in constants/lateCompletion.js; sent
      // unrounded, rounded for display on the page).
      const toCompletedGoal = (row) => ({
        ...toGoal(row),
        daysLate: Number(row.DaysLate || 0),
        fullCredit: Number(row.FullCredit || 0),
        credit: Number(row.LateAdjustedCredit || 0),
      });
      const categoryOf = (category, total) => {
        const rows = rowsIn(category);
        return {
          goals: [
            ...rows.map(toCompletedGoal),
            ...(total === undefined ? [] : pendingCarriedIn(category)),
          ],
          weightage: sumBy(rows, (row) => row.LateAdjustedCredit),
          ...(total === undefined ? {} : { total: roundPercent(total) }),
        };
      };
      evaluation = {
        achieved: categoryOf("Achieved"),
        broughtForward: categoryOf(
          "BroughtForward",
          totals.BroughtForwardTotal,
        ),
        broughtForwardOverdue: categoryOf(
          "BroughtForwardOverdue",
          totals.BroughtForwardOverdueTotal,
        ),
        overdueAchieved: categoryOf(
          "OverdueAchieved",
          totals.OverdueAchievedTotal,
        ),
        overdue: {
          goals: rowsIn("Overdue").map(toGoal),
          weightage: sumBy(rowsIn("Overdue"), (row) => row.Weightage),
        },
      };
    }

    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      data: {
        quarter: quarterBounds.label,
        ...(evaluation ? { evaluation } : {}),
        ownGoals: {
          goals: ownRows.map(toGoal),
          allocated: sumBy(ownRows, (row) => row.Weightage),
          achieved: sumBy(ownRows, (row) => row.OwnAchievedWeightage),
          completedCount: ownRows.filter(
            (row) => row.GoalStatus === "Completed",
          ).length,
        },
        overdue: {
          goals: overdueRows.map(toGoal),
          weightage: sumBy(overdueRows, (row) => row.Weightage),
        },
        broughtForward: {
          goals: achievedRows.map(toGoal),
          achieved: sumBy(achievedRows, (row) => row.AchievedWeightage),
        },
      },
    });
  } catch (error) {
    console.error("Get Quarter Goal Details Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching the quarter's goals.",
      errors: error.message,
    });
  }
};

const getJointAccountabilityUsers = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;

  try {
    const pool = await poolPromise;
    // Every active user (any department), except the goal owner.
    const result = await pool.request().input("UserID", sql.Int, userId).query(`
        SELECT u.UserID, u.FirstName, u.LastName, u.Designation
        FROM dbo.Users u
        WHERE u.UserID <> @UserID
          AND u.IsActive = 1
        ORDER BY u.FirstName, u.LastName
      `);

    return res.status(200).json({ success: true, data: result.recordset });
  } catch (error) {
    console.error("Get Joint Accountability Users Error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load users.",
      errors: error.message,
    });
  }
};

const getAllEmployeeGoals = async (req, res) => {
  try {
    const role = (req.user?.Role || req.user?.role || "").toUpperCase();

    if (role !== "CFO" && role !== "BUSINESSHEAD" && role !== "ADMIN") {
      return res
        .status(403)
        .json({ success: false, message: "Not authorized." });
    }

    const managerId = req.user?.UserID || req.user?.userId;
    const { quarter, status } = req.query;
    const pool = await poolPromise;
    const request = pool.request();
    request.input("ManagerID", sql.Int, managerId);
    request.input("RequesterRole", sql.VarChar, role);

    let query = `
            SELECT u.UserID, u.FirstName, u.LastName, u.Designation, u.Role,
                   g.GoalID, g.GoalTitle, g.GoalStatus, g.CompletionRemark, g.CreatedDate, g.ModifiedDate, g.ApprovedDate, g.Quarter,
                     CASE WHEN @RequesterRole IN ('CFO', 'ADMIN') OR (
                       u.BusinessHeadID = @ManagerID
                       AND (
                           (u.ReportingManagerID IS NULL AND u.HODID IS NULL)
                           OR u.ReportingManagerID = @ManagerID
                           OR u.HODID = @ManagerID
                       )
                   ) THEN 1 ELSE 0 END AS InApprovalScope
            FROM dbo.Users u
            JOIN dbo.Goals g ON g.UserID = u.UserID
            WHERE u.IsActive = 1
              AND (
                g.GoalStatus IN (
                  'HOD Approved',
                  'Manager Approved',
                  'Reviewed By HOD',
                  'Review By Business Head',
                  'Business Head Approved',
                  'Approved',
                  'Completion Submitted',
                  'Completed'
                )
                -- Submitted goals of the requester's direct reports (no
                -- Reporting Manager or HOD): they wait for the CFO alone.
                OR (
                  g.GoalStatus = 'Submitted'
                  AND u.ReportingManagerID IS NULL
                  AND u.HODID IS NULL
                  AND u.BusinessHeadID = @ManagerID
                )
              )
    `;

    if (quarter) {
      query += ` AND g.Quarter = @Quarter`;
      request.input("Quarter", sql.VarChar, quarter);
    }

    if (status) {
      // On this screen the only Submitted goals are the direct reports'
      // above, which also wait for the CFO.
      query +=
        status === PENDING_CFO_APPROVAL_STATUS
          ? ` AND (${goalStatusFilterSql("g", status)} OR g.GoalStatus = 'Submitted')`
          : ` AND ${goalStatusFilterSql("g", status)}`;
      request.input("Status", sql.VarChar, status);
    }

    query += ` ORDER BY g.CreatedDate DESC`;

    const result = await request.query(query);

    return res.status(200).json({
      success: true,
      data: result.recordset.map((goal) => ({
        ...goal,
        ApprovalWindowExempt: isGoLiveOpenQuarter(goal.Quarter),
      })),
    });
  } catch (error) {
    console.error("Get All Employee Goals Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: error.message });
  }
};

const getTeamGoals = async (req, res) => {
  try {
    const requesterId = req.user?.UserID || req.user?.userId;
    const role = String(req.user?.Role || req.user?.role || "")
      .trim()
      .toUpperCase();
    const { quarter, status } = req.query;

    const allowedRoles = ["MANAGER", "HOD", "BUSINESSHEAD", "CFO", "ADMIN"];
    if (!allowedRoles.includes(role)) {
      return res
        .status(403)
        .json({ success: false, message: "Not authorized." });
    }

    const pool = await poolPromise;
    const request = pool.request();
    request.input("RequesterID", sql.Int, requesterId);

    let scopeCondition;
    if (role === "CFO" || role === "ADMIN") {
      scopeCondition = "1 = 1"; // company-wide visibility
    } else if (role === "BUSINESSHEAD") {
      scopeCondition = "u.BusinessHeadID = @RequesterID";
    } else if (role === "HOD") {
      scopeCondition = "u.HODID = @RequesterID";
    } else {
      // MANAGER
      scopeCondition = "u.ReportingManagerID = @RequesterID";
    }

    let query = `
            SELECT g.*, u.FirstName, u.LastName, u.Designation, u.Role AS EmployeeRole
            FROM dbo.Goals g
            JOIN dbo.Users u ON g.UserID = u.UserID
            WHERE u.IsActive = 1
              AND ${scopeCondition}
              AND u.UserID <> @RequesterID
    `;

    if (quarter) {
      query += ` AND g.Quarter = @Quarter`;
      request.input("Quarter", sql.VarChar, quarter);
    }

    if (status) {
      query += ` AND ${goalStatusFilterSql("g", status)}`;
      request.input("Status", sql.VarChar, status);
    }

    query += ` ORDER BY u.FirstName, u.LastName, g.CreatedDate DESC`;

    const result = await request.query(query);

    return res.status(200).json({
      success: true,
      data: result.recordset,
    });
  } catch (error) {
    console.error("Get Team Goals Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching team goals.",
      errors: error.message,
    });
  }
};

// 2. Get Single Goal with Sub-Goals & History
const getGoalById = async (req, res) => {
  const { id } = req.params;

  try {
    const pool = await poolPromise;

    const goalResult = await pool.request().input("GoalID", sql.BigInt, id)
      .query(`
        SELECT TOP 1 g.*, owner.FirstName AS OwnerFirstName,
          owner.LastName AS OwnerLastName
        FROM dbo.Goals g
        LEFT JOIN dbo.Users owner ON owner.UserID = g.UserID
        WHERE g.GoalID = @GoalID
      `);

    if (goalResult.recordset.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Goal not found." });
    }

    const goal = goalResult.recordset[0];
    const requesterUserId = req.user?.UserID || req.user?.userId;
    const requesterResult = await pool
      .request()
      .input("UserID", sql.Int, requesterUserId)
      .query(
        "SELECT Role FROM dbo.Users WHERE UserID = @UserID AND IsActive = 1",
      );
    if (requesterResult.recordset.length === 0) {
      return res.status(403).json({
        success: false,
        message: "Your account is not authorized to view goals.",
      });
    }
    const requesterRole = String(requesterResult.recordset[0].Role || "")
      .trim()
      .toUpperCase();

    // A goal URL is not an authorization mechanism.  Restrict its details
    // to the owner, people explicitly assigned in the owner's reporting
    // hierarchy, and company-wide CFO/Admin users.
    const ownerHierarchy = await getUserContact(pool, goal.UserID);
    const assignedApproverIds = ownerHierarchy
      ? [
          ownerHierarchy.ReportingManagerID,
          ownerHierarchy.HODID,
          ownerHierarchy.BusinessHeadID,
        ]
          .filter(
            (approverId) => approverId !== null && approverId !== undefined,
          )
          .map(Number)
      : [];
    // The requester's own joint rows on this goal: the main goal and/or
    // individual sub-goals.
    const jointAssignments =
      await jointAccountabilityModel.getUserJointAssignmentsForGoal(
        id,
        requesterUserId,
      );
    const isJointParticipant = jointAssignments.length > 0;
    const jointAssignment =
      jointAssignments.find((row) => row.SubGoalID === null) ||
      jointAssignments[0] ||
      null;
    const canViewGoalOtherwise =
      Number(requesterUserId) === Number(goal.UserID) ||
      ["CFO", "ADMIN"].includes(requesterRole) ||
      assignedApproverIds.includes(Number(requesterUserId));
    const canViewGoal = canViewGoalOtherwise || isJointParticipant;
    // Someone who can see this goal only because they are a joint user on
    // some of its sub-goals sees just those sub-goals.
    const isSubGoalJointOnly =
      !canViewGoalOtherwise &&
      isJointParticipant &&
      jointAssignments.every((row) => row.SubGoalID !== null);
    const jointSubGoalIds = new Set(
      jointAssignments
        .filter((row) => row.SubGoalID !== null)
        .map((row) => String(row.SubGoalID)),
    );

    if (!canViewGoal) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to view this goal.",
      });
    }

    const subGoalsResult = await pool
      .request()
      .input("GoalID", sql.BigInt, id)
      .query(
        "SELECT * FROM dbo.GoalSubGoals WHERE GoalID = @GoalID ORDER BY SubGoalNo, SubGoalID",
      );

    const historyResult = await pool
      .request()
      .input("GoalID", sql.BigInt, id)
      .query(
        "SELECT h.*, u.FirstName, u.LastName FROM dbo.GoalHistory h LEFT JOIN dbo.Users u ON h.PerformedBy = u.UserID WHERE h.GoalID = @GoalID ORDER BY h.PerformedDate DESC",
      );

    // Manager/HOD and CFO/Business Head reviews, oldest first.
    const reviewsResult = await pool.request().input("GoalID", sql.BigInt, id)
      .query(`
        SELECT r.ReviewerType, r.Quarter, r.Rating, r.Comments, r.ReviewedBy,
               r.ReviewedDate, u.FirstName, u.LastName, u.Role
        FROM (
          SELECT 'Manager/HOD' AS ReviewerType, Quarter, Rating, Comments,
                 ReviewedBy, ReviewedDate
          FROM dbo.HODRatings
          WHERE GoalID = @GoalID
          UNION ALL
          SELECT 'Business Head/CFO', Quarter, Rating, Comments,
                 ReviewedBy, ReviewedDate
          FROM dbo.BusinessHeadRatings
          WHERE GoalID = @GoalID
        ) r
        LEFT JOIN dbo.Users u ON u.UserID = r.ReviewedBy
        ORDER BY r.ReviewedDate
      `);
    const reviews = reviewsResult.recordset;

    const canApproveOrReject =
      (!isJointParticipant ||
        Number(requesterUserId) === Number(goal.UserID)) &&
      (requesterRole === "CFO" ||
        requesterRole === "ADMIN" ||
        (await canApproveOrRejectGoal(requesterUserId, goal.UserID)));
    const canManageJointAccountabilities =
      Number(requesterUserId) === Number(goal.UserID) ||
      (!isJointParticipant &&
        (["CFO", "ADMIN", "BUSINESSHEAD"].includes(requesterRole) ||
          (["HOD", "MANAGER"].includes(requesterRole) &&
            ownerHierarchy &&
            [ownerHierarchy.ReportingManagerID, ownerHierarchy.HODID].some(
              (approverId) => Number(approverId) === Number(requesterUserId),
            ))));

    // A sub-goal-only joint user does not get the main goal's weightage.
    const {
      Weightage: mainGoalWeightage,
      AchievedWeightage: mainGoalAchievedWeightage,
      ...goalWithoutWeightage
    } = goal;

    return res.status(200).json({
      success: true,
      data: {
        ...(isSubGoalJointOnly ? goalWithoutWeightage : goal),
        // Joint users who cannot manage the joint list (main-goal and
        // sub-goal joint users) get no joint names: the page already shows
        // them the goal owner at the top.
        JointAccountability:
          isJointParticipant && !canManageJointAccountabilities
            ? null
            : goal.JointAccountability,
        IsGoalOwner: Number(requesterUserId) === Number(goal.UserID),
        SubGoals: isSubGoalJointOnly
          ? subGoalsResult.recordset.filter((subGoal) =>
              jointSubGoalIds.has(String(subGoal.SubGoalID)),
            )
          : subGoalsResult.recordset,
        CompletionPercentage: getGoalCompletionPercentage(goal),
        History: isSubGoalJointOnly
          ? historyResult.recordset.map((row) => ({
              ...row,
              OldValue: stripMainGoalWeightageJson(row.OldValue),
              NewValue: stripMainGoalWeightageJson(row.NewValue),
            }))
          : historyResult.recordset,
        Reviews: reviews,
        HasReviewed: reviews.some(
          (review) => Number(review.ReviewedBy) === Number(requesterUserId),
        ),
        JointAccountabilities: canManageJointAccountabilities
          ? await jointAccountabilityModel.getJointAccountabilitiesByGoalId(id)
          : [],
        CanApproveOrReject: canApproveOrReject,
        // A Submitted goal goes to the RM/HOD first; the CFO acts on it only
        // when the employee has neither.
        OwnerHasFirstStageApprover: hasFirstStageApprover(ownerHierarchy),
        ApprovalWindowExempt: isGoLiveOpenQuarter(goal.Quarter),
        IsJointParticipant: isJointParticipant,
        IsSubGoalJointOnly: isSubGoalJointOnly,
        JointAssignments: jointAssignments,
        JointAccountabilityID: jointAssignment?.JointAccountabilityID || null,
        JointStatus: jointAssignment?.Status || null,
        ContributionNote: jointAssignment?.ContributionNote || null,
      },
    });
  } catch (error) {
    console.error("Get Goal By ID Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching goal.",
      errors: error.message,
    });
  }
};

const MAX_SUB_GOALS = 5;
const SUB_GOAL_STATUSES = ["Pending", "Completed"];

// Sub-goals are optional; only rows with a title are kept.
const getTitledSubGoals = (subGoals) =>
  (Array.isArray(subGoals) ? subGoals : []).filter((subGoal) =>
    String(subGoal?.SubGoalTitle ?? "").trim(),
  );

const getSubGoalCountError = (titledSubGoals) =>
  titledSubGoals.length > MAX_SUB_GOALS
    ? `A goal can have no more than ${MAX_SUB_GOALS} sub-goals.`
    : null;

const getSubGoalStatus = (status, fallback = "Pending") =>
  SUB_GOAL_STATUSES.includes(status) ? status : fallback;

// Sub-goals split their goal's weightage: when a goal has sub-goals their
// weightages must total exactly the goal's own weightage (e.g. a 25% goal's
// sub-goals must add up to 25%). Stored only; it does not feed goal scoring.
// An invalid goal weightage is reported by getGoalWeightageError, so the
// total is only checked against a valid one.
const getSubGoalWeightageError = (titledSubGoals, goalWeightage) => {
  if (titledSubGoals.length === 0) return null;

  const goalHundredths = getGoalWeightageError(goalWeightage)
    ? null
    : Math.round(Number(goalWeightage) * 100);
  const maxWeightage = goalHundredths === null ? 100 : goalHundredths / 100;

  let totalHundredths = 0;
  for (const subGoal of titledSubGoals) {
    const weightage = Number(subGoal?.Weightage);
    if (
      !Number.isFinite(weightage) ||
      weightage <= 0 ||
      weightage > maxWeightage
    ) {
      return `Each sub-goal needs a weightage greater than 0% and up to ${maxWeightage.toFixed(2)}%.`;
    }
    const hundredths = weightage * 100;
    if (Math.abs(hundredths - Math.round(hundredths)) > 1e-6) {
      return "Sub-goal weightage can have at most 2 decimal places.";
    }
    totalHundredths += Math.round(hundredths);
  }

  if (goalHundredths === null || totalHundredths === goalHundredths)
    return null;
  return `Sub-goal weightages must add up to exactly the goal weightage of ${(goalHundredths / 100).toFixed(2)}% (currently ${(totalHundredths / 100).toFixed(2)}%).`;
};

const getSubGoalValidationError = (titledSubGoals, goalWeightage) =>
  getSubGoalCountError(titledSubGoals) ||
  getSubGoalWeightageError(titledSubGoals, goalWeightage);

// Inserts a goal's sub-goals as SubGoalNo 1..n and returns their new
// SubGoalIDs in the same order. Status is never taken from the client: a new
// sub-goal starts Pending.
const insertSubGoals = async (transaction, goalId, validSubGoals) => {
  const subGoalIds = [];
  for (let i = 0; i < validSubGoals.length; i++) {
    subGoalIds.push(
      await insertSubGoalRow(transaction, goalId, validSubGoals[i], i + 1),
    );
  }
  return subGoalIds;
};

const insertSubGoalRow = async (transaction, goalId, sub, subGoalNo) => {
  const result = await new sql.Request(transaction)
    .input("GoalID", sql.BigInt, goalId)
    .input("SubGoalNo", sql.Int, subGoalNo)
    .input("SubGoalTitle", sql.NVarChar, sub.SubGoalTitle.trim())
    .input("SubGoalDescription", sql.NVarChar, sub.SubGoalDescription || null)
    .input("Weightage", sql.Decimal(5, 2), Number(sub.Weightage))
    .input("Target", sql.NVarChar, null)
    .input("Status", sql.VarChar, getSubGoalStatus(null)).query(`
        INSERT INTO dbo.GoalSubGoals (GoalID, SubGoalNo, SubGoalTitle, SubGoalDescription, Weightage, Target, Status, CreatedDate)
        OUTPUT INSERTED.SubGoalID
        VALUES (@GoalID, @SubGoalNo, @SubGoalTitle, @SubGoalDescription, @Weightage, @Target, @Status, GETDATE())
    `);
  return Number(result.recordset[0].SubGoalID);
};

// Makes a goal's sub-goals match `validSubGoals` (an empty list clears them)
// and returns their SubGoalIDs in order. A sub-goal resent with its
// SubGoalID is updated in place, so it keeps its SubGoalID, its status and
// its joint accountability rows; it is renumbered to its new position. New
// ones are inserted Pending. Removed ones are deleted together with their
// joint accountability rows.
const replaceSubGoals = async (transaction, goalId, validSubGoals) => {
  const existingSubGoalsResult = await new sql.Request(transaction)
    .input("GoalID", sql.BigInt, goalId)
    .query("SELECT SubGoalID FROM dbo.GoalSubGoals WHERE GoalID = @GoalID");
  const existingIds = new Set(
    existingSubGoalsResult.recordset.map((subGoal) =>
      String(subGoal.SubGoalID),
    ),
  );
  const keptIds = new Set();
  const subGoalIds = [];

  for (let i = 0; i < validSubGoals.length; i++) {
    const sub = validSubGoals[i];
    const subGoalId = String(sub.SubGoalID ?? "");
    if (existingIds.has(subGoalId) && !keptIds.has(subGoalId)) {
      keptIds.add(subGoalId);
      // Status outside SUB_GOAL_STATUSES falls back to Pending, as before.
      await new sql.Request(transaction)
        .input("GoalID", sql.BigInt, goalId)
        .input("SubGoalID", sql.BigInt, Number(subGoalId))
        .input("SubGoalNo", sql.Int, i + 1)
        .input("SubGoalTitle", sql.NVarChar, sub.SubGoalTitle.trim())
        .input(
          "SubGoalDescription",
          sql.NVarChar,
          sub.SubGoalDescription || null,
        )
        .input("Weightage", sql.Decimal(5, 2), Number(sub.Weightage)).query(`
          UPDATE dbo.GoalSubGoals
          SET SubGoalNo = @SubGoalNo, SubGoalTitle = @SubGoalTitle,
              SubGoalDescription = @SubGoalDescription, Weightage = @Weightage,
              Target = NULL,
              Status = CASE WHEN Status IN ('Pending', 'Completed') THEN Status ELSE 'Pending' END
          WHERE SubGoalID = @SubGoalID AND GoalID = @GoalID
        `);
      subGoalIds.push(Number(subGoalId));
    } else {
      subGoalIds.push(await insertSubGoalRow(transaction, goalId, sub, i + 1));
    }
  }

  const removedIds = [...existingIds]
    .filter((subGoalId) => !keptIds.has(subGoalId))
    .map(Number);
  await jointAccountabilityModel.deleteJointAccountabilitiesForSubGoals(
    transaction,
    goalId,
    removedIds,
  );
  for (const subGoalId of removedIds) {
    await new sql.Request(transaction)
      .input("GoalID", sql.BigInt, goalId)
      .input("SubGoalID", sql.BigInt, subGoalId)
      .query(
        "DELETE FROM dbo.GoalSubGoals WHERE SubGoalID = @SubGoalID AND GoalID = @GoalID",
      );
  }

  return subGoalIds;
};

// --- Joint accountability: main goal or one sub-goal -----------------------
// The client sends each joint row as { UserID, SubGoalNo, ContributionNote }
// where SubGoalNo is the sub-goal's 1-based position in the goal's sub-goal
// list (the titled sub-goals as saved), or empty/null for the main goal.
// Positions are used because new sub-goals have no SubGoalID until saved.

const getSelectedJointRows = (jointAccountabilities) =>
  (Array.isArray(jointAccountabilities) ? jointAccountabilities : [])
    .filter(
      (item) =>
        Number.isInteger(Number(item?.UserID)) && Number(item.UserID) > 0,
    )
    .map((item) => {
      const rawNo = item.SubGoalNo;
      const subGoalNo =
        rawNo === null ||
        rawNo === undefined ||
        rawNo === "" ||
        Number(rawNo) === 0
          ? null
          : Number(rawNo);
      return { ...item, UserID: Number(item.UserID), SubGoalNo: subGoalNo };
    });

// Validation message for the joint rows of one goal, or null.
//  - the goal owner cannot be their own joint user
//  - a sub-goal reference must point at an existing sub-goal
//  - a user is on the main goal OR on sub-goals, never both
//  - a user appears at most once on the main goal and once per sub-goal
//    (but may be on several sub-goals)
const getJointAccountabilityError = (
  jointAccountabilities,
  ownerUserId,
  subGoalCount,
) => {
  const rows = getSelectedJointRows(jointAccountabilities);
  const seen = new Set();
  const mainUsers = new Set();
  const subGoalUsers = new Set();

  for (const row of rows) {
    if (Number(row.UserID) === Number(ownerUserId)) {
      return "The goal owner cannot be added as their own joint accountability user.";
    }
    if (
      row.SubGoalNo !== null &&
      (!Number.isInteger(row.SubGoalNo) ||
        row.SubGoalNo < 1 ||
        row.SubGoalNo > subGoalCount)
    ) {
      return "A joint user is linked to a sub-goal that does not exist. Choose Main Goal or one of this goal's sub-goals.";
    }
    const key = `${row.UserID}:${row.SubGoalNo ?? "main"}`;
    if (seen.has(key)) {
      return row.SubGoalNo === null
        ? "The same employee is added more than once to the main goal."
        : `The same employee is added more than once to sub-goal ${row.SubGoalNo}.`;
    }
    seen.add(key);
    (row.SubGoalNo === null ? mainUsers : subGoalUsers).add(row.UserID);
  }

  for (const userId of mainUsers) {
    if (subGoalUsers.has(userId)) {
      return "An employee cannot be a joint user on both the main goal and a sub-goal of the same goal.";
    }
  }
  return null;
};

// Turns validated joint rows into rows with SubGoalID, using the goal's
// SubGoalIDs in position order.
const resolveJointAccountabilities = (jointAccountabilities, subGoalIds) =>
  getSelectedJointRows(jointAccountabilities).map((row) => ({
    ...row,
    SubGoalID: row.SubGoalNo === null ? null : subGoalIds[row.SubGoalNo - 1],
  }));

// A goal's stored SubGoalIDs in SubGoalNo order, inside `transaction`.
const getStoredSubGoalIds = async (transaction, goalId) => {
  const result = await new sql.Request(transaction)
    .input("GoalID", sql.BigInt, goalId)
    .query(
      "SELECT SubGoalID FROM dbo.GoalSubGoals WHERE GoalID = @GoalID ORDER BY SubGoalNo, SubGoalID",
    );
  return result.recordset.map((row) => Number(row.SubGoalID));
};

// Inserts one dbo.Goals row inside `transaction` and returns its GoalID.
// Dates are 'YYYY-MM-DD' keys; Quarter/QuarterEndDate come from StartDate.
const insertGoalRow = async (transaction, goal) => {
  const result = await new sql.Request(transaction)
    .input("UserID", sql.Int, goal.UserID)
    .input("GoalNumber", sql.Int, goal.GoalNumber)
    .input("GoalTitle", sql.NVarChar, goal.GoalTitle)
    .input("GoalDescription", sql.NVarChar, goal.GoalDescription || null)
    .input("Measurability", sql.NVarChar, goal.Measurability || null)
    .input(
      "JointAccountability",
      sql.NVarChar,
      goal.JointAccountability || null,
    )
    .input("Weightage", sql.Decimal(5, 2), goal.Weightage)
    .input("Priority", sql.VarChar, goal.Priority)
    .input("StartDate", sql.Date, goal.StartDate)
    .input("Timeline", sql.Date, goal.Timeline)
    .input("Quarter", sql.VarChar, goal.Quarter)
    .input("QuarterEndDate", sql.Date, goal.QuarterEndDate)
    .input("ValidationSource", sql.NVarChar, goal.ValidationSource || null)
    .input("CrossFunctionalGoal", sql.Bit, goal.CrossFunctionalGoal ? 1 : 0)
    .input("GoalCategory", sql.NVarChar, goal.GoalCategory || null)
    .input("GoalStatus", sql.VarChar, goal.GoalStatus)
    .input(
      "SubmittedDate",
      sql.DateTime,
      goal.GoalStatus === "Submitted" ? new Date() : null,
    ).query(`
            INSERT INTO dbo.Goals (
                UserID, GoalNumber, GoalTitle, GoalDescription, Measurability,
                JointAccountability, Weightage, Priority, StartDate, Timeline, Quarter, QuarterEndDate,
                ValidationSource, CrossFunctionalGoal, GoalCategory,
                GoalStatus, DraftVersion, SubmittedDate, CreatedDate
            )
            OUTPUT INSERTED.GoalID
            VALUES (
                @UserID, @GoalNumber, @GoalTitle, @GoalDescription, @Measurability,
                @JointAccountability, @Weightage, @Priority, @StartDate, @Timeline, @Quarter, @QuarterEndDate,
                @ValidationSource, @CrossFunctionalGoal, @GoalCategory,
                @GoalStatus, 1, @SubmittedDate, GETDATE()
            )
        `);
  return result.recordset[0].GoalID;
};

// Statuses that do not count towards a quarter's active 100% allocation.
const NON_ACTIVE_GOAL_STATUSES = ["Draft", "Rejected", "Cancelled"];
const FULL_ALLOCATION_HUNDREDTHS = 10000;

const toWeightageHundredths = (weightage) =>
  Math.round(Number(weightage || 0) * 100);

const formatWeightageHundredths = (hundredths) => (hundredths / 100).toFixed(2);

// Locks and returns all of a user's goals in a quarter, so allocation
// checks and the writes that follow see a stable set.
const lockUserQuarterGoals = async (transaction, userId, quarter) => {
  const result = await new sql.Request(transaction)
    .input("UserID", sql.Int, userId)
    .input("Quarter", sql.VarChar, quarter).query(`
      SELECT *
      FROM dbo.Goals WITH (UPDLOCK, HOLDLOCK)
      WHERE UserID = @UserID
        AND Quarter = @Quarter
    `);
  return result.recordset;
};

const getActiveWeightageHundredths = (goals) =>
  goals
    .filter((goal) => !NON_ACTIVE_GOAL_STATUSES.includes(goal.GoalStatus))
    .reduce((total, goal) => total + toWeightageHundredths(goal.Weightage), 0);

// Goals are added for the fiscal quarter after the current one.
const getTargetGoalQuarterBounds = () =>
  getFiscalQuarterBoundsFromLabel(
    getNextFiscalQuarter(getFiscalQuarter().quarterEndDate).label,
  );

const getGoalCreationWindowClosedMessage = (goalCreationWindow) =>
  `Goal creation is available only on days 1-7 of the last month of each quarter. This quarter's window is ${formatWindowDate(goalCreationWindow.startDate)} through ${formatWindowDate(goalCreationWindow.endDate)}.`;

const toEntryQuarterSummary = (bounds) => ({
  quarter: bounds.label,
  startDate: bounds.startKey,
  endDate: bounds.endKey,
});

// The quarter a goal-entry request adds goals for. A requested quarter must
// be one of the quarters open for entry now (go-live quarters, plus the
// normal target quarter during its window). Without one, the normal target
// quarter is used and the normal window applies, as before. Returns
// { bounds } or { status, message }.
const resolveGoalEntryQuarter = (requestedQuarter) => {
  const goalCreationWindow = getGoalCreationWindow();
  const requested = String(requestedQuarter ?? "").trim();

  if (!requested) {
    return goalCreationWindow.isOpen
      ? { bounds: getTargetGoalQuarterBounds() }
      : {
          status: 403,
          message: getGoalCreationWindowClosedMessage(goalCreationWindow),
        };
  }

  const openQuarters = getOpenGoalEntryQuarters();
  const bounds = openQuarters.find((quarter) => quarter.label === requested);
  if (bounds) return { bounds };

  return openQuarters.length === 0
    ? {
        status: 403,
        message: getGoalCreationWindowClosedMessage(goalCreationWindow),
      }
    : {
        status: 403,
        message: `Goals cannot be added for ${requested} now. Goal entry is open for ${openQuarters.map((quarter) => quarter.label).join(", ")}.`,
      };
};

// SMART Time-bound baseline. Goals in a go-live quarter are entered after
// their quarter has started or ended, so their End Date is measured from
// the Start Date instead of the creation date.
const getTimeBoundBaseline = (quarterLabel, startDateKey, createdDate) =>
  startDateKey && isGoLiveOpenQuarter(quarterLabel)
    ? startDateKey
    : createdDate;

// Goal-level completion used by the review window. Sub-goals do not drive
// it; a goal counts as 100% only once its completion has been approved.
const getGoalCompletionPercentage = (goal) =>
  goal?.GoalStatus === "Completed" ? 100 : 0;

// startKey/timelineKey are 'YYYY-MM-DD' strings (or null when invalid);
// bounds are the inclusive quarter bounds from getFiscalQuarterBounds.
const getGoalDateErrors = (startKey, timelineKey, bounds) => {
  const errors = {};
  if (!startKey) {
    errors.StartDate = "Start Date is required and must be a valid date.";
  } else if (startKey < bounds.startKey || startKey > bounds.endKey) {
    errors.StartDate = `Start Date must be within ${bounds.label} (${bounds.startKey} to ${bounds.endKey}).`;
  }

  if (!timelineKey) {
    errors.Timeline = "End Date is required and must be a valid date.";
  } else if (startKey && timelineKey < startKey) {
    errors.Timeline = "End Date must be on or after Start Date.";
  }

  return Object.keys(errors).length > 0 ? errors : null;
};

const isGoalReviewWindowOpen = (goal) => {
  if (!goal) return false;

  const completion = Number(
    goal.CompletionPercentage ?? goal.CompletionPct ?? 0,
  );
  if (Number.isFinite(completion) && completion >= 100) {
    return true;
  }

  const quarterEndDate = goal.QuarterEndDate || goal.QuarterEnd;
  if (!quarterEndDate) return false;

  const endDate = new Date(quarterEndDate);
  if (Number.isNaN(endDate.getTime())) return false;

  const reviewWindowStart = new Date(endDate);
  reviewWindowStart.setDate(endDate.getDate() - 10);

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return today >= reviewWindowStart;
};

// 3. Add Goal
const createGoal = async (req, res) => {
  const {
    GoalNumber,
    GoalTitle,
    GoalDescription,
    Measurability,
    JointAccountability,
    JointAccountabilities,
    Weightage,
    Priority,
    StartDate,
    Timeline,
    ValidationSource,
    CrossFunctionalGoal,
    GoalCategory,
    GoalStatus,
    SubGoals,
    Quarter,
  } = req.body;

  const userId = req.user?.UserID || req.user?.userId;

  const entryQuarter = resolveGoalEntryQuarter(Quarter);
  if (!entryQuarter.bounds) {
    return res.status(entryQuarter.status).json({
      success: false,
      message: entryQuarter.message,
    });
  }

  if (COMPLETION_STATUSES.includes(GoalStatus)) {
    return res
      .status(400)
      .json({ success: false, message: COMPLETION_STATUS_MESSAGE });
  }

  if (!GoalTitle || !Weightage || !Priority || !StartDate || !Timeline) {
    return res
      .status(400)
      .json({ success: false, message: "Mandatory goal fields are missing." });
  }

  // Dates stay as 'YYYY-MM-DD' strings end to end to avoid IST -> UTC shifts.
  // The client Quarter only picks the entry quarter that StartDate must fall
  // in; the stored Quarter is always derived from StartDate.
  const startDateKey = toDateKey(StartDate);
  const timelineKey = toDateKey(Timeline);
  const dateErrors = getGoalDateErrors(
    startDateKey,
    timelineKey,
    entryQuarter.bounds,
  );
  if (dateErrors) {
    return res.status(400).json({
      success: false,
      message: Object.values(dateErrors)[0],
      errors: dateErrors,
    });
  }
  const { label: goalQuarter, endKey: goalQuarterEndDate } =
    getFiscalQuarterBounds(startDateKey);

  const goalWeightageError = getGoalWeightageError(Weightage);
  if (goalWeightageError) {
    return res.status(400).json({
      success: false,
      message: goalWeightageError,
      errors: { Weightage: goalWeightageError },
    });
  }

  const validSubGoals = getTitledSubGoals(SubGoals);
  const subGoalError = getSubGoalValidationError(validSubGoals, Weightage);
  if (subGoalError) {
    return res.status(400).json({
      success: false,
      message: subGoalError,
      errors: { SubGoals: subGoalError },
    });
  }

  const jointAccountabilityError = getJointAccountabilityError(
    JointAccountabilities,
    userId,
    validSubGoals.length,
  );
  if (jointAccountabilityError) {
    return res.status(400).json({
      success: false,
      message: jointAccountabilityError,
      errors: { JointAccountabilities: jointAccountabilityError },
    });
  }

  const pool = await poolPromise;

  // SMART validation only applies when actually submitting for approval —
  // Draft goals can stay incomplete while the employee is still working
  // on them. See smartGoalValidator.js for the exact criteria and the
  // Achievable weightage-sum DB check this triggers.
  if (GoalStatus === "Submitted") {
    const { valid, errors } = await validateSmartGoal(
      {
        GoalTitle,
        GoalDescription,
        Measurability,
        Weightage,
        GoalCategory,
        Timeline: timelineKey,
        CreatedDate: getTimeBoundBaseline(
          goalQuarter,
          startDateKey,
          new Date(),
        ),
      },
      { pool, userId },
    );
    if (!valid) {
      return res.status(400).json({
        success: false,
        message:
          "This goal does not meet SMART criteria required for submission.",
        errors,
      });
    }
  }

  const transaction = new sql.Transaction(pool);

  try {
    await transaction.begin();

    const nextGoalNumberResult = await new sql.Request(transaction).input(
      "UserID",
      sql.Int,
      userId,
    ).query(`
        SELECT ISNULL(MAX(GoalNumber), 0) + 1 AS NextGoalNumber
        FROM dbo.Goals
        WHERE UserID = @UserID
      `);
    const allocation = await getQuarterGoalAllocation(
      transaction,
      userId,
      goalQuarter,
    );
    const allocationError = getQuarterAllocationError(allocation, Weightage);
    if (allocationError) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: allocationError.message,
        errors: { [allocationError.field]: allocationError.message },
      });
    }
    // Submitting straight away: the quarter's active goals must then total
    // exactly 100% (same rule as the goal sheet and the edit endpoint).
    if (GoalStatus === "Submitted") {
      const quarterGoals = await lockUserQuarterGoals(
        transaction,
        userId,
        goalQuarter,
      );
      const otherActiveHundredths = getActiveWeightageHundredths(quarterGoals);
      const totalHundredths =
        otherActiveHundredths + toWeightageHundredths(Weightage);
      if (totalHundredths !== FULL_ALLOCATION_HUNDREDTHS) {
        const message = `Submitting this goal would make your active ${goalQuarter} goals total ${formatWeightageHundredths(totalHundredths)}%, but they must total exactly 100.00%. Your other active goals total ${formatWeightageHundredths(otherActiveHundredths)}%, so this goal's weightage must be ${formatWeightageHundredths(FULL_ALLOCATION_HUNDREDTHS - otherActiveHundredths)}%.`;
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message,
          errors: { Weightage: message },
        });
      }
    }
    const newGoalID = await insertGoalRow(transaction, {
      UserID: userId,
      GoalNumber: nextGoalNumberResult.recordset[0].NextGoalNumber,
      GoalTitle,
      GoalDescription,
      Measurability,
      JointAccountability,
      Weightage,
      Priority,
      StartDate: startDateKey,
      Timeline: timelineKey,
      Quarter: goalQuarter,
      QuarterEndDate: goalQuarterEndDate,
      ValidationSource,
      CrossFunctionalGoal,
      GoalCategory,
      GoalStatus: GoalStatus || "Draft",
    });

    await logGoalHistory(
      transaction,
      newGoalID,
      "CREATE",
      null,
      GoalStatus || "Draft",
      "Goal created",
      userId,
    );

    // New sub-goals always start Pending; status is ticked after approval.
    const subGoalIds = await insertSubGoals(
      transaction,
      newGoalID,
      validSubGoals,
    );

    await jointAccountabilityModel.insertJointAccountabilities(
      newGoalID,
      resolveJointAccountabilities(JointAccountabilities, subGoalIds),
      transaction,
    );

    await transaction.commit();

    await notifyJointAccountabilityUsers(newGoalID, userId);

    const notifiedApprovers = await notifyGoalHierarchy(
      userId,
      newGoalID,
      GoalTitle,
      GoalStatus,
    );

    const responseMessage =
      notifiedApprovers.length > 0
        ? `Your goal is submitted and ${notifiedApprovers.length} approver(s) in your reporting hierarchy have been notified.`
        : "Goal created successfully.";

    return res.status(201).json({
      success: true,
      message: responseMessage,
      data: { GoalID: newGoalID },
    });
  } catch (error) {
    if (transaction._aborted === false && transaction._acquiredConnection) {
      try {
        await transaction.rollback();
      } catch (rbErr) {}
    }
    console.error("Create Goal Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while creating goal.",
      errors: error.message,
    });
  }
};

// 4. Update Goal

const updateGoal = async (req, res) => {
  const { id } = req.params;
  const {
    GoalNumber,
    GoalTitle,
    GoalDescription,
    Measurability,
    JointAccountability,
    JointAccountabilities,
    Weightage,
    Priority,
    StartDate,
    Timeline,
    ValidationSource,
    CrossFunctionalGoal,
    GoalCategory,
    GoalStatus,
    SubGoals,
  } = req.body;

  const userId = req.user?.UserID || req.user?.userId;
  const role = (req.user?.Role || req.user?.role || "").toUpperCase();
  // CFO (BusinessHead role) edits any employee's pending goal. Admin cannot
  // edit goals at any stage (other than as the owner of their own goal).
  const isEnterpriseGoalManager = role === "CFO" || role === "BUSINESSHEAD";

  if (COMPLETION_STATUSES.includes(GoalStatus)) {
    return res
      .status(400)
      .json({ success: false, message: COMPLETION_STATUS_MESSAGE });
  }

  const transaction = new sql.Transaction(await poolPromise);

  try {
    await transaction.begin();

    const checkRequest = new sql.Request(transaction);
    const checkResult = await checkRequest
      .input("GoalID", sql.BigInt, id)
      .query("SELECT * FROM dbo.Goals WHERE GoalID = @GoalID");

    if (checkResult.recordset.length === 0) {
      await transaction.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Goal not found." });
    }

    const existingGoal = checkResult.recordset[0];
    const currentStatus = existingGoal.GoalStatus;

    if (
      Number(existingGoal.UserID) !== Number(userId) &&
      (await hasJointAssignment(id, userId, transaction))
    ) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "Joint participants can only update their contribution note.",
      });
    }

    if (currentStatus === "Completion Submitted") {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "This goal is awaiting completion approval and cannot be edited.",
      });
    }

    const ownerHierarchyResult = await new sql.Request(transaction).input(
      "OwnerUserID",
      sql.Int,
      existingGoal.UserID,
    ).query(`
        SELECT ReportingManagerID, HODID
        FROM dbo.Users
        WHERE UserID = @OwnerUserID
      `);
    const ownerHierarchy = ownerHierarchyResult.recordset[0];
    const isTeamGoalManager =
      (role === "HOD" || role === "MANAGER") &&
      ownerHierarchy &&
      (Number(ownerHierarchy.ReportingManagerID) === Number(userId) ||
        Number(ownerHierarchy.HODID) === Number(userId));

    if (
      !isEnterpriseGoalManager &&
      !isTeamGoalManager &&
      Number(existingGoal.UserID) !== Number(userId)
    ) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "You are not authorized to modify this goal.",
      });
    }

    // Edit rules (dates included):
    //  - Draft / Rejected: the employee (goal owner) only.
    //  - Pending approval: the owner's Manager/HOD and CFO/Business Head, at
    //    any pending stage, up to final approval. Never Admin.
    //  - Finally Approved and later (Completion Submitted, Completed,
    //    Cancelled): no one. Dates are locked for good.
    const isGoalOwner = Number(existingGoal.UserID) === Number(userId);
    const isApprover = isEnterpriseGoalManager || isTeamGoalManager;
    // A Reporting Manager / HOD edits only before approving (Submitted);
    // once they approve, only the CFO/Business Head can edit it.
    const canEditAllFields =
      (isGoalOwner && GOAL_OWNER_EDITABLE_STATUSES.includes(currentStatus)) ||
      (isApprover &&
        !isGoalOwner &&
        (isEnterpriseGoalManager
          ? PENDING_APPROVAL_STATUSES.includes(currentStatus)
          : currentStatus === "Submitted"));

    if (!canEditAllFields) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message:
          role === "ADMIN" && !isGoalOwner
            ? "Admin cannot edit goals."
            : GOAL_OWNER_EDITABLE_STATUSES.includes(currentStatus) ||
                PENDING_APPROVAL_STATUSES.includes(currentStatus)
              ? "You cannot edit this goal in its current status."
              : "This goal has been finally approved and can no longer be edited.",
      });
    }

    // Sub-goal titles/weightages are editable only while the goal is Draft or
    // Rejected, including for approvers. In other statuses any SubGoals sent
    // by the client are ignored.
    const canEditSubGoals =
      canEditAllFields &&
      ["Draft", "Rejected"].includes(currentStatus) &&
      Array.isArray(SubGoals);
    const validSubGoals = getTitledSubGoals(SubGoals);
    if (canEditSubGoals) {
      // Sub-goals are only editable alongside a full edit, which saves the
      // request's Weightage as the goal's weightage.
      const subGoalError = getSubGoalValidationError(validSubGoals, Weightage);
      if (subGoalError) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: subGoalError,
          errors: { SubGoals: subGoalError },
        });
      }
    }

    // Joint rows point at sub-goals by position: the sub-goals being saved
    // when they are editable, otherwise the stored ones.
    const canEditJointAccountabilities =
      canEditAllFields && Array.isArray(JointAccountabilities);
    const storedSubGoalIds = canEditJointAccountabilities
      ? await getStoredSubGoalIds(transaction, id)
      : [];
    if (canEditJointAccountabilities) {
      const jointAccountabilityError = getJointAccountabilityError(
        JointAccountabilities,
        existingGoal.UserID,
        canEditSubGoals ? validSubGoals.length : storedSubGoalIds.length,
      );
      if (jointAccountabilityError) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: jointAccountabilityError,
          errors: { JointAccountabilities: jointAccountabilityError },
        });
      }
    }

    // Full edits keep the goal's stored quarter; StartDate must stay inside
    // it. Goals saved before Quarter was stored fall back to the current
    // quarter.
    const storedQuarterBounds =
      (existingGoal.QuarterEndDate &&
        getFiscalQuarterBounds(toDateKey(existingGoal.QuarterEndDate))) ||
      getFiscalQuarterBoundsFromLabel(existingGoal.Quarter) ||
      getFiscalQuarterBounds();
    const startDateKey = canEditAllFields
      ? toDateKey(StartDate)
      : toDateKey(existingGoal.StartDate);
    const timelineKey = toDateKey(Timeline);

    if (canEditAllFields) {
      const dateErrors = getGoalDateErrors(
        startDateKey,
        timelineKey,
        storedQuarterBounds,
      );
      if (dateErrors) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: Object.values(dateErrors)[0],
          errors: dateErrors,
        });
      }
    }

    // A rejected goal is returned to its owner for revision. The owner may
    // keep it rejected while saving changes, or submit it back into the
    // approval workflow; other status changes remain manager-only.
    if (
      !isEnterpriseGoalManager &&
      !isTeamGoalManager &&
      currentStatus === "Rejected" &&
      GoalStatus &&
      !["Rejected", "Submitted"].includes(GoalStatus)
    ) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "Rejected goals can only be saved or resubmitted for approval.",
      });
    }

    const newStatus = GoalStatus || currentStatus;

    // A goal always stays in its start quarter.
    const { label: newQuarter, quarterEndDate: newQuarterEndDate } =
      canEditAllFields
        ? {
            label: storedQuarterBounds.label,
            quarterEndDate: storedQuarterBounds.endKey,
          }
        : {
            label: existingGoal.Quarter,
            quarterEndDate: existingGoal.QuarterEndDate,
          };

    const finalGoalNumber = canEditAllFields
      ? GoalNumber
      : existingGoal.GoalNumber;
    const finalGoalTitle = canEditAllFields
      ? GoalTitle
      : existingGoal.GoalTitle;
    // Description, Measurability and the performance targets are no longer
    // entered; when they are not sent, keep what an older goal already has.
    const finalGoalDesc =
      canEditAllFields && GoalDescription !== undefined
        ? GoalDescription
        : existingGoal.GoalDescription;
    const finalMeasurability =
      Measurability !== undefined ? Measurability : existingGoal.Measurability;
    const finalWeightage = Weightage;
    const finalPriority = Priority;
    const finalValidation = canEditAllFields
      ? ValidationSource
      : existingGoal.ValidationSource;
    const finalJointAcc = canEditAllFields
      ? JointAccountability
      : existingGoal.JointAccountability;
    // Category is no longer entered; keep whatever an older goal already has.
    const finalCategory =
      canEditAllFields && GoalCategory !== undefined
        ? GoalCategory
        : existingGoal.GoalCategory;
    const finalCrossFunc = canEditAllFields
      ? CrossFunctionalGoal
        ? 1
        : 0
      : existingGoal.CrossFunctionalGoal;

    const goalWeightageError = getGoalWeightageError(finalWeightage);
    if (goalWeightageError) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: goalWeightageError,
        errors: { Weightage: goalWeightageError },
      });
    }

    // An approver cannot change one goal's weightage here: the quarter's
    // goals (and each goal's sub-goals) are rebalanced together through
    // PUT /goals/weightages, so they always total 100%. The Edit Goal page
    // saves weightages there first, then each goal's other fields here.
    if (
      isApprover &&
      !isGoalOwner &&
      toWeightageHundredths(finalWeightage) !==
        toWeightageHundredths(existingGoal.Weightage)
    ) {
      const message =
        "Weightage must be saved together with the quarter's other goals so they total 100%. Reload the Edit Goal page and try again.";
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message,
        errors: { Weightage: message },
      });
    }

    if (!["Rejected", "Cancelled"].includes(newStatus)) {
      const allocation = await getQuarterGoalAllocation(
        transaction,
        existingGoal.UserID,
        newQuarter,
        id,
      );
      const allocationError = getQuarterAllocationError(
        allocation,
        finalWeightage,
      );
      if (allocationError) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: allocationError.message,
          errors: { [allocationError.field]: allocationError.message },
        });
      }
    }

    // A Draft or Rejected goal being submitted joins the quarter's active
    // allocation, which must then total exactly 100% (same rule as the goal
    // sheet submit).
    if (
      ["Draft", "Rejected"].includes(currentStatus) &&
      newStatus === "Submitted"
    ) {
      const quarterGoals = await lockUserQuarterGoals(
        transaction,
        existingGoal.UserID,
        newQuarter,
      );
      const otherActiveHundredths = getActiveWeightageHundredths(
        quarterGoals.filter((goal) => String(goal.GoalID) !== String(id)),
      );
      const totalHundredths =
        otherActiveHundredths + toWeightageHundredths(finalWeightage);
      if (totalHundredths !== FULL_ALLOCATION_HUNDREDTHS) {
        const message = `${currentStatus === "Rejected" ? "Resubmitting" : "Submitting"} this goal would make your active ${newQuarter} goals total ${formatWeightageHundredths(totalHundredths)}%, but they must total exactly 100.00%. Your other active goals total ${formatWeightageHundredths(otherActiveHundredths)}%, so this goal's weightage must be ${formatWeightageHundredths(FULL_ALLOCATION_HUNDREDTHS - otherActiveHundredths)}%.`;
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message,
          errors: { Weightage: message },
        });
      }
    }

    // SMART validation uses the exact field values that will be persisted.
    // Uses the goal's own transaction connection for the Achievable
    // weightage-sum read, and the goal's real CreatedDate as the
    // Time-bound baseline (not "now" — this goal may have been created
    // long before this edit).
    if (newStatus === "Submitted") {
      const { valid, errors } = await validateSmartGoal(
        {
          GoalTitle: finalGoalTitle,
          GoalDescription: finalGoalDesc,
          Measurability: finalMeasurability,
          Weightage: finalWeightage,
          GoalCategory: finalCategory,
          Timeline: timelineKey || Timeline,
          CreatedDate: getTimeBoundBaseline(
            newQuarter,
            startDateKey,
            existingGoal.CreatedDate,
          ),
        },
        {
          pool: await poolPromise,
          userId: existingGoal.UserID,
          excludeGoalId: id,
        },
      );
      if (!valid) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message:
            "This goal does not meet SMART criteria required for submission.",
          errors,
        });
      }
    }

    const updateRequest = new sql.Request(transaction);
    updateRequest.input("GoalID", sql.BigInt, id);
    updateRequest.input("GoalNumber", sql.Int, finalGoalNumber);
    updateRequest.input("GoalTitle", sql.NVarChar, finalGoalTitle);
    updateRequest.input("GoalDescription", sql.NVarChar, finalGoalDesc || null);
    updateRequest.input(
      "Measurability",
      sql.NVarChar,
      finalMeasurability || null,
    );
    updateRequest.input(
      "JointAccountability",
      sql.NVarChar,
      finalJointAcc || null,
    );
    updateRequest.input("Weightage", sql.Decimal(5, 2), finalWeightage);
    updateRequest.input("Priority", sql.VarChar, finalPriority);
    updateRequest.input("StartDate", sql.Date, startDateKey);
    updateRequest.input("Timeline", sql.Date, timelineKey || Timeline);
    updateRequest.input(
      "ValidationSource",
      sql.NVarChar,
      finalValidation || null,
    );
    updateRequest.input("CrossFunctionalGoal", sql.Bit, finalCrossFunc);
    updateRequest.input("GoalCategory", sql.NVarChar, finalCategory || null);
    updateRequest.input("GoalStatus", sql.VarChar, newStatus);
    updateRequest.input("CurrentStatus", sql.VarChar, currentStatus);
    updateRequest.input("Quarter", sql.VarChar, newQuarter);
    updateRequest.input("QuarterEndDate", sql.Date, newQuarterEndDate);

    let updateQuery = `
    UPDATE dbo.Goals SET 
        GoalNumber = @GoalNumber, GoalTitle = @GoalTitle, GoalDescription = @GoalDescription,
        Measurability = @Measurability, JointAccountability = @JointAccountability, Weightage = @Weightage,
        Priority = @Priority, StartDate = @StartDate, Timeline = @Timeline,
        ValidationSource = @ValidationSource,
        CrossFunctionalGoal = @CrossFunctionalGoal, GoalCategory = @GoalCategory, 
        GoalStatus = @GoalStatus,
        Quarter = @Quarter,
        QuarterEndDate = @QuarterEndDate,
        SubmittedDate = CASE
          WHEN @GoalStatus = 'Submitted' AND @CurrentStatus <> 'Submitted'
            THEN GETDATE()
          ELSE SubmittedDate
        END,
        ModifiedDate = GETDATE()
    WHERE GoalID = @GoalID
`;

    await updateRequest.query(updateQuery);

    const { oldValues, newValues } = buildGoalDiff(existingGoal, {
      GoalNumber: finalGoalNumber,
      GoalTitle: finalGoalTitle,
      GoalDescription: finalGoalDesc,
      Measurability: finalMeasurability,
      JointAccountability: finalJointAcc,
      Weightage: finalWeightage,
      Priority: finalPriority,
      StartDate: startDateKey,
      Timeline: timelineKey || Timeline,
      ValidationSource: finalValidation,
      CrossFunctionalGoal: finalCrossFunc,
      GoalCategory: finalCategory,
      GoalStatus: newStatus,
    });

    const changedFields = Object.keys(oldValues);
    if (changedFields.length > 0) {
      await logGoalHistory(
        transaction,
        id,
        "UPDATE",
        JSON.stringify(oldValues),
        JSON.stringify(newValues),
        `Updated: ${changedFields.join(", ")}`,
        userId,
      );
    }

    // Sub-goals are optional, so an empty list clears existing ones. Only
    // skip the sync when the client did not send SubGoals at all.
    if (canEditSubGoals) {
      // Status is never taken from the edit form; it is toggled only on
      // Approved goals through the sub-goal status endpoints.
      const subGoalIds = await replaceSubGoals(transaction, id, validSubGoals);
      if (canEditJointAccountabilities) {
        await jointAccountabilityModel.syncJointAccountabilities(
          id,
          resolveJointAccountabilities(JointAccountabilities, subGoalIds),
          transaction,
        );
      }
    } else if (canEditJointAccountabilities) {
      await jointAccountabilityModel.syncJointAccountabilities(
        id,
        resolveJointAccountabilities(JointAccountabilities, storedSubGoalIds),
        transaction,
      );
    }

    await transaction.commit();

    await notifyJointAccountabilityUsers(id, userId);

    // A draft becomes visible to approvers only after it is submitted.
    // Creating a submitted goal already sends this notification; this
    // covers the equivalent Draft -> Submitted transition during editing.
    let notifiedApprovers = [];
    if (currentStatus !== "Submitted" && newStatus === "Submitted") {
      try {
        notifiedApprovers = await notifyGoalHierarchy(
          existingGoal.UserID,
          id,
          finalGoalTitle,
          newStatus,
        );
        if (currentStatus === "Rejected") {
          mailResubmittedGoals(existingGoal.UserID, newQuarter, [
            { goalId: Number(id), title: finalGoalTitle },
          ]);
        }
      } catch (notificationError) {
        // The goal was successfully submitted, so a notification outage
        // should not report the request as failed to the employee.
        console.error(
          `[NOTIF FAILED] updateGoal submit notification. goalId=${id}:`,
          notificationError,
        );
      }
    }

    return res.status(200).json({
      success: true,
      message:
        newStatus === "Submitted" && currentStatus !== "Submitted"
          ? notifiedApprovers.length > 0
            ? `Goal submitted and ${notifiedApprovers.length} approver(s) in your reporting hierarchy have been notified.`
            : "Goal submitted successfully."
          : "Goal updated successfully.",
    });
  } catch (error) {
    if (transaction._aborted === false && transaction._acquiredConnection) {
      try {
        await transaction.rollback();
      } catch (rbErr) {}
    }
    console.error("Update Goal Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while updating goal.",
      errors: error.message,
    });
  }
};

// PUT /goals/weightages
// { UserID, Quarter, Goals: [{ GoalID, Weightage, SubGoals: [{ SubGoalID, Weightage }] }] }
//
// Edit Goal (approver): the weightages of an employee's pending goals in one
// quarter, and of their sub-goals, saved together so the quarter's active
// goals total exactly 100% and every goal's sub-goals total exactly its
// weightage. Goals not sent keep their weightage; approved goals cannot be
// sent. Same approvers as updateGoal: the CFO/Business Head, or the owner's
// Reporting Manager / HOD; never the owner.
const saveGoalWeightages = async (req, res) => {
  const requesterId = req.user?.UserID || req.user?.userId;
  const role = String(req.user?.Role || req.user?.role || "").toUpperCase();
  const ownerId = Number(req.body?.UserID);
  const quarter = String(req.body?.Quarter ?? "").trim();
  const requestedGoals = req.body?.Goals;
  if (
    !Number.isInteger(ownerId) ||
    !quarter ||
    !Array.isArray(requestedGoals)
  ) {
    return res.status(400).json({
      success: false,
      message: "Employee, quarter and goals are required.",
    });
  }

  const transaction = new sql.Transaction(await poolPromise);
  const reject = async (status, message) => {
    await rollbackQuietly(transaction);
    return res.status(status).json({ success: false, message });
  };

  try {
    await transaction.begin();

    const owner = (
      await new sql.Request(transaction)
        .input("OwnerUserID", sql.Int, ownerId)
        .query(
          "SELECT ReportingManagerID, HODID FROM dbo.Users WHERE UserID = @OwnerUserID",
        )
    ).recordset[0];
    const isCfo = role === "CFO" || role === "BUSINESSHEAD";
    let isAuthorized = isCfo;
    if (!isAuthorized && (role === "MANAGER" || role === "HOD")) {
      isAuthorized = Boolean(
        owner &&
        (Number(owner.ReportingManagerID) === Number(requesterId) ||
          Number(owner.HODID) === Number(requesterId)),
      );
    }
    if (!isAuthorized || Number(requesterId) === ownerId) {
      return reject(
        403,
        "You are not authorized to change this employee's goal weightages.",
      );
    }

    const quarterGoals = await lockUserQuarterGoals(
      transaction,
      ownerId,
      quarter,
    );
    const goalsById = new Map(
      quarterGoals.map((goal) => [String(goal.GoalID), goal]),
    );
    const label = (goal) => `Goal #${goal.GoalNumber}`;

    const newHundredthsById = new Map();
    const requestedSubGoalsById = new Map();
    for (const requested of requestedGoals) {
      const goal = goalsById.get(String(requested?.GoalID));
      if (!goal || goal.GoalStatus === "Draft") {
        return reject(
          400,
          `A goal sent is not one of this employee's ${quarter} goals. Reload and try again.`,
        );
      }
      if (newHundredthsById.has(String(goal.GoalID))) {
        return reject(400, `${label(goal)} was sent more than once.`);
      }
      if (!PENDING_APPROVAL_STATUSES.includes(goal.GoalStatus)) {
        return reject(
          400,
          `${label(goal)} is ${getGoalStatusLabel(goal.GoalStatus)}; its weightage cannot be changed.`,
        );
      }
      // A Reporting Manager / HOD cannot change a goal they have already
      // approved; it waits for the CFO/Business Head.
      if (!isCfo && goal.GoalStatus !== "Submitted") {
        return reject(
          400,
          `${label(goal)} is ${getGoalStatusLabel(goal.GoalStatus)}; its weightage cannot be changed.`,
        );
      }
      // The CFO reaches a Submitted goal only when the employee has no
      // RM/HOD; otherwise it waits for their approval first.
      if (
        isCfo &&
        goal.GoalStatus === "Submitted" &&
        hasFirstStageApprover(owner)
      ) {
        return reject(
          400,
          `${label(goal)} is awaiting the reporting manager's approval; its weightage cannot be changed yet.`,
        );
      }
      const weightageError = getGoalWeightageError(requested.Weightage);
      if (weightageError)
        return reject(400, `${label(goal)}: ${weightageError}`);
      newHundredthsById.set(
        String(goal.GoalID),
        toWeightageHundredths(requested.Weightage),
      );
      requestedSubGoalsById.set(
        String(goal.GoalID),
        Array.isArray(requested.SubGoals) ? requested.SubGoals : [],
      );
    }

    const totalHundredths = quarterGoals
      .filter((goal) => !NON_ACTIVE_GOAL_STATUSES.includes(goal.GoalStatus))
      .reduce(
        (total, goal) =>
          total +
          (newHundredthsById.get(String(goal.GoalID)) ??
            toWeightageHundredths(goal.Weightage)),
        0,
      );
    if (totalHundredths !== FULL_ALLOCATION_HUNDREDTHS) {
      return reject(
        400,
        `The ${quarter} goals would total ${formatWeightageHundredths(totalHundredths)}%; they must total exactly 100.00%.`,
      );
    }

    // Sub-goals: a stored sub-goal keeps its weightage unless a new one is
    // sent; together they must equal the goal's new weightage.
    const subGoalUpdates = [];
    for (const [goalId, newHundredths] of newHundredthsById) {
      const goal = goalsById.get(goalId);
      const stored = (
        await new sql.Request(transaction)
          .input("GoalID", sql.BigInt, goal.GoalID)
          .query(
            "SELECT SubGoalID, SubGoalTitle, Weightage FROM dbo.GoalSubGoals WHERE GoalID = @GoalID ORDER BY SubGoalNo",
          )
      ).recordset;
      const requestedById = new Map(
        requestedSubGoalsById
          .get(goalId)
          .map((subGoal) => [String(subGoal?.SubGoalID), subGoal?.Weightage]),
      );
      if (
        [...requestedById.keys()].some(
          (subGoalId) =>
            !stored.some((item) => String(item.SubGoalID) === subGoalId),
        )
      ) {
        return reject(
          400,
          `${label(goal)}: a sub-goal sent does not belong to it. Reload and try again.`,
        );
      }
      const merged = stored.map((subGoal) => ({
        ...subGoal,
        Weightage: requestedById.has(String(subGoal.SubGoalID))
          ? requestedById.get(String(subGoal.SubGoalID))
          : subGoal.Weightage,
      }));
      const subGoalError = getSubGoalWeightageError(
        merged,
        newHundredths / 100,
      );
      if (subGoalError) return reject(400, `${label(goal)}: ${subGoalError}`);
      merged.forEach((subGoal, index) => {
        if (
          toWeightageHundredths(subGoal.Weightage) !==
          toWeightageHundredths(stored[index].Weightage)
        ) {
          subGoalUpdates.push(subGoal);
        }
      });
    }

    for (const [goalId, newHundredths] of newHundredthsById) {
      const goal = goalsById.get(goalId);
      if (newHundredths === toWeightageHundredths(goal.Weightage)) continue;
      await new sql.Request(transaction)
        .input("GoalID", sql.BigInt, goal.GoalID)
        .input("Weightage", sql.Decimal(5, 2), newHundredths / 100)
        .query(
          "UPDATE dbo.Goals SET Weightage = @Weightage, ModifiedDate = GETDATE() WHERE GoalID = @GoalID",
        );
      await logGoalHistory(
        transaction,
        goal.GoalID,
        "UPDATE",
        JSON.stringify({ Weightage: Number(goal.Weightage) }),
        JSON.stringify({ Weightage: newHundredths / 100 }),
        "Updated: Weightage",
        requesterId,
      );
    }
    for (const subGoal of subGoalUpdates) {
      await new sql.Request(transaction)
        .input("SubGoalID", sql.BigInt, subGoal.SubGoalID)
        .input("Weightage", sql.Decimal(5, 2), Number(subGoal.Weightage))
        .query(
          "UPDATE dbo.GoalSubGoals SET Weightage = @Weightage WHERE SubGoalID = @SubGoalID",
        );
    }

    await transaction.commit();
    return res
      .status(200)
      .json({ success: true, message: "Weightages updated." });
  } catch (error) {
    await rollbackQuietly(transaction);
    console.error("Save Goal Weightages Error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error while updating goal weightages.",
    });
  }
};

// Goal sheet: the Add Goal page edits all of a user's goals for the target
// quarter in one sheet. Only Draft goals are shown or editable there.
const GOAL_SHEET_STATUSES = ["Draft", "Submitted"];

// Goal numbers are per user per quarter. Goals already out of Draft keep
// their numbers, so the sheet's rows are numbered after them.
const getSheetGoalNumberStart = (otherQuarterGoals) =>
  otherQuarterGoals.filter((goal) => goal.GoalStatus !== "Draft").length + 1;

// Free goal slots, counted the same way as getQuarterAllocationError.
const getSheetGoalSlots = (otherQuarterGoals) =>
  Math.max(
    0,
    MAX_GOALS_PER_QUARTER -
      otherQuarterGoals.filter(
        (goal) => !["Rejected", "Cancelled"].includes(goal.GoalStatus),
      ).length,
  );

// Field errors for one sheet row, keyed like the single-goal endpoints.
const getGoalSheetRowErrors = (row, bounds, ownerUserId) => {
  const { goal } = row;
  const errors = {};

  if (
    row.GoalID !== null &&
    !(Number.isInteger(row.GoalID) && row.GoalID > 0)
  ) {
    errors.GoalID = "This goal reference is invalid. Reload the page.";
  }
  if (!String(goal?.GoalTitle ?? "").trim()) {
    errors.GoalTitle = "Goal Description is required.";
  }
  if (!String(goal?.Priority ?? "").trim()) {
    errors.Priority = "Priority is required.";
  }

  const weightageError = getGoalWeightageError(goal?.Weightage);
  if (weightageError) errors.Weightage = weightageError;

  // The target-quarter bounds also keep every row in the same quarter.
  Object.assign(
    errors,
    getGoalDateErrors(row.startDateKey, row.timelineKey, bounds) || {},
  );

  const subGoalError = getSubGoalValidationError(
    row.validSubGoals,
    goal?.Weightage,
  );
  if (subGoalError) errors.SubGoals = subGoalError;

  const jointAccountabilityError = getJointAccountabilityError(
    goal?.JointAccountabilities,
    ownerUserId,
    row.validSubGoals.length,
  );
  if (jointAccountabilityError) {
    errors.JointAccountabilities = jointAccountabilityError;
  }

  return Object.keys(errors).length > 0 ? errors : null;
};

// `rowErrors` is aligned with the request's Goals array (null = row is OK).
const sendGoalSheetRowErrors = (res, rowErrors, message, status = 400) =>
  res.status(status).json({
    success: false,
    message,
    errors: { rows: rowErrors },
  });

// Why an existing sheet row can't be updated, i.e. it is not one of this
// user's Draft goals in the target quarter. `quarterGoal` is the row from
// the user's locked quarter goals, if it was there.
const getSheetGoalAccessError = async (
  transaction,
  goalId,
  quarterGoal,
  userId,
  quarter,
) => {
  const goal =
    quarterGoal ||
    (
      await new sql.Request(transaction)
        .input("GoalID", sql.BigInt, goalId)
        .query(
          "SELECT UserID, GoalStatus, Quarter FROM dbo.Goals WHERE GoalID = @GoalID",
        )
    ).recordset[0];

  if (!goal) {
    return {
      status: 404,
      message: "This draft goal no longer exists. Reload the page.",
    };
  }
  if (Number(goal.UserID) !== Number(userId)) {
    return { status: 403, message: "You can only edit your own goals." };
  }
  if (goal.GoalStatus !== "Draft") {
    return {
      status: 400,
      message: `This goal is already ${getGoalStatusLabel(goal.GoalStatus)}; only Draft goals can be edited here. Reload the page.`,
    };
  }
  return {
    status: 400,
    message: `This draft goal belongs to ${goal.Quarter || "another quarter"}, not ${quarter}. Reload the page.`,
  };
};

// One saved goal as a sheet row, with its sub-goals and joint employees.
const toSheetGoal = async (goal) => {
  const [subGoals, jointAccountabilities] = await Promise.all([
    goalModel.getSubGoalsByGoalId(goal.GoalID),
    jointAccountabilityModel.getJointAccountabilitiesByGoalId(goal.GoalID),
  ]);
  return {
    GoalID: goal.GoalID,
    GoalNumber: goal.GoalNumber,
    GoalTitle: goal.GoalTitle,
    GoalDescription: goal.GoalDescription,
    Measurability: goal.Measurability,
    Weightage: goal.Weightage,
    Priority: goal.Priority,
    StartDate: toDateKey(goal.StartDate),
    Timeline: toDateKey(goal.Timeline),
    ValidationSource: goal.ValidationSource,
    CrossFunctionalGoal: Boolean(goal.CrossFunctionalGoal),
    GoalCategory: goal.GoalCategory,
    SubGoals: subGoals
      .sort((a, b) => Number(a.SubGoalNo) - Number(b.SubGoalNo))
      .map((subGoal) => ({
        SubGoalID: subGoal.SubGoalID,
        SubGoalNo: subGoal.SubGoalNo,
        SubGoalTitle: subGoal.SubGoalTitle,
        Weightage: subGoal.Weightage,
      })),
    JointAccountabilities: jointAccountabilities.map((ja) => ({
      UserID: ja.UserID,
      SubGoalID: ja.SubGoalID ?? null,
      ContributionNote: ja.ContributionNote,
    })),
  };
};

// 6. Load the user's Draft goals for one quarter (Add Goal sheet): the
// requested ?quarter, which must be open for entry, or else the first open
// quarter, or else the normal target quarter.
const getGoalSheet = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;
  const openQuarters = getOpenGoalEntryQuarters();
  const requestedQuarter = String(req.query?.quarter ?? "").trim();
  const bounds = requestedQuarter
    ? openQuarters.find((quarter) => quarter.label === requestedQuarter)
    : openQuarters[0] || getTargetGoalQuarterBounds();

  if (!bounds) {
    return res.status(400).json({
      success: false,
      message: `Goal entry is not open for ${requestedQuarter}.`,
    });
  }

  try {
    const pool = await poolPromise;
    const result = await pool
      .request()
      .input("UserID", sql.Int, userId)
      .input("Quarter", sql.VarChar, bounds.label).query(`
        SELECT GoalID, GoalNumber, GoalTitle, GoalDescription, Measurability,
               Weightage, Priority, StartDate, Timeline,
               ValidationSource, CrossFunctionalGoal,
               GoalCategory, GoalStatus
        FROM dbo.Goals
        WHERE UserID = @UserID
          AND Quarter = @Quarter
        ORDER BY GoalNumber, GoalID
      `);

    const drafts = result.recordset.filter(
      (goal) => goal.GoalStatus === "Draft",
    );
    const otherGoals = result.recordset.filter(
      (goal) => goal.GoalStatus !== "Draft",
    );

    const goals = await Promise.all(drafts.map(toSheetGoal));

    return res.status(200).json({
      success: true,
      message: "Goal sheet fetched successfully.",
      data: {
        quarter: bounds.label,
        startDate: bounds.startKey,
        endDate: bounds.endKey,
        goalNumberStart: getSheetGoalNumberStart(otherGoals),
        maxGoals: getSheetGoalSlots(otherGoals),
        // Weightage already used by this quarter's goals outside the sheet
        // (Submitted / Approved / ...; not Draft, Rejected or Cancelled).
        allocatedWeightage: getActiveWeightageHundredths(otherGoals) / 100,
        openQuarters: openQuarters.map(toEntryQuarterSummary),
        goals,
      },
    });
  } catch (error) {
    console.error("Get Goal Sheet Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching draft goals.",
      errors: error.message,
    });
  }
};

// Add Goal Excel template: the 5 upload columns. Available at any time (not
// only in the goal-entry window) so users can prepare goals offline.
const downloadGoalSheetTemplate = async (req, res) => {
  try {
    const buffer = await buildGoalImportTemplate();
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      "attachment; filename=Goal_Upload_Template.xlsx",
    );
    return res.send(Buffer.from(buffer));
  } catch (error) {
    console.error("Goal Template Error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to generate the goal template.",
    });
  }
};

// Add Goal Excel upload: reads the file and returns its rows for the Add
// Goal grid. Saves nothing. Rows whose Goal Description repeats an earlier
// row of the file, or a goal already submitted for the quarter, are skipped
// here; the page skips rows that repeat a grid row and applies the goal limit.
const importGoalSheet = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;

  const entryQuarter = resolveGoalEntryQuarter(req.query?.quarter);
  if (!entryQuarter.bounds) {
    return res.status(entryQuarter.status).json({
      success: false,
      message: entryQuarter.message,
    });
  }
  if (!req.file?.buffer) {
    return res.status(400).json({
      success: false,
      message: "Choose an .xlsx file to upload.",
    });
  }

  let parsedRows;
  try {
    parsedRows = await parseGoalImportFile(req.file.buffer);
  } catch (error) {
    if (error instanceof GoalImportError) {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error("Goal Import Parse Error:", error);
    return res.status(400).json({
      success: false,
      message: "The file could not be read. Upload a valid .xlsx file.",
    });
  }

  try {
    const pool = await poolPromise;
    const result = await pool
      .request()
      .input("UserID", sql.Int, userId)
      .input("Quarter", sql.VarChar, entryQuarter.bounds.label).query(`
        SELECT GoalTitle
        FROM dbo.Goals
        WHERE UserID = @UserID
          AND Quarter = @Quarter
          AND GoalStatus NOT IN ('Draft', 'Rejected', 'Cancelled')
      `);
    const submittedTitles = new Set(
      result.recordset.map((goal) => goalImportMatchKey(goal.GoalTitle)),
    );

    const seenTitles = new Map(); // title key -> first Excel row number
    const rows = [];
    const skipped = [];
    parsedRows.forEach((row) => {
      const titleKey = goalImportMatchKey(row.GoalTitle);
      if (titleKey && submittedTitles.has(titleKey)) {
        skipped.push({
          rowNumber: row.rowNumber,
          reason: `goal already submitted for ${entryQuarter.bounds.label}`,
        });
        return;
      }
      if (titleKey && seenTitles.has(titleKey)) {
        skipped.push({
          rowNumber: row.rowNumber,
          reason: `same goal as row ${seenTitles.get(titleKey)} of the file`,
        });
        return;
      }
      if (titleKey) seenTitles.set(titleKey, row.rowNumber);
      rows.push(row);
    });

    return res.status(200).json({
      success: true,
      message: "File read successfully. Nothing has been saved.",
      data: { quarter: entryQuarter.bounds.label, rows, skipped },
    });
  } catch (error) {
    console.error("Goal Import Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while reading the goal file.",
    });
  }
};

// 7. Save the whole Add Goal sheet as Draft or Submitted, all or nothing.
const saveGoalSheet = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;
  const { GoalStatus, Goals, Quarter } = req.body || {};

  const entryQuarter = resolveGoalEntryQuarter(Quarter);
  if (!entryQuarter.bounds) {
    return res.status(entryQuarter.status).json({
      success: false,
      message: entryQuarter.message,
    });
  }

  if (!GOAL_SHEET_STATUSES.includes(GoalStatus)) {
    return res.status(400).json({
      success: false,
      message:
        "Goals can only be saved as Draft or Submitted from the goal sheet.",
    });
  }

  if (!Array.isArray(Goals) || Goals.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Add at least one goal.",
    });
  }

  if (Goals.length > MAX_GOALS_PER_QUARTER) {
    const message = `A maximum of ${MAX_GOALS_PER_QUARTER} goals can be added per quarter.`;
    return res.status(400).json({
      success: false,
      message,
      errors: { GoalCount: message },
    });
  }

  const { bounds } = entryQuarter;
  const rows = Goals.map((goal) => ({
    goal,
    GoalID:
      goal?.GoalID === undefined || goal?.GoalID === null || goal?.GoalID === ""
        ? null
        : Number(goal.GoalID),
    startDateKey: toDateKey(goal?.StartDate),
    timelineKey: toDateKey(goal?.Timeline),
    validSubGoals: getTitledSubGoals(goal?.SubGoals),
  }));

  const rowErrors = rows.map((row) =>
    getGoalSheetRowErrors(row, bounds, userId),
  );
  const seenGoalIds = new Set();
  rows.forEach((row, index) => {
    if (!row.GoalID) return;
    if (seenGoalIds.has(row.GoalID)) {
      rowErrors[index] = {
        ...rowErrors[index],
        GoalID: "This goal appears more than once in the sheet.",
      };
    }
    seenGoalIds.add(row.GoalID);
  });
  if (rowErrors.some(Boolean)) {
    return sendGoalSheetRowErrors(
      res,
      rowErrors,
      "Some goals have errors. Fix the highlighted cells and try again.",
    );
  }

  const pool = await poolPromise;
  const transaction = new sql.Transaction(pool);

  try {
    await transaction.begin();

    const quarterGoals = await lockUserQuarterGoals(
      transaction,
      userId,
      bounds.label,
    );
    const quarterGoalsById = new Map(
      quarterGoals.map((goal) => [Number(goal.GoalID), goal]),
    );

    // Existing rows must still be this user's Draft goals in the quarter.
    for (let index = 0; index < rows.length; index++) {
      const { GoalID } = rows[index];
      if (!GoalID) continue;

      const existing = quarterGoalsById.get(GoalID);
      if (existing?.GoalStatus === "Draft") continue;

      const { status, message } = await getSheetGoalAccessError(
        transaction,
        GoalID,
        existing,
        userId,
        bounds.label,
      );
      await transaction.rollback();
      const accessErrors = rows.map(() => null);
      accessErrors[index] = { GoalID: message };
      return sendGoalSheetRowErrors(
        res,
        accessErrors,
        `Goal ${index + 1}: ${message}`,
        status,
      );
    }

    const otherQuarterGoals = quarterGoals.filter(
      (goal) => !seenGoalIds.has(Number(goal.GoalID)),
    );

    // Quarter already at 100% from goals outside the sheet: no new goals,
    // not even as drafts.
    const otherActiveHundredths =
      getActiveWeightageHundredths(otherQuarterGoals);
    if (otherActiveHundredths >= FULL_ALLOCATION_HUNDREDTHS) {
      await transaction.rollback();
      const message = `Your ${bounds.label} goals already total ${formatWeightageHundredths(otherActiveHundredths)}%. No more goals can be added for this quarter.`;
      return res.status(400).json({
        success: false,
        message,
        errors: { Weightage: message },
      });
    }

    if (rows.length > getSheetGoalSlots(otherQuarterGoals)) {
      await transaction.rollback();
      const message = `A maximum of ${MAX_GOALS_PER_QUARTER} goals can be added per quarter. You can add ${getSheetGoalSlots(otherQuarterGoals)} more for ${bounds.label}.`;
      return res.status(400).json({
        success: false,
        message,
        errors: { GoalCount: message },
      });
    }

    if (GoalStatus === "Submitted") {
      // SMART criteria apply only on submission (same as createGoal).
      const smartErrors = await Promise.all(
        rows.map(async ({ goal, GoalID, startDateKey, timelineKey }) => {
          const { valid, errors } = await validateSmartGoal({
            GoalTitle: goal.GoalTitle,
            GoalDescription: goal.GoalDescription,
            Measurability: goal.Measurability,
            Weightage: goal.Weightage,
            GoalCategory: goal.GoalCategory,
            Timeline: timelineKey,
            CreatedDate: getTimeBoundBaseline(
              bounds.label,
              startDateKey,
              GoalID ? quarterGoalsById.get(GoalID).CreatedDate : new Date(),
            ),
          });
          return valid ? null : errors;
        }),
      );
      if (smartErrors.some(Boolean)) {
        await transaction.rollback();
        return sendGoalSheetRowErrors(
          res,
          smartErrors,
          "Some goals do not meet the SMART criteria required for submission.",
        );
      }

      const sheetHundredths = rows.reduce(
        (total, { goal }) => total + toWeightageHundredths(goal.Weightage),
        0,
      );
      const totalHundredths = otherActiveHundredths + sheetHundredths;
      if (totalHundredths !== FULL_ALLOCATION_HUNDREDTHS) {
        await transaction.rollback();
        const message =
          otherActiveHundredths > 0
            ? `Your active ${bounds.label} goals already total ${formatWeightageHundredths(otherActiveHundredths)}%. With these goals (${formatWeightageHundredths(sheetHundredths)}%) the quarter would total ${formatWeightageHundredths(totalHundredths)}%, but it must be exactly 100.00%.`
            : `The goals being submitted total ${formatWeightageHundredths(sheetHundredths)}%. A quarter's goals must total exactly 100.00% to submit.`;
        return res.status(400).json({
          success: false,
          message,
          errors: { Weightage: message },
        });
      }
    }

    const goalNumberStart = getSheetGoalNumberStart(otherQuarterGoals);
    const savedGoals = [];

    for (let index = 0; index < rows.length; index++) {
      const { goal, GoalID, startDateKey, timelineKey, validSubGoals } =
        rows[index];
      // Quarter is always derived from StartDate on the server.
      const { label: quarter, endKey: quarterEndDate } =
        getFiscalQuarterBounds(startDateKey);
      const existing = GoalID ? quarterGoalsById.get(GoalID) : null;
      const values = {
        GoalNumber: goalNumberStart + index,
        GoalTitle: String(goal.GoalTitle).trim(),
        // Description, Measurability and the performance targets are no
        // longer entered; when they are not sent, keep an older goal's values.
        GoalDescription:
          goal.GoalDescription !== undefined
            ? goal.GoalDescription || null
            : (existing?.GoalDescription ?? null),
        Measurability:
          goal.Measurability !== undefined
            ? goal.Measurability || null
            : (existing?.Measurability ?? null),
        JointAccountability: goal.JointAccountability || null,
        Weightage: Number(goal.Weightage),
        Priority: goal.Priority,
        StartDate: startDateKey,
        Timeline: timelineKey,
        ValidationSource:
          goal.ValidationSource !== undefined
            ? goal.ValidationSource || null
            : (existing?.ValidationSource ?? null),
        CrossFunctionalGoal:
          goal.CrossFunctionalGoal !== undefined
            ? goal.CrossFunctionalGoal
              ? 1
              : 0
            : existing?.CrossFunctionalGoal
              ? 1
              : 0,
        // Category is no longer entered; keep whatever an older goal already has.
        GoalCategory:
          goal.GoalCategory !== undefined
            ? goal.GoalCategory || null
            : (existing?.GoalCategory ?? null),
      };

      let goalId = GoalID;
      let subGoalIds = [];
      if (existing) {
        await new sql.Request(transaction)
          .input("GoalID", sql.BigInt, GoalID)
          .input("GoalNumber", sql.Int, values.GoalNumber)
          .input("GoalTitle", sql.NVarChar, values.GoalTitle)
          .input("GoalDescription", sql.NVarChar, values.GoalDescription)
          .input("Measurability", sql.NVarChar, values.Measurability)
          .input(
            "JointAccountability",
            sql.NVarChar,
            values.JointAccountability,
          )
          .input("Weightage", sql.Decimal(5, 2), values.Weightage)
          .input("Priority", sql.VarChar, values.Priority)
          .input("StartDate", sql.Date, values.StartDate)
          .input("Timeline", sql.Date, values.Timeline)
          .input("Quarter", sql.VarChar, quarter)
          .input("QuarterEndDate", sql.Date, quarterEndDate)
          .input("ValidationSource", sql.NVarChar, values.ValidationSource)
          .input("CrossFunctionalGoal", sql.Bit, values.CrossFunctionalGoal)
          .input("GoalCategory", sql.NVarChar, values.GoalCategory)
          .input("GoalStatus", sql.VarChar, GoalStatus).query(`
            UPDATE dbo.Goals SET
                GoalNumber = @GoalNumber, GoalTitle = @GoalTitle, GoalDescription = @GoalDescription,
                Measurability = @Measurability, JointAccountability = @JointAccountability, Weightage = @Weightage,
                Priority = @Priority, StartDate = @StartDate, Timeline = @Timeline,
                Quarter = @Quarter, QuarterEndDate = @QuarterEndDate,
                ValidationSource = @ValidationSource,
                CrossFunctionalGoal = @CrossFunctionalGoal, GoalCategory = @GoalCategory,
                GoalStatus = @GoalStatus,
                SubmittedDate = CASE WHEN @GoalStatus = 'Submitted' THEN GETDATE() ELSE SubmittedDate END,
                ModifiedDate = GETDATE()
            WHERE GoalID = @GoalID AND GoalStatus = 'Draft'
          `);

        const { oldValues, newValues } = buildGoalDiff(existing, {
          ...values,
          GoalStatus,
        });
        const changedFields = Object.keys(oldValues);
        if (changedFields.length > 0) {
          await logGoalHistory(
            transaction,
            GoalID,
            "UPDATE",
            JSON.stringify(oldValues),
            JSON.stringify(newValues),
            `Updated: ${changedFields.join(", ")}`,
            userId,
          );
        }

        subGoalIds = await replaceSubGoals(transaction, GoalID, validSubGoals);
      } else {
        goalId = await insertGoalRow(transaction, {
          ...values,
          UserID: userId,
          Quarter: quarter,
          QuarterEndDate: quarterEndDate,
          GoalStatus,
        });
        await logGoalHistory(
          transaction,
          goalId,
          "CREATE",
          null,
          GoalStatus,
          "Goal created",
          userId,
        );
        // New sub-goals always start Pending; status is ticked after approval.
        subGoalIds = await insertSubGoals(transaction, goalId, validSubGoals);
      }

      await jointAccountabilityModel.syncJointAccountabilities(
        goalId,
        resolveJointAccountabilities(goal.JointAccountabilities, subGoalIds),
        transaction,
      );

      savedGoals.push({
        GoalID: goalId,
        GoalNumber: values.GoalNumber,
        GoalTitle: values.GoalTitle,
        // In the order of the row's titled sub-goals, so the sheet can keep
        // them for the next save.
        SubGoalIDs: subGoalIds,
      });
    }

    await transaction.commit();

    for (const savedGoal of savedGoals) {
      await notifyJointAccountabilityUsers(savedGoal.GoalID, userId);
    }

    let notifiedGoals = 0;
    if (GoalStatus === "Submitted") {
      for (const savedGoal of savedGoals) {
        try {
          const notifiedApprovers = await notifyGoalHierarchy(
            userId,
            savedGoal.GoalID,
            savedGoal.GoalTitle,
            GoalStatus,
          );
          if (notifiedApprovers.length > 0) notifiedGoals += 1;
        } catch (notificationError) {
          // The goals are already submitted; a notification outage should
          // not report the request as failed.
          console.error(
            `[NOTIF FAILED] saveGoalSheet submit notification. goalId=${savedGoal.GoalID}:`,
            notificationError,
          );
        }
      }
    }

    const goalCountLabel = `${savedGoals.length} goal${savedGoals.length === 1 ? "" : "s"}`;
    return res.status(200).json({
      success: true,
      message:
        GoalStatus === "Submitted"
          ? notifiedGoals > 0
            ? `${goalCountLabel} submitted and your reporting hierarchy has been notified.`
            : `${goalCountLabel} submitted successfully.`
          : `${goalCountLabel} saved as draft.`,
      data: {
        quarter: bounds.label,
        goals: savedGoals.map(({ GoalID, GoalNumber, SubGoalIDs }) => ({
          GoalID,
          GoalNumber,
          SubGoalIDs,
        })),
      },
    });
  } catch (error) {
    if (transaction._aborted === false && transaction._acquiredConnection) {
      try {
        await transaction.rollback();
      } catch (rbErr) {}
    }
    console.error("Save Goal Sheet Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while saving goals. No goals were saved.",
      errors: error.message,
    });
  }
};

// Rejected goals sheet: when several of a quarter's goals are rejected, the
// owner revises them together and resubmits them in one go, so the 100%
// check runs on the whole set (resubmitting one at a time cannot reach 100%
// while another goal of the quarter is still rejected). Not tied to the
// goal-entry window, same as resubmitting a single rejected goal.
const REJECTED_SHEET_STATUSES = ["Rejected", "Submitted"];

// Quarters in which the user has Rejected goals, oldest first.
const getRejectedGoalQuarterList = async (pool, userId) => {
  const result = await pool.request().input("UserID", sql.Int, userId).query(`
      SELECT Quarter, COUNT(*) AS RejectedCount, MAX(QuarterEndDate) AS QuarterEndDate
      FROM dbo.Goals
      WHERE UserID = @UserID
        AND GoalStatus = 'Rejected'
        AND Quarter IS NOT NULL
      GROUP BY Quarter
      ORDER BY MAX(QuarterEndDate), Quarter
    `);
  return result.recordset.map((row) => ({
    quarter: row.Quarter,
    count: Number(row.RejectedCount),
  }));
};

// GET /goals/rejected-sheet?quarter=: the user's Rejected goals for one
// quarter (default: the oldest quarter that has any), and the weightage
// already used by that quarter's active goals.
const getRejectedGoalSheet = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;

  try {
    const pool = await poolPromise;
    const rejectedQuarters = await getRejectedGoalQuarterList(pool, userId);
    const requestedQuarter = String(req.query?.quarter ?? "").trim();
    const quarter = requestedQuarter || rejectedQuarters[0]?.quarter || null;

    if (!quarter) {
      return res.status(200).json({
        success: true,
        message: "You have no rejected goals.",
        data: { rejectedQuarters, quarter: null, goals: [] },
      });
    }

    const bounds = getFiscalQuarterBoundsFromLabel(quarter);
    if (!bounds) {
      return res.status(400).json({
        success: false,
        message: `${quarter} is not a valid quarter.`,
      });
    }

    const result = await pool
      .request()
      .input("UserID", sql.Int, userId)
      .input("Quarter", sql.VarChar, bounds.label).query(`
        SELECT GoalID, GoalNumber, GoalTitle, GoalDescription, Measurability,
               Weightage, Priority, StartDate, Timeline,
               ValidationSource, CrossFunctionalGoal,
               GoalCategory, GoalStatus
        FROM dbo.Goals
        WHERE UserID = @UserID
          AND Quarter = @Quarter
        ORDER BY GoalNumber, GoalID
      `);

    const rejected = result.recordset.filter(
      (goal) => goal.GoalStatus === "Rejected",
    );
    const otherGoals = result.recordset.filter(
      (goal) => goal.GoalStatus !== "Rejected",
    );
    const goals = await Promise.all(rejected.map(toSheetGoal));

    return res.status(200).json({
      success: true,
      message: "Rejected goals fetched successfully.",
      data: {
        rejectedQuarters,
        quarter: bounds.label,
        startDate: bounds.startKey,
        endDate: bounds.endKey,
        // Weightage used by the quarter's goals that are submitted, under
        // approval or approved (not Draft, Rejected or Cancelled).
        allocatedWeightage: getActiveWeightageHundredths(otherGoals) / 100,
        goals,
      },
    });
  } catch (error) {
    console.error("Get Rejected Goal Sheet Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching rejected goals.",
      errors: error.message,
    });
  }
};

// PUT /goals/rejected-sheet  body: { Quarter, GoalStatus, Goals }
// GoalStatus "Rejected" saves the changes and keeps the goals rejected;
// "Submitted" resubmits them all, once the quarter totals exactly 100%.
// All or nothing.
const saveRejectedGoalSheet = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;
  const { GoalStatus, Goals, Quarter } = req.body || {};

  if (!REJECTED_SHEET_STATUSES.includes(GoalStatus)) {
    return res.status(400).json({
      success: false,
      message: "Rejected goals can only be saved or resubmitted for approval.",
    });
  }

  const bounds = getFiscalQuarterBoundsFromLabel(String(Quarter ?? "").trim());
  if (!bounds) {
    return res.status(400).json({
      success: false,
      message: "The quarter of the rejected goals is missing. Reload the page.",
    });
  }

  if (!Array.isArray(Goals) || Goals.length === 0) {
    return res.status(400).json({
      success: false,
      message: "There are no rejected goals to save.",
    });
  }

  const rows = Goals.map((goal) => ({
    goal,
    GoalID:
      goal?.GoalID === undefined || goal?.GoalID === null || goal?.GoalID === ""
        ? null
        : Number(goal.GoalID),
    startDateKey: toDateKey(goal?.StartDate),
    timelineKey: toDateKey(goal?.Timeline),
    validSubGoals: getTitledSubGoals(goal?.SubGoals),
  }));

  const seenGoalIds = new Set();
  const rowErrors = rows.map((row) => {
    const errors = getGoalSheetRowErrors(row, bounds, userId) || {};
    if (!row.GoalID) {
      errors.GoalID = "Only rejected goals can be saved here. Reload the page.";
    } else if (seenGoalIds.has(row.GoalID)) {
      errors.GoalID = "This goal appears more than once in the sheet.";
    }
    if (row.GoalID) seenGoalIds.add(row.GoalID);
    return Object.keys(errors).length > 0 ? errors : null;
  });
  if (rowErrors.some(Boolean)) {
    return sendGoalSheetRowErrors(
      res,
      rowErrors,
      "Some goals have errors. Fix the highlighted cells and try again.",
    );
  }

  const pool = await poolPromise;
  const transaction = new sql.Transaction(pool);

  try {
    await transaction.begin();

    const quarterGoals = await lockUserQuarterGoals(
      transaction,
      userId,
      bounds.label,
    );
    const quarterGoalsById = new Map(
      quarterGoals.map((goal) => [Number(goal.GoalID), goal]),
    );

    // Every row must still be one of this user's Rejected goals in the quarter.
    for (let index = 0; index < rows.length; index++) {
      const existing = quarterGoalsById.get(rows[index].GoalID);
      if (existing?.GoalStatus === "Rejected") continue;

      await transaction.rollback();
      const message = existing
        ? `This goal is already ${getGoalStatusLabel(existing.GoalStatus)}; only Rejected goals can be saved here. Reload the page.`
        : `This goal is not one of your rejected ${bounds.label} goals. Reload the page.`;
      const accessErrors = rows.map(() => null);
      accessErrors[index] = { GoalID: message };
      return sendGoalSheetRowErrors(
        res,
        accessErrors,
        `Goal ${index + 1}: ${message}`,
      );
    }

    const otherQuarterGoals = quarterGoals.filter(
      (goal) => !seenGoalIds.has(Number(goal.GoalID)),
    );

    if (GoalStatus === "Submitted") {
      const otherGoalCount = otherQuarterGoals.filter(
        (goal) => !["Rejected", "Cancelled"].includes(goal.GoalStatus),
      ).length;
      if (otherGoalCount + rows.length > MAX_GOALS_PER_QUARTER) {
        await transaction.rollback();
        const message = `A maximum of ${MAX_GOALS_PER_QUARTER} goals can be active per quarter. ${bounds.label} already has ${otherGoalCount}, so ${Math.max(0, MAX_GOALS_PER_QUARTER - otherGoalCount)} more can be resubmitted.`;
        return res.status(400).json({
          success: false,
          message,
          errors: { GoalCount: message },
        });
      }

      // SMART criteria, as when resubmitting a single goal.
      const smartErrors = await Promise.all(
        rows.map(async ({ goal, GoalID, startDateKey, timelineKey }) => {
          const existing = quarterGoalsById.get(GoalID);
          const { valid, errors } = await validateSmartGoal(
            {
              GoalTitle: goal.GoalTitle,
              GoalDescription:
                goal.GoalDescription !== undefined
                  ? goal.GoalDescription
                  : existing.GoalDescription,
              Measurability:
                goal.Measurability !== undefined
                  ? goal.Measurability
                  : existing.Measurability,
              Weightage: goal.Weightage,
              GoalCategory:
                goal.GoalCategory !== undefined
                  ? goal.GoalCategory
                  : existing.GoalCategory,
              Timeline: timelineKey,
              CreatedDate: getTimeBoundBaseline(
                bounds.label,
                startDateKey,
                existing.CreatedDate,
              ),
            },
            { pool, userId, excludeGoalId: GoalID },
          );
          return valid ? null : errors;
        }),
      );
      if (smartErrors.some(Boolean)) {
        await transaction.rollback();
        return sendGoalSheetRowErrors(
          res,
          smartErrors,
          "Some goals do not meet the SMART criteria required for submission.",
        );
      }

      const otherActiveHundredths =
        getActiveWeightageHundredths(otherQuarterGoals);
      const sheetHundredths = rows.reduce(
        (total, { goal }) => total + toWeightageHundredths(goal.Weightage),
        0,
      );
      const totalHundredths = otherActiveHundredths + sheetHundredths;
      if (totalHundredths !== FULL_ALLOCATION_HUNDREDTHS) {
        await transaction.rollback();
        const message = `Your other ${bounds.label} goals total ${formatWeightageHundredths(otherActiveHundredths)}% and the rejected goals ${formatWeightageHundredths(sheetHundredths)}%, so the quarter would total ${formatWeightageHundredths(totalHundredths)}%. It must be exactly 100.00% to resubmit.`;
        return res.status(400).json({
          success: false,
          message,
          errors: { Weightage: message },
        });
      }
    }

    const savedGoals = [];

    for (const {
      goal,
      GoalID,
      startDateKey,
      timelineKey,
      validSubGoals,
    } of rows) {
      const existing = quarterGoalsById.get(GoalID);
      // Goal number and quarter stay as they are, as in a single-goal edit.
      const values = {
        GoalNumber: existing.GoalNumber,
        GoalTitle: String(goal.GoalTitle).trim(),
        GoalDescription:
          goal.GoalDescription !== undefined
            ? goal.GoalDescription || null
            : (existing.GoalDescription ?? null),
        Measurability:
          goal.Measurability !== undefined
            ? goal.Measurability || null
            : (existing.Measurability ?? null),
        JointAccountability: goal.JointAccountability || null,
        Weightage: Number(goal.Weightage),
        Priority: goal.Priority,
        StartDate: startDateKey,
        Timeline: timelineKey,
        ValidationSource:
          goal.ValidationSource !== undefined
            ? goal.ValidationSource || null
            : (existing.ValidationSource ?? null),
        CrossFunctionalGoal:
          goal.CrossFunctionalGoal !== undefined
            ? goal.CrossFunctionalGoal
              ? 1
              : 0
            : existing.CrossFunctionalGoal
              ? 1
              : 0,
        GoalCategory:
          goal.GoalCategory !== undefined
            ? goal.GoalCategory || null
            : (existing.GoalCategory ?? null),
      };

      await new sql.Request(transaction)
        .input("GoalID", sql.BigInt, GoalID)
        .input("GoalTitle", sql.NVarChar, values.GoalTitle)
        .input("GoalDescription", sql.NVarChar, values.GoalDescription)
        .input("Measurability", sql.NVarChar, values.Measurability)
        .input("JointAccountability", sql.NVarChar, values.JointAccountability)
        .input("Weightage", sql.Decimal(5, 2), values.Weightage)
        .input("Priority", sql.VarChar, values.Priority)
        .input("StartDate", sql.Date, values.StartDate)
        .input("Timeline", sql.Date, values.Timeline)
        .input("ValidationSource", sql.NVarChar, values.ValidationSource)
        .input("CrossFunctionalGoal", sql.Bit, values.CrossFunctionalGoal)
        .input("GoalCategory", sql.NVarChar, values.GoalCategory)
        .input("GoalStatus", sql.VarChar, GoalStatus).query(`
          UPDATE dbo.Goals SET
              GoalTitle = @GoalTitle, GoalDescription = @GoalDescription,
              Measurability = @Measurability, JointAccountability = @JointAccountability, Weightage = @Weightage,
              Priority = @Priority, StartDate = @StartDate, Timeline = @Timeline,
              ValidationSource = @ValidationSource,
              CrossFunctionalGoal = @CrossFunctionalGoal, GoalCategory = @GoalCategory,
              GoalStatus = @GoalStatus,
              SubmittedDate = CASE WHEN @GoalStatus = 'Submitted' THEN GETDATE() ELSE SubmittedDate END,
              ModifiedDate = GETDATE()
          WHERE GoalID = @GoalID AND GoalStatus = 'Rejected'
        `);

      const { oldValues, newValues } = buildGoalDiff(existing, {
        ...values,
        GoalStatus,
      });
      const changedFields = Object.keys(oldValues);
      if (changedFields.length > 0) {
        await logGoalHistory(
          transaction,
          GoalID,
          "UPDATE",
          JSON.stringify(oldValues),
          JSON.stringify(newValues),
          `Updated: ${changedFields.join(", ")}`,
          userId,
        );
      }

      const subGoalIds = await replaceSubGoals(
        transaction,
        GoalID,
        validSubGoals,
      );
      await jointAccountabilityModel.syncJointAccountabilities(
        GoalID,
        resolveJointAccountabilities(goal.JointAccountabilities, subGoalIds),
        transaction,
      );

      savedGoals.push({
        GoalID,
        GoalTitle: values.GoalTitle,
        SubGoalIDs: subGoalIds,
      });
    }

    await transaction.commit();

    for (const savedGoal of savedGoals) {
      await notifyJointAccountabilityUsers(savedGoal.GoalID, userId);
    }

    let notifiedGoals = 0;
    if (GoalStatus === "Submitted") {
      for (const savedGoal of savedGoals) {
        try {
          const notifiedApprovers = await notifyGoalHierarchy(
            userId,
            savedGoal.GoalID,
            savedGoal.GoalTitle,
            GoalStatus,
          );
          if (notifiedApprovers.length > 0) notifiedGoals += 1;
        } catch (notificationError) {
          // The goals are already resubmitted; a notification outage should
          // not report the request as failed.
          console.error(
            `[NOTIF FAILED] saveRejectedGoalSheet notification. goalId=${savedGoal.GoalID}:`,
            notificationError,
          );
        }
      }
      mailResubmittedGoals(
        userId,
        bounds.label,
        savedGoals.map(({ GoalID, GoalTitle }) => ({ goalId: Number(GoalID), title: GoalTitle })),
      );
    }

    const goalCountLabel = `${savedGoals.length} goal${savedGoals.length === 1 ? "" : "s"}`;
    return res.status(200).json({
      success: true,
      message:
        GoalStatus === "Submitted"
          ? notifiedGoals > 0
            ? `${goalCountLabel} resubmitted and your reporting hierarchy has been notified.`
            : `${goalCountLabel} resubmitted successfully.`
          : `${goalCountLabel} saved. They stay rejected until you resubmit them.`,
      data: {
        quarter: bounds.label,
        goals: savedGoals.map(({ GoalID, SubGoalIDs }) => ({
          GoalID,
          SubGoalIDs,
        })),
      },
    });
  } catch (error) {
    if (transaction._aborted === false && transaction._acquiredConnection) {
      try {
        await transaction.rollback();
      } catch (rbErr) {}
    }
    console.error("Save Rejected Goal Sheet Error:", error);
    return res.status(500).json({
      success: false,
      message:
        "Internal server error while saving rejected goals. No goals were saved.",
      errors: error.message,
    });
  }
};

//Fetch goal history
const getGoalHistory = async (req, res) => {
  const { id } = req.params;

  try {
    const pool = await poolPromise;

    // History follows the same visibility rule as the goal detail page.
    const goalResult = await pool
      .request()
      .input("GoalID", sql.BigInt, id)
      .query("SELECT UserID FROM dbo.Goals WHERE GoalID = @GoalID");
    if (goalResult.recordset.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Goal not found." });
    }

    const goalOwnerId = goalResult.recordset[0].UserID;
    const requesterUserId = req.user?.UserID || req.user?.userId;
    const requesterResult = await pool
      .request()
      .input("UserID", sql.Int, requesterUserId)
      .query(
        "SELECT Role FROM dbo.Users WHERE UserID = @UserID AND IsActive = 1",
      );
    const requesterRole = String(requesterResult.recordset[0]?.Role || "")
      .trim()
      .toUpperCase();
    const ownerHierarchy = await getUserContact(pool, goalOwnerId);
    const assignedApproverIds = ownerHierarchy
      ? [
          ownerHierarchy.ReportingManagerID,
          ownerHierarchy.HODID,
          ownerHierarchy.BusinessHeadID,
        ]
          .filter(
            (approverId) => approverId !== null && approverId !== undefined,
          )
          .map(Number)
      : [];
    const canViewOtherwise =
      Number(requesterUserId) === Number(goalOwnerId) ||
      ["CFO", "ADMIN"].includes(requesterRole) ||
      assignedApproverIds.includes(Number(requesterUserId));
    const jointAssignments = canViewOtherwise
      ? []
      : await jointAccountabilityModel.getUserJointAssignmentsForGoal(
          id,
          requesterUserId,
        );
    const canViewHistory = canViewOtherwise || jointAssignments.length > 0;
    // Same rule as the goal detail page: a joint user only on sub-goals
    // does not see the main goal's weightage.
    const isSubGoalJointOnly =
      !canViewOtherwise &&
      jointAssignments.length > 0 &&
      jointAssignments.every((row) => row.SubGoalID !== null);

    if (!canViewHistory) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to view this goal history.",
      });
    }

    const result = await pool.request().input("GoalID", sql.BigInt, id).query(`
      SELECT gh.GoalHistoryID, gh.Action, gh.OldValue, gh.NewValue, gh.Remarks,
             gh.PerformedBy, gh.PerformedDate, u.FirstName, u.LastName
      FROM dbo.GoalHistory gh
      LEFT JOIN dbo.Users u ON u.UserID = gh.PerformedBy
      WHERE gh.GoalID = @GoalID
      ORDER BY gh.PerformedDate DESC
    `);

    const history = result.recordset.map((row) => {
      let oldValues = {},
        newValues = {};
      try {
        oldValues = row.OldValue ? JSON.parse(row.OldValue) : {};
      } catch {
        oldValues = {};
      }
      try {
        newValues = row.NewValue ? JSON.parse(row.NewValue) : {};
      } catch {
        newValues = {};
      }

      const fields = Array.from(
        new Set([...Object.keys(oldValues), ...Object.keys(newValues)]),
      ).filter(
        (field) =>
          !isSubGoalJointOnly || !MAIN_GOAL_WEIGHTAGE_FIELDS.includes(field),
      );
      return {
        historyId: row.GoalHistoryID,
        action: row.Action,
        remarks: row.Remarks,
        performedBy:
          [row.FirstName, row.LastName].filter(Boolean).join(" ") ||
          row.PerformedBy,
        performedDate: row.PerformedDate,
        changes: fields.map((field) => ({
          field,
          oldValue: oldValues[field] ?? null,
          newValue: newValues[field] ?? null,
        })),
      };
    });

    return res.status(200).json({ success: true, history });
  } catch (error) {
    console.error("Get Goal History Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching goal history.",
    });
  }
};

// 5. Delete Goal
const deleteGoal = async (req, res) => {
  const { id } = req.params;
  const userId = req.user?.UserID || req.user?.userId;
  const transaction = new sql.Transaction(await poolPromise);

  try {
    await transaction.begin();

    const checkRequest = new sql.Request(transaction);
    const checkResult = await checkRequest
      .input("GoalID", sql.BigInt, id)
      .query("SELECT GoalStatus, UserID FROM dbo.Goals WHERE GoalID = @GoalID");

    if (checkResult.recordset.length === 0) {
      await transaction.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Goal not found." });
    }

    if (Number(checkResult.recordset[0].UserID) !== Number(userId)) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "Only the goal owner can delete this goal.",
      });
    }

    if (checkResult.recordset[0].GoalStatus !== "Draft") {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Only goals in Draft status can be deleted.",
      });
    }

    // Since we're hard-deleting the goal, there's no point logging
    // "Deleted" history for a row that won't exist anymore.
    // Instead, just clean up any existing history rows for this goal.
    const delHistReq = new sql.Request(transaction);
    await delHistReq
      .input("GoalID", sql.BigInt, id)
      .query("DELETE FROM dbo.GoalHistory WHERE GoalID = @GoalID");

    // Sub-goal joint rows reference the sub-goals, so they go first (the
    // main-goal rows are removed with the goal).
    await new sql.Request(transaction)
      .input("GoalID", sql.BigInt, id)
      .query(
        "DELETE FROM dbo.GoalJointAccountability WHERE GoalID = @GoalID AND SubGoalID IS NOT NULL",
      );

    const delSubReq = new sql.Request(transaction);
    await delSubReq
      .input("GoalID", sql.BigInt, id)
      .query("DELETE FROM dbo.GoalSubGoals WHERE GoalID = @GoalID");

    const delGoalReq = new sql.Request(transaction);
    await delGoalReq
      .input("GoalID", sql.BigInt, id)
      .query("DELETE FROM dbo.Goals WHERE GoalID = @GoalID");

    await transaction.commit();
    return res
      .status(200)
      .json({ success: true, message: "Goal deleted successfully." });
  } catch (error) {
    if (transaction._aborted === false && transaction._acquiredConnection) {
      try {
        await transaction.rollback();
      } catch (rbErr) {}
    }
    console.error("Delete Goal Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while updating goal.",
      errors: error.message,
    });
  }
};

const canApproveOrRejectGoal = async (requesterUserId, goalOwnerUserId) => {
  if (!requesterUserId || !goalOwnerUserId) return false;
  if (Number(requesterUserId) === Number(goalOwnerUserId)) return false;

  const pool = await poolPromise;
  const result = await pool.request().input("UserID", sql.Int, goalOwnerUserId)
    .query(`
            SELECT ReportingManagerID, HODID, BusinessHeadID
            FROM dbo.Users
            WHERE UserID = @UserID
        `);

  const ownerHierarchy = result.recordset[0];
  if (!ownerHierarchy) return false;

  const directApproverIds = [];

  if (
    ownerHierarchy.ReportingManagerID !== null &&
    ownerHierarchy.ReportingManagerID !== undefined &&
    ownerHierarchy.ReportingManagerID !== ""
  ) {
    directApproverIds.push(Number(ownerHierarchy.ReportingManagerID));
  }

  if (
    ownerHierarchy.HODID !== null &&
    ownerHierarchy.HODID !== undefined &&
    ownerHierarchy.HODID !== ""
  ) {
    directApproverIds.push(Number(ownerHierarchy.HODID));
  }

  if (
    ownerHierarchy.BusinessHeadID !== null &&
    ownerHierarchy.BusinessHeadID !== undefined &&
    ownerHierarchy.BusinessHeadID !== "" &&
    (!ownerHierarchy.ReportingManagerID ||
      ownerHierarchy.ReportingManagerID === "") &&
    (!ownerHierarchy.HODID || ownerHierarchy.HODID === "")
  ) {
    directApproverIds.push(Number(ownerHierarchy.BusinessHeadID));
  }

  return directApproverIds.some((id) => Number(id) === Number(requesterUserId));
};

// NEW: true only when this employee has no Manager/HOD in between
// and reports directly to this specific Business Head.
const isDirectBusinessHeadReport = async (
  goalOwnerUserId,
  businessHeadUserId,
) => {
  const pool = await poolPromise;
  const result = await pool.request().input("UserID", sql.Int, goalOwnerUserId)
    .query(`
            SELECT ReportingManagerID, HODID, BusinessHeadID
            FROM dbo.Users
            WHERE UserID = @UserID
        `);

  const h = result.recordset[0];
  if (!h) return false;

  const hasManager =
    h.ReportingManagerID !== null &&
    h.ReportingManagerID !== undefined &&
    h.ReportingManagerID !== "";

  const hasHOD = h.HODID !== null && h.HODID !== undefined && h.HODID !== "";

  return (
    !hasManager &&
    !hasHOD &&
    h.BusinessHeadID !== null &&
    h.BusinessHeadID !== undefined &&
    h.BusinessHeadID !== "" &&
    Number(h.BusinessHeadID) === Number(businessHeadUserId)
  );
};

module.exports = {
  canApproveOrRejectGoal,
  isDirectBusinessHeadReport,
  // ...export whatever else this file already exports
};

// 6. Update Goal Status (Approve / Reject)
const changeGoalStatus = async (req, res) => {
  const { id } = req.params;
  const { goalStatus } = req.body;
  const userId = req.user?.UserID || req.user?.userId;

  if (!goalStatus) {
    return res
      .status(400)
      .json({ success: false, message: "Status is required." });
  }

  if (COMPLETION_STATUSES.includes(goalStatus)) {
    return res
      .status(400)
      .json({ success: false, message: COMPLETION_STATUS_MESSAGE });
  }

  const transaction = new sql.Transaction(await poolPromise);

  try {
    await transaction.begin();

    const checkReq = new sql.Request(transaction);
    const oldRes = await checkReq
      .input("GoalID", sql.BigInt, id)
      .query(
        "SELECT GoalStatus, UserID, GoalTitle, Quarter FROM dbo.Goals WHERE GoalID = @GoalID",
      );
    if (oldRes.recordset.length === 0) {
      await transaction.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Goal not found." });
    }
    const oldStatus = oldRes.recordset[0].GoalStatus;
    const goalOwnerId = oldRes.recordset[0].UserID;
    const goalTitle = oldRes.recordset[0].GoalTitle;

    if (
      Number(goalOwnerId) !== Number(userId) &&
      (await hasJointAssignment(id, userId, transaction))
    ) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "Joint participants cannot change the goal status.",
      });
    }

    const role = (req.user?.Role || req.user?.role || "").toUpperCase();

    // NEW: Business Head is "final" either after Manager/HOD already approved,
    // OR when this employee reports directly to Business Head (no Manager/HOD stage exists).
    const isCfoRole = ["BUSINESSHEAD", "CFO"].includes(role);
    const isDirectReport = isCfoRole
      ? await isDirectBusinessHeadReport(goalOwnerId, userId)
      : false;

    const isFinalBusinessHeadAction =
      isCfoRole && (oldStatus !== "Submitted" || isDirectReport);

    const isAuthorizedApprover =
      role === "ADMIN" ||
      isFinalBusinessHeadAction ||
      (await canApproveOrRejectGoal(userId, goalOwnerId));

    if (!isAuthorizedApprover) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "You are not authorized to approve or reject this goal.",
      });
    }

    const isFinalApproval = isFinalBusinessHeadAction;
    const isFirstStageApproval =
      ["MANAGER", "HOD"].includes(role) && isAuthorizedApprover;
    const firstStageApprovalStatus =
      role === "MANAGER" ? "Manager Approved" : "HOD Approved";

    const validTransition =
      role === "ADMIN" ||
      (isFinalApproval &&
        [
          "Submitted",
          "HOD Approved",
          "Manager Approved",
          "Reviewed By HOD",
          "Review By Business Head",
          "Business Head Approved",
        ].includes(oldStatus) &&
        ["Approved", "Rejected"].includes(goalStatus)) ||
      (isFirstStageApproval &&
        oldStatus === "Submitted" &&
        [firstStageApprovalStatus, "Rejected"].includes(goalStatus));

    if (!validTransition) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: isFinalApproval
          ? "Final approval is available only after manager/HOD approval."
          : "This goal is not awaiting your approval stage.",
      });
    }

    // Go-live quarters' normal approval windows have already passed, so
    // their goals are not held to them.
    if (role !== "ADMIN" && !isGoLiveOpenQuarter(oldRes.recordset[0].Quarter)) {
      const approvalWindow = isFinalApproval
        ? getCfoApprovalWindow()
        : getManagerHodApprovalWindow();
      if (!approvalWindow.isOpen) {
        await transaction.rollback();
        return res.status(403).json({
          success: false,
          message: isFinalApproval
            ? `CFO approval is available only from day 1 to the end of the last month of each quarter. This quarter's window is ${formatWindowDate(approvalWindow.startDate)} through ${formatWindowDate(approvalWindow.endDate)}.${approvalWindow.note ? ` ${approvalWindow.note}` : ""}`
            : `Manager/HOD approval is available only on days 1-15 of the last month of each quarter. This quarter's window is ${formatWindowDate(approvalWindow.startDate)} through ${formatWindowDate(approvalWindow.endDate)}.${approvalWindow.note ? ` ${approvalWindow.note}` : ""}`,
        });
      }
    }

    const updateReq = new sql.Request(transaction);
    await updateReq
      .input("GoalID", sql.BigInt, id)
      .input("GoalStatus", sql.VarChar, goalStatus)
      .input("BusinessHeadApprovedBy", sql.Int, isFinalApproval ? userId : null)
      .input("IsBusinessHeadApproval", sql.Bit, isFinalApproval).query(`
                           UPDATE dbo.Goals 
                           SET GoalStatus = @GoalStatus, 
                               ModifiedDate = GETDATE(),
                   ApprovedDate = CASE WHEN @GoalStatus IN ('HOD Approved', 'Manager Approved', 'Business Head Approved', 'Approved') THEN GETDATE() ELSE ApprovedDate END,
                   BusinessHeadApprovedBy = CASE WHEN @IsBusinessHeadApproval = 1 AND @GoalStatus = 'Approved' THEN @BusinessHeadApprovedBy ELSE BusinessHeadApprovedBy END,
                   BusinessHeadApprovedDate = CASE WHEN @IsBusinessHeadApproval = 1 AND @GoalStatus = 'Approved' THEN GETDATE() ELSE BusinessHeadApprovedDate END
                           WHERE GoalID = @GoalID
                       `);

    await logGoalHistory(
      transaction,
      id,
      "UPDATE",
      oldStatus,
      goalStatus,
      `Status updated to ${goalStatus}`,
      userId,
    );

    await transaction.commit();

    if (
      goalStatus === "Approved" ||
      goalStatus === "Rejected" ||
      goalStatus.includes("Approved") ||
      goalStatus.includes("Rejected")
    ) {
      try {
        const pool = await poolPromise;
        const employee = await getUserContact(pool, goalOwnerId);
        if (employee) {
          const isApproved = goalStatus.includes("Approved");

          await notifyUser(pool, {
            userId: employee.UserID,
            title: isApproved ? "Goal Approved" : "Goal Rejected",
            message: isApproved
              ? `Your goal "${goalTitle}" has been approved (status: ${getGoalStatusLabel(goalStatus)}).`
              : `Your goal "${goalTitle}" has been rejected (status: ${getGoalStatusLabel(goalStatus)}).`,
            type: isApproved ? "GOAL_APPROVED" : "GOAL_REJECTED",
            referenceId: Number(id),
            referenceType: "Goal",
            createdBy: userId,
          });

          // Only a rejection is emailed: the owner has to revise and resubmit.
          if (!isApproved) {
            sendGoalMail(GoalMailEvent.REJECTED, {
              goalId: Number(id),
              recipientId: employee.UserID,
            });
          }
        }
      } catch (notifyErr) {
        console.error(
          `[NOTIF FAILED] changeGoalStatus notify step. goalId=${id} userId=${goalOwnerId}:`,
          notifyErr,
        );
      }
    }

    return res.status(200).json({
      success: true,
      message: `Goal status updated to ${getGoalStatusLabel(goalStatus)} successfully.`,
    });
  } catch (error) {
    if (transaction._aborted === false && transaction._acquiredConnection) {
      try {
        await transaction.rollback();
      } catch (rbErr) {}
    }
    console.error("Change Goal Status Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while updating goal status.",
      errors: error.message,
    });
  }
};

// 7. Submit Review (HOD or Business Head) — advances GoalStatus based on current stage
const submitGoalReview = async (req, res) => {
  const { goalId, rating, comment } = req.body;
  const userId = req.user?.UserID || req.user?.userId;

  if (!goalId || !rating) {
    return res
      .status(400)
      .json({ success: false, message: "goalId and rating are required." });
  }

  // Defines which status comes next depending on the goal's current status.
  // HOD reviews a goal that is 'HOD Approved' -> moves it to 'Reviewed By HOD'
  // Business Head reviews a goal that is 'Reviewed By HOD' -> moves it to 'Review By Business Head'
  // A Completed goal can still be reviewed by the manager/HOD and by the
  // CFO/Business Head; its status stays Completed.
  const statusFlow = {
    "HOD Approved": "Reviewed By HOD",
    "Reviewed By HOD": "Review By Business Head",
    Completed: "Completed",
  };
  const role = (req.user?.Role || req.user?.role || "").toUpperCase();
  const isCfoReviewer = ["BUSINESSHEAD", "CFO"].includes(role);

  const transaction = new sql.Transaction(await poolPromise);

  try {
    await transaction.begin();

    const checkReq = new sql.Request(transaction);
    const checkRes = await checkReq
      .input("GoalID", sql.BigInt, goalId)
      .query("SELECT * FROM dbo.Goals WHERE GoalID = @GoalID");

    if (checkRes.recordset.length === 0) {
      await transaction.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Goal not found." });
    }

    const existingGoal = checkRes.recordset[0];
    if (
      Number(existingGoal.UserID) !== Number(userId) &&
      (await hasJointAssignment(goalId, userId, transaction))
    ) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "Joint participants cannot submit a goal review.",
      });
    }

    const oldStatus = existingGoal.GoalStatus;
    const newStatus = statusFlow[oldStatus];

    if (!newStatus) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Goal cannot be reviewed while in '${oldStatus}' status.`,
      });
    }

    const isAuthorizedReviewer =
      Number(existingGoal.UserID) !== Number(userId) &&
      (isCfoReviewer ||
        role === "ADMIN" ||
        (await canApproveOrRejectGoal(userId, existingGoal.UserID)));
    if (!isAuthorizedReviewer) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "You are not authorized to review this goal.",
      });
    }

    const completionPercentage = getGoalCompletionPercentage(existingGoal);
    const reviewWindowOpen = isGoalReviewWindowOpen({
      ...existingGoal,
      CompletionPercentage: completionPercentage,
    });
    if (completionPercentage < 100 && !reviewWindowOpen) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "Review opens when the goal is complete or within 10 days of the quarter end.",
      });
    }

    // The ratings tables store the quarter as 'Q1'-'Q4' (VARCHAR(2)), while
    // Goals.Quarter is 'Q2-2026'. A goal belongs to one fiscal year, so the
    // short label is enough to key the rating.
    const reviewQuarter = (
      existingGoal.Quarter ||
      getFiscalQuarter(new Date(existingGoal.Timeline || new Date())).label
    ).slice(0, 2);
    // Manager/HOD and CFO/Business Head ratings live in separate tables so
    // each can review the same goal once per quarter.
    const ratingsTable = isCfoReviewer
      ? "dbo.BusinessHeadRatings"
      : "dbo.HODRatings";
    const duplicateCheckReq = new sql.Request(transaction);
    const duplicateCheckRes = await duplicateCheckReq
      .input("GoalID", sql.BigInt, goalId)
      .input("Quarter", sql.VarChar, reviewQuarter).query(`
        SELECT TOP 1 GoalID
        FROM ${ratingsTable}
        WHERE GoalID = @GoalID AND Quarter = @Quarter
      `);

    if (duplicateCheckRes.recordset.length > 0) {
      await transaction.rollback();
      return res.status(409).json({
        success: false,
        message: "You have already reviewed this goal in this quarter.",
      });
    }

    const insertRatingSql = isCfoReviewer
      ? `INSERT INTO dbo.BusinessHeadRatings
                    (GoalID, Quarter, Rating, FinalRating, Comments, ReviewedBy)
                VALUES (@GoalID, @Quarter, @Rating, @Rating, @Comments, @ReviewedBy);`
      : `INSERT INTO dbo.HODRatings
                    (GoalID, Quarter, Rating, AchievementPercentage, Comments, ReviewedBy)
                VALUES (@GoalID, @Quarter, @Rating, @AchievementPercentage, @Comments, @ReviewedBy);`;

    const updateReq = new sql.Request(transaction);
    await updateReq
      .input("GoalID", sql.BigInt, goalId)
      .input("Quarter", sql.VarChar, reviewQuarter)
      .input("Rating", sql.Int, rating)
      .input("AchievementPercentage", sql.Decimal(5, 2), Number(rating) * 20)
      .input("Comments", sql.NVarChar, comment || null)
      .input("ReviewedBy", sql.Int, userId)
      .input("GoalStatus", sql.VarChar, newStatus).query(`
                ${insertRatingSql}

                UPDATE dbo.Goals
                SET GoalStatus = @GoalStatus,
                    ModifiedDate = GETDATE()
                WHERE GoalID = @GoalID;
            `);

    await logGoalHistory(
      transaction,
      goalId,
      "UPDATE",
      oldStatus,
      newStatus,
      `Reviewed with rating ${rating}/5. Comment: ${comment || "No comment provided"}`,
      userId,
    );

    await transaction.commit();

    // Notify the relevant people that a review was submitted. This never
    // affects the response — the review has already been committed.
    try {
      const pool = await poolPromise;
      const employee = await getUserContact(pool, existingGoal.UserID);
      const isBusinessHeadReview = isCfoReviewer; // Business Head / CFO stage
      const reviewMail = { goalId: Number(goalId), rating, comment };

      if (employee) {
        const employeeName = `${employee.FirstName} ${employee.LastName}`;

        if (!isBusinessHeadReview) {
          // HOD review stage: notify the employee only.
          await notifyUser(pool, {
            userId: employee.UserID,
            title: "Goal Reviewed",
            message: `Your goal "${existingGoal.GoalTitle}" was reviewed with a rating of ${rating}/5. Comment: ${comment || "No comment provided"}`,
            type: "GOAL_REVIEWED",
            referenceId: Number(goalId),
            referenceType: "Goal",
            createdBy: userId,
          });
          sendGoalMail(GoalMailEvent.REVIEWED, {
            ...reviewMail,
            recipientId: employee.UserID,
          });
        } else {
          // Business Head / CFO review stage: notify the employee AND the HOD
          // who approved this goal earlier, so both know the CFO reviewed it.
          await notifyUser(pool, {
            userId: employee.UserID,
            title: "Goal Reviewed by Business Head/CFO",
            message: `Your goal "${existingGoal.GoalTitle}" was reviewed by the Business Head/CFO with a rating of ${rating}/5. Comment: ${comment || "No comment provided"}`,
            type: "CFO_REVIEWED",
            referenceId: Number(goalId),
            referenceType: "Goal",
            createdBy: userId,
          });
          sendGoalMail(GoalMailEvent.CFO_REVIEWED, {
            ...reviewMail,
            recipientId: employee.UserID,
          });

          if (employee.HODID) {
            const hod = await getUserContact(pool, employee.HODID);
            if (hod) {
              await notifyUser(pool, {
                userId: hod.UserID,
                title: "Goal Reviewed by Business Head/CFO",
                message: `The goal "${existingGoal.GoalTitle}" (${employeeName}), which you approved, was reviewed by the Business Head/CFO with a rating of ${rating}/5.`,
                type: "CFO_REVIEWED",
                referenceId: Number(goalId),
                referenceType: "Goal",
                createdBy: userId,
              });
              sendGoalMail(GoalMailEvent.CFO_REVIEWED_APPROVER, {
                ...reviewMail,
                recipientId: hod.UserID,
              });
            }
          }
        }
      }
    } catch (notifyErr) {
      console.error(
        `[NOTIF FAILED] submitGoalReview notify step. goalId=${goalId} userId=${existingGoal.UserID}:`,
        notifyErr,
      );
    }

    return res.status(200).json({
      success: true,
      message: `Feedback submitted successfully. Goal status updated to '${getGoalStatusLabel(newStatus)}'.`,
    });
  } catch (error) {
    if (transaction._aborted === false && transaction._acquiredConnection) {
      try {
        await transaction.rollback();
      } catch (rbErr) {}
    }
    console.error("Submit Goal Review Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while submitting feedback.",
      errors: error.message,
    });
  }
};

const getJointGoals = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;

  try {
    const data = await jointAccountabilityModel.getJointGoalsForUser(userId);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("Get Joint Goals Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching joint goals.",
      errors: error.message,
    });
  }
};

const updateJointAccountabilityStatus = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;
  const { status } = req.body;

  if (!["Accepted", "Declined"].includes(status)) {
    return res.status(400).json({ success: false, message: "Invalid status." });
  }

  try {
    const updated =
      await jointAccountabilityModel.updateJointAccountabilityStatus(
        req.params.id,
        userId,
        status,
      );
    if (!updated) {
      return res
        .status(404)
        .json({ success: false, message: "Not found or not yours to update." });
    }
    return res.status(200).json({ success: true, data: updated });
  } catch (error) {
    console.error("Update Joint Accountability Status Error:", error);
    return res.status(500).json({
      success: false,
      message:
        "Internal server error while updating joint accountability status.",
      errors: error.message,
    });
  }
};

const isSubGoalCompleted = (subGoal) => subGoal?.Status === "Completed";

const getSubGoalProgress = (subGoals) => ({
  completedCount: subGoals.filter(isSubGoalCompleted).length,
  totalCount: subGoals.length,
});

// Shared guard for sub-goal status changes. Locks the goal and its
// sub-goals so the "last pending sub-goal" check cannot race. Only the goal
// owner may tick sub-goals, and only while the goal is Approved; they are
// read-only while completion is submitted or approved.
const loadSubGoalForStatusChange = async (
  transaction,
  goalId,
  subGoalId,
  userId,
) => {
  const goal = await getGoalForCompletion(transaction, goalId);
  if (!goal) {
    return { status: 404, message: "Goal not found." };
  }

  if (Number(goal.UserID) !== Number(userId)) {
    return {
      status: 403,
      message: "Only the goal owner can update sub-goal status.",
    };
  }

  if (COMPLETION_STATUSES.includes(goal.GoalStatus)) {
    return {
      status: 400,
      message: `Sub-goals are read-only while the goal is '${getGoalStatusLabel(goal.GoalStatus)}'.`,
    };
  }

  if (goal.GoalStatus !== "Approved") {
    return {
      status: 400,
      message:
        "Sub-goal status can be updated only after the goal is approved.",
    };
  }

  const notStartedMessage = getGoalNotStartedMessage(goal);
  if (notStartedMessage) {
    return { status: 400, message: notStartedMessage };
  }

  const subGoalsResult = await new sql.Request(transaction).input(
    "GoalID",
    sql.BigInt,
    goalId,
  ).query(`
      SELECT SubGoalID, SubGoalTitle, Status
      FROM dbo.GoalSubGoals WITH (UPDLOCK, HOLDLOCK)
      WHERE GoalID = @GoalID
    `);
  const subGoals = subGoalsResult.recordset;
  const subGoal = subGoals.find(
    (item) => String(item.SubGoalID) === String(subGoalId),
  );
  if (!subGoal) {
    return { status: 404, message: "Sub-goal not found." };
  }

  return { goal, subGoals, subGoal };
};

// The target is the last pending sub-goal when every other one is Completed.
const isLastPendingSubGoal = (subGoals, subGoal) =>
  !isSubGoalCompleted(subGoal) &&
  subGoals.every(
    (item) =>
      String(item.SubGoalID) === String(subGoal.SubGoalID) ||
      isSubGoalCompleted(item),
  );

// PUT /goals/:goalId/subgoals/:subGoalId/status  body: { Status }
// Ticks or unticks one sub-goal. Ticking the last pending one must go
// through completeLastSubGoalAndSubmit so the goal is submitted with it.
const updateSubGoalStatus = async (req, res) => {
  const { goalId, subGoalId } = req.params;
  const { Status } = req.body;
  const userId = req.user?.UserID || req.user?.userId;

  if (!SUB_GOAL_STATUSES.includes(Status)) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid status value." });
  }

  const transaction = new sql.Transaction(await poolPromise);

  try {
    await transaction.begin();

    const { subGoals, subGoal, status, message } =
      await loadSubGoalForStatusChange(transaction, goalId, subGoalId, userId);
    if (status) {
      await transaction.rollback();
      return res.status(status).json({ success: false, message });
    }

    const oldStatus = getSubGoalStatus(subGoal.Status);
    if (oldStatus === Status) {
      await transaction.rollback();
      return res.status(200).json({
        success: true,
        message: "Sub-goal status is unchanged.",
        data: getSubGoalProgress(subGoals),
      });
    }

    if (Status === "Completed" && isLastPendingSubGoal(subGoals, subGoal)) {
      await transaction.rollback();
      return res.status(409).json({
        success: false,
        requiresCompletionSubmit: true,
        message:
          "This is the last pending sub-goal. Completing it submits the goal for completion approval.",
      });
    }

    await new sql.Request(transaction)
      .input("SubGoalID", sql.BigInt, subGoalId)
      .input("Status", sql.VarChar, Status).query(`
        UPDATE dbo.GoalSubGoals
        SET Status = @Status
        WHERE SubGoalID = @SubGoalID
      `);

    await logGoalHistory(
      transaction,
      goalId,
      "UPDATE",
      oldStatus,
      Status,
      `Sub-goal "${subGoal.SubGoalTitle}" status updated to ${Status}`,
      userId,
    );

    await transaction.commit();

    return res.status(200).json({
      success: true,
      message: "Sub-goal status updated successfully.",
      data: getSubGoalProgress(
        subGoals.map((item) => (item === subGoal ? { ...item, Status } : item)),
      ),
    });
  } catch (error) {
    await rollbackQuietly(transaction);
    console.error("Update Sub-Goal Status Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while updating sub-goal status.",
      errors: error.message,
    });
  }
};

// ---------------- Goal completion approval ----------------
// Owner requests completion of an Approved goal; the owner's direct
// approver (Reporting Manager, else HOD, else the CFO for users who have
// neither and report directly to the CFO) approves or rejects it.

const COMPLETION_REMARK_MAX_LENGTH = 500;

const getCompletionApproverId = async (transaction, ownerUserId) => {
  const result = await new sql.Request(transaction).input(
    "OwnerUserID",
    sql.Int,
    ownerUserId,
  ).query(`
      SELECT COALESCE(ReportingManagerID, HODID, BusinessHeadID) AS ApproverID
      FROM dbo.Users
      WHERE UserID = @OwnerUserID
    `);
  const approverId = result.recordset[0]?.ApproverID;
  return approverId === null || approverId === undefined
    ? null
    : Number(approverId);
};

const getGoalForCompletion = async (transaction, goalId) => {
  const result = await new sql.Request(transaction).input(
    "GoalID",
    sql.BigInt,
    goalId,
  ).query(`
      SELECT GoalID, UserID, GoalTitle, GoalStatus, Weightage, StartDate,
             Timeline
      FROM dbo.Goals WITH (UPDLOCK, ROWLOCK)
      WHERE GoalID = @GoalID
    `);
  return result.recordset[0] || null;
};

// Completion can be requested at any time (including after the End Date) once
// the goal is finally Approved and its start date has arrived.

// A goal approved ahead of its quarter (e.g. a Q4 goal approved during Q3)
// cannot be worked on or completed until its start date arrives.
const getGoalNotStartedMessage = (goal) => {
  const startKey = toDateKey(goal?.StartDate);
  if (!startKey) return null;
  const today = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const todayKey = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  return todayKey < startKey
    ? `This goal starts on ${startKey}. Sub-goals and completion open from that date.`
    : null;
};

const rollbackQuietly = async (transaction) => {
  if (transaction._aborted === false && transaction._acquiredConnection) {
    try {
      await transaction.rollback();
    } catch (rbErr) {}
  }
};

// Shared guard for approve/reject: goal exists, caller is the owner's
// direct approver, and the goal is awaiting completion approval.
const loadGoalForCompletionDecision = async (transaction, goalId, userId) => {
  const goal = await getGoalForCompletion(transaction, goalId);
  if (!goal) {
    return { status: 404, message: "Goal not found." };
  }

  const approverId = await getCompletionApproverId(transaction, goal.UserID);
  if (approverId === null) {
    return {
      status: 403,
      message:
        "This goal's owner has no Reporting Manager, HOD or CFO to approve completion.",
    };
  }
  if (approverId !== Number(userId) || Number(goal.UserID) === Number(userId)) {
    return {
      status: 403,
      message:
        "Only the goal owner's Reporting Manager (or HOD, or CFO if neither) can approve or reject completion.",
    };
  }

  if (goal.GoalStatus !== "Completion Submitted") {
    return {
      status: 400,
      message: `This goal is not awaiting completion approval (current status: ${getGoalStatusLabel(goal.GoalStatus)}).`,
    };
  }

  return { goal };
};

const notifyCompletionEvent = async ({
  recipientId,
  goalId,
  title,
  message,
  type,
  createdBy,
  mailEvent,
  mailContext = {},
}) => {
  try {
    const pool = await poolPromise;
    const recipient = await getUserContact(pool, recipientId);
    if (!recipient) return;

    await notifyUser(pool, {
      userId: recipient.UserID,
      title,
      message,
      type,
      referenceId: Number(goalId),
      referenceType: "Goal",
      createdBy,
    });
    sendGoalMail(mailEvent, {
      ...mailContext,
      goalId: Number(goalId),
      recipientId: recipient.UserID,
    });
  } catch (notifyErr) {
    console.error(
      `[NOTIF FAILED] ${type} notify step. goalId=${goalId} recipientId=${recipientId}:`,
      notifyErr,
    );
  }
};

// Approved -> Completion Submitted. Returns false if the status changed
// concurrently.
const markGoalCompletionSubmitted = async (transaction, goalId) => {
  const result = await new sql.Request(transaction).input(
    "GoalID",
    sql.BigInt,
    goalId,
  ).query(`
      UPDATE dbo.Goals
      SET GoalStatus = 'Completion Submitted',
          CompletionRequestedDate = GETDATE(),
          CompletionRemark = NULL,
          ModifiedDate = GETDATE()
      WHERE GoalID = @GoalID AND GoalStatus = 'Approved'
    `);
  return result.rowsAffected[0] === 1;
};

const notifyCompletionRequested = ({ approverId, goal, userId }) =>
  notifyCompletionEvent({
    recipientId: approverId,
    goalId: goal.GoalID,
    title: "Goal Completion Requested",
    message: `Completion has been requested for the goal "${goal.GoalTitle}" and is awaiting your approval.`,
    type: "GOAL_COMPLETION_REQUESTED",
    createdBy: userId,
    mailEvent: GoalMailEvent.COMPLETION_REQUESTED,
  });

// POST /goals/:id/completion/request
const requestGoalCompletion = async (req, res) => {
  const { id } = req.params;
  const userId = req.user?.UserID || req.user?.userId;
  const transaction = new sql.Transaction(await poolPromise);

  try {
    await transaction.begin();

    const goal = await getGoalForCompletion(transaction, id);
    if (!goal) {
      await transaction.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Goal not found." });
    }

    if (Number(goal.UserID) !== Number(userId)) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: "Only the goal owner can request completion.",
      });
    }

    if (goal.GoalStatus !== "Approved") {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Only Final Approved goals can be submitted for completion (current status: ${getGoalStatusLabel(goal.GoalStatus)}).`,
      });
    }

    const notStartedMessage = getGoalNotStartedMessage(goal);
    if (notStartedMessage) {
      await transaction.rollback();
      return res
        .status(400)
        .json({ success: false, message: notStartedMessage });
    }

    // Pending sub-goals do not block a completion request (e.g. Mark Complete
    // on an overdue goal from the Add Goal page or Goal Management). Goal
    // pages still offer the tick-the-last-sub-goal path.

    const approverId = await getCompletionApproverId(transaction, goal.UserID);
    if (approverId === null) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "You have no Reporting Manager, HOD or CFO assigned to approve goal completion.",
      });
    }

    if (!(await markGoalCompletionSubmitted(transaction, id))) {
      await transaction.rollback();
      return res.status(409).json({
        success: false,
        message: "This goal's status changed. Refresh and try again.",
      });
    }

    await transaction.commit();

    await notifyCompletionRequested({ approverId, goal, userId });

    return res.status(200).json({
      success: true,
      message: "Goal completion submitted for approval.",
    });
  } catch (error) {
    await rollbackQuietly(transaction);
    console.error("Request Goal Completion Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while requesting goal completion.",
      errors: error.message,
    });
  }
};

// POST /goals/:goalId/subgoals/:subGoalId/complete-and-submit
// Ticks the goal's last pending sub-goal and submits the goal for completion
// approval in one transaction. The backend verifies it really is the last
// pending sub-goal.
const completeLastSubGoalAndSubmit = async (req, res) => {
  const { goalId, subGoalId } = req.params;
  const userId = req.user?.UserID || req.user?.userId;
  const transaction = new sql.Transaction(await poolPromise);

  try {
    await transaction.begin();

    const { goal, subGoals, subGoal, status, message } =
      await loadSubGoalForStatusChange(transaction, goalId, subGoalId, userId);
    if (status) {
      await transaction.rollback();
      return res.status(status).json({ success: false, message });
    }

    if (!isLastPendingSubGoal(subGoals, subGoal)) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: isSubGoalCompleted(subGoal)
          ? "This sub-goal is already completed."
          : "This is not the last pending sub-goal. Complete the other sub-goals first.",
      });
    }

    const approverId = await getCompletionApproverId(transaction, goal.UserID);
    if (approverId === null) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message:
          "You have no Reporting Manager, HOD or CFO assigned to approve goal completion.",
      });
    }

    await new sql.Request(transaction).input("SubGoalID", sql.BigInt, subGoalId)
      .query(`
        UPDATE dbo.GoalSubGoals
        SET Status = 'Completed'
        WHERE SubGoalID = @SubGoalID
      `);

    if (!(await markGoalCompletionSubmitted(transaction, goalId))) {
      await transaction.rollback();
      return res.status(409).json({
        success: false,
        message: "This goal's status changed. Refresh and try again.",
      });
    }

    await logGoalHistory(
      transaction,
      goalId,
      "UPDATE",
      getSubGoalStatus(subGoal.Status),
      "Completed",
      `Sub-goal "${subGoal.SubGoalTitle}" status updated to Completed; goal submitted for completion approval`,
      userId,
    );

    await transaction.commit();

    await notifyCompletionRequested({ approverId, goal, userId });

    return res.status(200).json({
      success: true,
      message:
        "Last sub-goal completed. Goal submitted for completion approval.",
    });
  } catch (error) {
    await rollbackQuietly(transaction);
    console.error("Complete Last Sub-Goal Error:", error);
    return res.status(500).json({
      success: false,
      message:
        "Internal server error while completing the sub-goal and submitting the goal.",
      errors: error.message,
    });
  }
};

// POST /goals/:id/completion/approve
const approveGoalCompletion = async (req, res) => {
  const { id } = req.params;
  const userId = req.user?.UserID || req.user?.userId;
  const transaction = new sql.Transaction(await poolPromise);

  try {
    await transaction.begin();

    const { goal, status, message } = await loadGoalForCompletionDecision(
      transaction,
      id,
      userId,
    );
    if (!goal) {
      await transaction.rollback();
      return res.status(status).json({ success: false, message });
    }

    const updateResult = await new sql.Request(transaction)
      .input("GoalID", sql.BigInt, id)
      .input("CompletionApprovedBy", sql.Int, userId).query(`
        UPDATE dbo.Goals
        SET GoalStatus = 'Completed',
            AchievedWeightage = Weightage,
            CompletionApprovedBy = @CompletionApprovedBy,
            CompletedDate = GETDATE(),
            ModifiedDate = GETDATE()
        WHERE GoalID = @GoalID AND GoalStatus = 'Completion Submitted'
      `);
    if (updateResult.rowsAffected[0] !== 1) {
      await transaction.rollback();
      return res.status(409).json({
        success: false,
        message: "This goal's status changed. Refresh and try again.",
      });
    }

    await transaction.commit();

    await notifyCompletionEvent({
      recipientId: goal.UserID,
      goalId: id,
      title: "Goal Completion Approved",
      message: `Completion of your goal "${goal.GoalTitle}" has been approved.`,
      type: "GOAL_COMPLETION_APPROVED",
      createdBy: userId,
      mailEvent: GoalMailEvent.COMPLETION_APPROVED,
    });

    return res.status(200).json({
      success: true,
      message: "Goal completion approved.",
      data: { GoalID: Number(id), AchievedWeightage: Number(goal.Weightage) },
    });
  } catch (error) {
    await rollbackQuietly(transaction);
    console.error("Approve Goal Completion Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while approving goal completion.",
      errors: error.message,
    });
  }
};

// POST /goals/:id/completion/reject  body: { CompletionRemark }
const rejectGoalCompletion = async (req, res) => {
  const { id } = req.params;
  const userId = req.user?.UserID || req.user?.userId;
  const remark = String(req.body?.CompletionRemark ?? "").trim();

  if (!remark) {
    return res.status(400).json({
      success: false,
      message: "A remark is required to reject goal completion.",
      errors: { CompletionRemark: "Remark is required." },
    });
  }
  if (remark.length > COMPLETION_REMARK_MAX_LENGTH) {
    return res.status(400).json({
      success: false,
      message: `Remark cannot exceed ${COMPLETION_REMARK_MAX_LENGTH} characters.`,
      errors: {
        CompletionRemark: `Remark cannot exceed ${COMPLETION_REMARK_MAX_LENGTH} characters.`,
      },
    });
  }

  const transaction = new sql.Transaction(await poolPromise);

  try {
    await transaction.begin();

    const { goal, status, message } = await loadGoalForCompletionDecision(
      transaction,
      id,
      userId,
    );
    if (!goal) {
      await transaction.rollback();
      return res.status(status).json({ success: false, message });
    }

    const updateResult = await new sql.Request(transaction)
      .input("GoalID", sql.BigInt, id)
      .input(
        "CompletionRemark",
        sql.NVarChar(COMPLETION_REMARK_MAX_LENGTH),
        remark,
      ).query(`
        UPDATE dbo.Goals
        SET GoalStatus = 'Approved',
            CompletionRemark = @CompletionRemark,
            ModifiedDate = GETDATE()
        WHERE GoalID = @GoalID AND GoalStatus = 'Completion Submitted'
      `);
    if (updateResult.rowsAffected[0] !== 1) {
      await transaction.rollback();
      return res.status(409).json({
        success: false,
        message: "This goal's status changed. Refresh and try again.",
      });
    }

    await transaction.commit();

    await notifyCompletionEvent({
      recipientId: goal.UserID,
      goalId: id,
      title: "Goal Completion Rejected",
      message: `Completion of your goal "${goal.GoalTitle}" was not approved. Remark: ${remark}`,
      type: "GOAL_COMPLETION_REJECTED",
      createdBy: userId,
      mailEvent: GoalMailEvent.COMPLETION_REJECTED,
      mailContext: { remark },
    });

    return res.status(200).json({
      success: true,
      message: "Goal completion rejected. The goal is back in Approved status.",
    });
  } catch (error) {
    await rollbackQuietly(transaction);
    console.error("Reject Goal Completion Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while rejecting goal completion.",
      errors: error.message,
    });
  }
};

// GET /goals/completion-requests/pending
const getPendingCompletionRequests = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;

  try {
    const pool = await poolPromise;
    const result = await pool.request().input("ApproverID", sql.Int, userId)
      .query(`
        SELECT g.GoalID, g.GoalNumber, g.GoalTitle, g.Weightage, g.Quarter,
               g.CompletionRequestedDate,
               u.UserID AS EmployeeID,
               LTRIM(RTRIM(CONCAT(u.FirstName, ' ', u.LastName))) AS EmployeeName
        FROM dbo.Goals g
        INNER JOIN dbo.Users u ON u.UserID = g.UserID
        WHERE g.GoalStatus = 'Completion Submitted'
          AND COALESCE(u.ReportingManagerID, u.HODID, u.BusinessHeadID) = @ApproverID
          AND g.UserID <> @ApproverID
        ORDER BY g.CompletionRequestedDate ASC
      `);

    return res.status(200).json({ success: true, data: result.recordset });
  } catch (error) {
    console.error("Get Pending Completion Requests Error:", error);
    return res.status(500).json({
      success: false,
      message:
        "Internal server error while fetching pending completion requests.",
      errors: error.message,
    });
  }
};

// 'YYYY-MM-DD' -> 'DD/MM/YYYY' for messages shown to the user.
const formatDisplayDateKey = (dateKey) =>
  dateKey.split("-").reverse().join("/");

// The goal-entry window that is open now, or else the next one to open (this
// quarter's, days 1-7 of its last month, if still ahead; otherwise the next
// quarter's), with the quarter its goals are added for: the quarter after
// the window's own.
const getRelevantGoalCreationWindow = (now = new Date()) => {
  const currentWindow = getGoalCreationWindow(now);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const window =
    currentWindow.isOpen || currentWindow.startDate > today
      ? currentWindow
      : getGoalCreationWindow(
          getQuarterStartDate(
            getNextFiscalQuarter(getFiscalQuarter(now).quarterEndDate)
              .quarterEndDate,
          ),
        );

  return {
    isOpen: currentWindow.isOpen,
    startDate: formatLocalDateKey(window.startDate),
    endDate: formatLocalDateKey(window.endDate),
    targetQuarter: getNextFiscalQuarter(
      getFiscalQuarter(window.startDate).quarterEndDate,
    ).label,
  };
};

// 7. Whether the user can add goals now (Goal Management "Add Goal").
// Blocked while no quarter is open for entry, or once every open quarter's
// active goals (every status except Draft, Rejected and Cancelled) total
// 100%. The target-quarter fields describe the normal window.
const getAddGoalStatus = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;
  const window = getRelevantGoalCreationWindow();
  const openQuarters = getOpenGoalEntryQuarters();
  const quarterLabels = [
    ...new Set([
      window.targetQuarter,
      ...openQuarters.map((quarter) => quarter.label),
    ]),
  ];

  try {
    const pool = await poolPromise;
    const request = pool.request().input("UserID", sql.Int, userId);
    quarterLabels.forEach((label, index) =>
      request.input(`Quarter${index}`, sql.VarChar, label),
    );
    const result = await request.query(`
        SELECT Quarter, ISNULL(SUM(Weightage), 0) AS TotalWeightage
        FROM dbo.Goals
        WHERE UserID = @UserID
          AND Quarter IN (${quarterLabels.map((_, index) => `@Quarter${index}`).join(", ")})
          AND GoalStatus NOT IN ('Draft', 'Rejected', 'Cancelled')
        GROUP BY Quarter
      `);

    const activeHundredthsByQuarter = new Map(
      result.recordset.map((row) => [
        row.Quarter,
        toWeightageHundredths(row.TotalWeightage),
      ]),
    );
    const getQuarterAllocation = (label) => {
      const hundredths = activeHundredthsByQuarter.get(label) || 0;
      return {
        activeWeightage: Number(formatWeightageHundredths(hundredths)),
        isFullyAllocated: hundredths >= FULL_ALLOCATION_HUNDREDTHS,
      };
    };

    const targetAllocation = getQuarterAllocation(window.targetQuarter);
    const openQuarterStatuses = openQuarters.map((quarter) => ({
      ...toEntryQuarterSummary(quarter),
      ...getQuarterAllocation(quarter.label),
    }));

    let reason = null;
    if (openQuarterStatuses.length === 0) {
      reason = `Goals for ${window.targetQuarter} can be added from ${formatDisplayDateKey(window.startDate)} to ${formatDisplayDateKey(window.endDate)}.`;
    } else if (
      openQuarterStatuses.every((quarter) => quarter.isFullyAllocated)
    ) {
      reason = `${openQuarterStatuses.map((quarter) => quarter.quarter).join(", ")} goals already total 100%.`;
    }

    return res.status(200).json({
      success: true,
      data: {
        targetQuarter: window.targetQuarter,
        window: {
          isOpen: window.isOpen,
          startDate: window.startDate,
          endDate: window.endDate,
        },
        activeWeightage: targetAllocation.activeWeightage,
        isFullyAllocated: targetAllocation.isFullyAllocated,
        openQuarters: openQuarterStatuses,
        canAddGoal: reason === null,
        reason,
      },
    });
  } catch (error) {
    console.error("Get Add Goal Status Error:", error);
    return res.status(500).json({
      success: false,
      message:
        "Internal server error while checking whether goals can be added.",
      errors: error.message,
    });
  }
};

// 8. Pending goals for the Add Goal page (information + Mark Complete only;
// nothing here blocks adding goals). ?quarter= is the target quarter the
// user is adding goals for; without a valid one, the normal next quarter.
//   overdue:        finally Approved goals from any quarter whose End Date
//                   has passed and that the user has not marked complete.
//                   (Completion Submitted / Completed goals are excluded.)
//   broughtForward: Approved goals from an earlier quarter whose End Date
//                   falls inside the target quarter and has not passed.
//                   Goals ending two or more quarters away are not shown.
const getPendingGoals = async (req, res) => {
  const userId = req.user?.UserID || req.user?.userId;
  const target =
    getFiscalQuarterBoundsFromLabel(req.query?.quarter) ||
    getTargetGoalQuarterBounds();
  const todayKey = formatLocalDateKey(new Date());

  try {
    const pool = await poolPromise;
    const result = await pool
      .request()
      .input("UserID", sql.Int, userId)
      .input("Today", sql.Date, todayKey)
      .input("TargetStart", sql.Date, target.startKey)
      .input("TargetEnd", sql.Date, target.endKey).query(`
        SELECT g.GoalID, g.GoalNumber, g.GoalTitle, g.Quarter, g.Weightage,
               g.StartDate, g.Timeline,
               CASE WHEN ${isOverdueGoal("g", "@Today")} THEN 1 ELSE 0 END AS IsOverdue
        FROM dbo.Goals g
        WHERE g.UserID = @UserID
          AND (
            ${isOverdueGoal("g", "@Today")}
            OR (
              g.GoalStatus IN ('Approved', 'Running', 'Postpone')
              AND g.QuarterEndDate < @TargetStart
              AND g.Timeline >= @TargetStart
              AND g.Timeline <= @TargetEnd
              AND g.Timeline >= @Today
            )
          )
        ORDER BY g.Timeline, g.GoalNumber, g.GoalID
      `);

    const dayNumber = (dateKey) => {
      const [year, month, day] = dateKey.split("-").map(Number);
      return Date.UTC(year, month - 1, day) / 86400000;
    };
    const toPendingGoal = (row) => {
      const endDate = toDateKey(row.Timeline);
      return {
        GoalID: row.GoalID,
        GoalNumber: row.GoalNumber,
        GoalTitle: row.GoalTitle,
        Quarter: row.Quarter,
        Weightage: Number(row.Weightage),
        StartDate: toDateKey(row.StartDate),
        Timeline: endDate,
        DaysOverdue:
          row.IsOverdue === 1 ? dayNumber(todayKey) - dayNumber(endDate) : 0,
      };
    };

    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      data: {
        targetQuarter: toEntryQuarterSummary(target),
        overdue: result.recordset
          .filter((row) => row.IsOverdue === 1)
          .map(toPendingGoal),
        broughtForward: result.recordset
          .filter((row) => row.IsOverdue !== 1)
          .map(toPendingGoal),
      },
    });
  } catch (error) {
    console.error("Get Pending Goals Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching your pending goals.",
      errors: error.message,
    });
  }
};

module.exports = {
  getGoals,
  getMyQuarterSummary,
  getQuarterGoalDetails,
  getAddGoalStatus,
  getPendingGoals,
  getJointAccountabilityUsers,
  getGoalById,
  createGoal,
  getGoalSheet,
  saveGoalSheet,
  getRejectedGoalSheet,
  saveRejectedGoalSheet,
  downloadGoalSheetTemplate,
  importGoalSheet,
  updateGoal,
  saveGoalWeightages,
  deleteGoal,
  changeGoalStatus,
  submitGoalReview,
  getAllEmployeeGoals,
  getJointGoals,
  updateJointAccountabilityStatus,
  getGoalHistory,
  updateSubGoalStatus,
  completeLastSubGoalAndSubmit,
  getTeamGoals,
  requestGoalCompletion,
  approveGoalCompletion,
  rejectGoalCompletion,
  getPendingCompletionRequests,
  canApproveOrRejectGoal,
};
