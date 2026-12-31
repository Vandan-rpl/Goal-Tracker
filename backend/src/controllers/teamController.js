const { poolPromise, sql } = require("../config/db");
const { notifyUser } = require("../services/notifyService");
const { sendGoalMail } = require("../services/goalMailService");
const { GoalMailEvent, getGoalStatusLabel } = require("../constants/goalConstants");
const { canApproveOrRejectGoal } = require("./goalController");
const { isGoLiveOpenQuarter } = require("../utils/fiscalQuarter");

// Goals waiting for a Manager/HOD's approval, which drive the dot when one
// person's direct reports are fetched (GET /members/:userId): only
// "Submitted", the one status they can act on. (The logged-in user's own
// view is a flat list with its own pending count instead.)
const MANAGER_HOD_PENDING_STATUSES = ["Submitted"];

// Pending: active users with a goal waiting for approval.
// Up: every manager above them (Reporting Manager or HOD, walked up the tree,
// the same links the page expands), so the dot shows on each of them.
const pendingCte = (statuses) => `
  WITH Pending AS (
    SELECT DISTINCT g.UserID
    FROM dbo.Goals g
    INNER JOIN dbo.Users pu ON pu.UserID = g.UserID AND pu.IsActive = 1
    WHERE g.GoalStatus IN (${statuses.map((s) => `'${s}'`).join(", ")})
  ),
  Up AS (
    SELECT m.ManagerID, 1 AS Depth
    FROM Pending p
    INNER JOIN dbo.Users pu ON pu.UserID = p.UserID
    CROSS APPLY (VALUES (pu.ReportingManagerID), (pu.HODID)) m(ManagerID)
    WHERE m.ManagerID IS NOT NULL AND m.ManagerID <> p.UserID
    UNION ALL
    SELECT m.ManagerID, up.Depth + 1
    FROM Up up
    INNER JOIN dbo.Users mu ON mu.UserID = up.ManagerID
    CROSS APPLY (VALUES (mu.ReportingManagerID), (mu.HODID)) m(ManagerID)
    WHERE m.ManagerID IS NOT NULL AND m.ManagerID <> up.ManagerID AND up.Depth < 15
  )
`;

const PENDING_COLUMNS = `
  CASE WHEN u.UserID IN (SELECT UserID FROM Pending) THEN 1 ELSE 0 END AS HasPendingGoals,
  CASE WHEN u.UserID IN (SELECT ManagerID FROM Up) THEN 1 ELSE 0 END AS TeamHasPendingGoals,
`;

const getTeamMembers = async (req, res) => {
  try {
    const loggedInId = req.user?.UserID || req.user?.userId;
    const loggedInRole = (req.user?.Role || req.user?.role || "").toUpperCase();

    // If a :userId param is passed, we're expanding a specific row in the
    // tree (e.g. Business Head clicked on a Manager) — fetch that person's
    // direct reports instead of the logged-in user's own.
    // Otherwise, default to the logged-in user's own direct reports (top level).
    const managerId = req.params.userId
      ? Number(req.params.userId)
      : loggedInId;

    // Only apply the special "Business Head root" query when we're looking
    // at the actual logged-in Business Head's own top-level view. Once
    // expanding further down the tree (e.g. that Manager's own reports),
    // it's a normal Manager/HOD lookup regardless of the logged-in user's role.
    const isBusinessHeadRootView =
      loggedInRole === "BUSINESSHEAD" && managerId === loggedInId;

    const pool = await poolPromise;
    const request = pool.request();
    request.input("ManagerID", sql.Int, managerId);

    const PENDING_CTE = pendingCte(MANAGER_HOD_PENDING_STATUSES);

    let query = "";
    if (isBusinessHeadRootView) {
      // The CFO gets one flat list (no tree): the people at the top of
      // their tree (direct reports, or reporting to them as Manager/HOD)
      // plus everyone below those, walked down the Reporting Manager / HOD
      // links. PendingGoals counts goals waiting for the CFO's approval:
      // Manager/HOD approved ones, and Submitted ones of direct reports
      // (no Manager or HOD), the same goals the CFO can approve.
      // Most pending first.
      query = `
                WITH Scope AS (
                  SELECT u.UserID, 0 AS Depth
                  FROM dbo.Users u
                  WHERE u.BusinessHeadID = @ManagerID
                    AND u.IsActive = 1
                    AND u.UserID <> @ManagerID
                    AND (
                        (u.ReportingManagerID IS NULL AND u.HODID IS NULL)
                        OR u.ReportingManagerID = @ManagerID
                        OR u.HODID = @ManagerID
                    )
                  UNION ALL
                  SELECT sub.UserID, s.Depth + 1
                  FROM Scope s
                  INNER JOIN dbo.Users sub
                    ON sub.IsActive = 1
                   AND (sub.ReportingManagerID = s.UserID OR sub.HODID = s.UserID)
                  WHERE sub.UserID <> @ManagerID AND sub.UserID <> s.UserID AND s.Depth < 15
                )
                SELECT u.UserID, u.FirstName, u.LastName, u.Designation, u.Role,
                  LTRIM(RTRIM(CONCAT(rm.FirstName, ' ', rm.LastName))) AS ReportingManagerName,
                  (SELECT COUNT(*) FROM dbo.Goals g WHERE g.UserID = u.UserID AND g.GoalStatus <> 'Draft') AS TotalGoals,
                  (SELECT COUNT(*) FROM dbo.Goals g
                    WHERE g.UserID = u.UserID
                      AND (
                        g.GoalStatus IN ('Manager Approved', 'HOD Approved', 'Reviewed By HOD', 'Review By Business Head')
                        OR (
                          g.GoalStatus = 'Submitted'
                          AND u.ReportingManagerID IS NULL
                          AND u.HODID IS NULL
                          AND u.BusinessHeadID = @ManagerID
                        )
                      )
                  ) AS PendingGoals
                FROM dbo.Users u
                LEFT JOIN dbo.Users rm ON rm.UserID = u.ReportingManagerID
                WHERE u.UserID IN (SELECT UserID FROM Scope)
                ORDER BY PendingGoals DESC, u.FirstName, u.LastName
            `;
    } else if (managerId === loggedInId) {
      // Manager/HOD root view: the same flat list as the CFO. Their direct
      // reports (Reporting Manager or HOD is them) plus everyone below
      // those, walked down the same links. PendingGoals counts Submitted
      // goals of their direct reports, the only goals they can approve.
      // Most pending first.
      query = `
                WITH Scope AS (
                  SELECT u.UserID, 0 AS Depth
                  FROM dbo.Users u
                  WHERE u.IsActive = 1
                    AND (u.ReportingManagerID = @ManagerID OR u.HODID = @ManagerID)
                    AND u.UserID <> @ManagerID
                  UNION ALL
                  SELECT sub.UserID, s.Depth + 1
                  FROM Scope s
                  INNER JOIN dbo.Users sub
                    ON sub.IsActive = 1
                   AND (sub.ReportingManagerID = s.UserID OR sub.HODID = s.UserID)
                  WHERE sub.UserID <> @ManagerID AND sub.UserID <> s.UserID AND s.Depth < 15
                )
                SELECT u.UserID, u.FirstName, u.LastName, u.Designation, u.Role,
                  LTRIM(RTRIM(CONCAT(rm.FirstName, ' ', rm.LastName))) AS ReportingManagerName,
                  (SELECT COUNT(*) FROM dbo.Goals g WHERE g.UserID = u.UserID AND g.GoalStatus <> 'Draft') AS TotalGoals,
                  (SELECT COUNT(*) FROM dbo.Goals g
                    WHERE g.UserID = u.UserID
                      AND g.GoalStatus = 'Submitted'
                      AND (u.ReportingManagerID = @ManagerID OR u.HODID = @ManagerID)
                  ) AS PendingGoals
                FROM dbo.Users u
                LEFT JOIN dbo.Users rm ON rm.UserID = u.ReportingManagerID
                WHERE u.UserID IN (SELECT UserID FROM Scope)
                ORDER BY PendingGoals DESC, u.FirstName, u.LastName
            `;
    } else {
      // Expanding one person's direct reports (GET /members/:userId).
      query = `${PENDING_CTE}
                SELECT u.UserID, u.FirstName, u.LastName, u.Designation, u.Role,
                ${PENDING_COLUMNS}
                (SELECT COUNT(*) FROM dbo.Goals g WHERE g.UserID = u.UserID AND g.GoalStatus <> 'Draft') AS TotalGoals,
                CASE WHEN EXISTS (
                    SELECT 1 FROM dbo.Users sub
                    WHERE sub.IsActive = 1
                      AND (sub.ReportingManagerID = u.UserID OR sub.HODID = u.UserID)
                ) THEN 1 ELSE 0 END AS HasDirectReports
                FROM dbo.Users u
                WHERE u.IsActive = 1
                  AND (u.ReportingManagerID = @ManagerID OR u.HODID = @ManagerID)
                  AND u.UserID <> @ManagerID
            `;
    }

    const result = await request.query(query);
    return res.status(200).json({ success: true, data: result.recordset });
  } catch (error) {
    console.error("Get Team Members Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: error.message });
  }
};

const getUserGoals = async (req, res) => {
  try {
    const { userId } = req.params;
    const pool = await poolPromise;
    const request = pool.request();
    request.input("UserID", sql.Int, userId);

    const result = await request.query(`
            SELECT g.*,
              -- Sub-goal weightage is not used for progress; a goal is 100%
              -- only once its completion has been approved.
              CASE WHEN g.GoalStatus = 'Completed' THEN 100 ELSE 0 END AS CompletionPercentage
            FROM dbo.Goals g
            WHERE g.UserID = @UserID AND g.GoalStatus <> 'Draft'
            ORDER BY g.CreatedDate DESC
        `);

    // Same flags as GET /goals/:id, so the Goal Review & Approval list
    // offers the actions the goal page does. Every goal here has the same
    // owner, so the approver check runs once.
    const requesterUserId = req.user?.UserID || req.user?.userId;
    const requesterRole = String(req.user?.role || req.user?.Role || "")
      .trim()
      .toUpperCase();
    const canApproveOrReject =
      requesterRole === "CFO" ||
      requesterRole === "ADMIN" ||
      (await canApproveOrRejectGoal(requesterUserId, userId));
    const owner = (
      await pool
        .request()
        .input("OwnerUserID", sql.Int, userId)
        .query(
          "SELECT ReportingManagerID, HODID FROM dbo.Users WHERE UserID = @OwnerUserID",
        )
    ).recordset[0];
    const ownerHasFirstStageApprover = Boolean(
      owner && (owner.ReportingManagerID || owner.HODID),
    );

    return res.status(200).json({
      success: true,
      data: result.recordset.map((goal) => ({
        ...goal,
        IsGoalOwner: Number(requesterUserId) === Number(goal.UserID),
        CanApproveOrReject: canApproveOrReject,
        OwnerHasFirstStageApprover: ownerHasFirstStageApprover,
        ApprovalWindowExempt: isGoLiveOpenQuarter(goal.Quarter),
      })),
    });
  } catch (error) {
    console.error("Get User Goals Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: error.message });
  }
};

const updateStatus = async (req, res) => {
  try {
    const { goalId } = req.params;
    const { goalStatus } = req.body;
    const performedBy = req.user?.UserID || req.user?.userId;

    // Completion statuses are set only by the goal completion endpoints.
    if (["Completion Submitted", "Completed"].includes(goalStatus)) {
      return res.status(400).json({
        success: false,
        message:
          "Goal completion must be requested and approved through the completion workflow.",
      });
    }

    const pool = await poolPromise;

    // Need the goal's owner + title before updating, so we know who to notify.
    const goalInfoResult = await pool
      .request()
      .input("GoalID", sql.BigInt, goalId)
      .query("SELECT UserID, GoalTitle FROM dbo.Goals WHERE GoalID = @GoalID");

    if (goalInfoResult.recordset.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Goal not found." });
    }
    const { UserID: goalOwnerId, GoalTitle: goalTitle } =
      goalInfoResult.recordset[0];

    const request = pool.request();
    request.input("GoalID", sql.BigInt, goalId);
    request.input("GoalStatus", sql.VarChar, goalStatus);

    const performedByRole = (
      req.user?.Role ||
      req.user?.role ||
      ""
    ).toUpperCase();

    if (performedByRole === "BUSINESSHEAD") {
      const allowedIds = await getScopedUserIds(
        pool,
        performedBy,
        "BusinessHead",
        { forApproval: true },
      );
      if (allowedIds !== null && !allowedIds.includes(goalOwnerId)) {
        return res.status(403).json({
          success: false,
          message: "You are not authorized to approve/reject this goal.",
        });
      }
    }

    await request.query(`
            UPDATE dbo.Goals 
            SET GoalStatus = @GoalStatus, 
                ModifiedDate = GETDATE(),
                ApprovedDate = CASE WHEN @GoalStatus IN ('HOD Approved', 'Business Head Approved', 'Approved') THEN GETDATE() ELSE ApprovedDate END
            WHERE GoalID = @GoalID
        `);

    // Notify the employee whose goal this is when it's Approved or Rejected.
    // Isolated in its own try/catch so a notification failure never turns
    // an otherwise-successful status update into an error response.
    if (
      goalStatus &&
      (goalStatus.includes("Approved") || goalStatus.includes("Rejected"))
    ) {
      try {
        const empResult = await pool
          .request()
          .input("UserID", sql.Int, goalOwnerId)
          .query(
            "SELECT UserID, FirstName, LastName, Email FROM dbo.Users WHERE UserID = @UserID",
          );
        const employee = empResult.recordset[0];

        if (employee) {
          const isApproved = goalStatus.includes("Approved");

          await notifyUser(pool, {
            userId: employee.UserID,
            title: isApproved ? "Goal Approved" : "Goal Rejected",
            message: isApproved
              ? `Your goal "${goalTitle}" has been approved (status: ${getGoalStatusLabel(goalStatus)}).`
              : `Your goal "${goalTitle}" has been rejected (status: ${getGoalStatusLabel(goalStatus)}).`,
            type: isApproved ? "GOAL_APPROVED" : "GOAL_REJECTED",
            referenceId: Number(goalId),
            referenceType: "Goal",
            createdBy: performedBy,
          });

          // Only a rejection is emailed: the owner has to revise and resubmit.
          if (!isApproved) {
            sendGoalMail(GoalMailEvent.REJECTED, {
              goalId: Number(goalId),
              recipientId: employee.UserID,
            });
          }
        }
      } catch (notifyErr) {
        console.error(
          `[NOTIF FAILED] teamController.updateStatus notify step. goalId=${goalId} userId=${goalOwnerId}:`,
          notifyErr,
        );
      }
    }

    return res
      .status(200)
      .json({ success: true, message: "Status updated successfully" });
  } catch (error) {
    console.error("Update Status Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error", error: error.message });
  }
};

module.exports = { getTeamMembers, getUserGoals, updateStatus };
