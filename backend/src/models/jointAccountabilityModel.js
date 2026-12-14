const { poolPromise, sql } = require("../config/db");

// A joint accountability row applies to the main goal (SubGoalID NULL) or to
// one sub-goal of it (SubGoalID set). Rows passed to insert/sync are already
// resolved by the controller: { UserID, SubGoalID|null, ContributionNote, Weightage }.

const toSubGoalId = (value) =>
  value === null || value === undefined || value === "" ? null : Number(value);

// One row per (user, main goal or sub-goal).
const jointRowKey = (userId, subGoalId) =>
  `${Number(userId)}:${toSubGoalId(subGoalId) ?? "main"}`;

// Insert multiple joint accountability rows for a goal
const insertJointAccountabilities = async (
  goalId,
  jointAccountabilities,
  transaction = null,
) => {
  const pool = await poolPromise;

  for (const ja of jointAccountabilities) {
    if (!ja.UserID) continue; // skip empty rows from the frontend

    const request = transaction ? new sql.Request(transaction) : pool.request();
    request.input("GoalID", sql.Int, goalId);
    request.input("UserID", sql.Int, ja.UserID);
    request.input("SubGoalID", sql.BigInt, toSubGoalId(ja.SubGoalID));
    request.input("ContributionNote", sql.NVarChar(500), ja.ContributionNote || null);
    request.input("Weightage", sql.Decimal(5, 2), ja.Weightage || null);

    await request.query(`
      INSERT INTO dbo.GoalJointAccountability (GoalID, UserID, SubGoalID, ContributionNote, Weightage, Status)
      VALUES (@GoalID, @UserID, @SubGoalID, @ContributionNote, @Weightage, 'Pending')
    `);
  }
};

// Get joint accountability rows for a goal, with employee names and the
// sub-goal each row applies to (SubGoalNo/SubGoalTitle NULL = main goal).
const getJointAccountabilitiesByGoalId = async (goalId) => {
  const pool = await poolPromise;
  const request = pool.request();
  request.input("GoalID", sql.Int, goalId);

  const result = await request.query(`
    SELECT ja.*, u.FirstName, u.LastName, u.Designation,
           sg.SubGoalNo, sg.SubGoalTitle
    FROM dbo.GoalJointAccountability ja
    JOIN dbo.Users u ON u.UserID = ja.UserID
    LEFT JOIN dbo.GoalSubGoals sg ON sg.SubGoalID = ja.SubGoalID
    WHERE ja.GoalID = @GoalID
    ORDER BY CASE WHEN ja.SubGoalID IS NULL THEN 0 ELSE 1 END, sg.SubGoalNo,
             u.FirstName, u.LastName
  `);
  return result.recordset;
};

// Goals where the given user is a joint accountability participant, one row
// per joint row (main goal or sub-goal). Only submitted goals are shown:
// Draft and Rejected goals are hidden from joint participants (they appear
// once the owner submits or resubmits).
const getJointGoalsForUser = async (userId) => {
  const pool = await poolPromise;
  const request = pool.request();
  request.input("UserID", sql.Int, userId);

  const result = await request.query(`
    SELECT
      g.*,
      ja.JointAccountabilityID,
      ja.SubGoalID AS JointSubGoalID,
      sg.SubGoalNo AS JointSubGoalNo,
      sg.SubGoalTitle AS JointSubGoalTitle,
      ja.ContributionNote,
      ja.Weightage AS JointWeightage,
      ja.Status AS JointStatus,
      owner.FirstName AS OwnerFirstName,
      owner.LastName AS OwnerLastName
    FROM dbo.GoalJointAccountability ja
    JOIN dbo.Goals g ON g.GoalID = ja.GoalID
    JOIN dbo.Users owner ON owner.UserID = g.UserID
    LEFT JOIN dbo.GoalSubGoals sg ON sg.SubGoalID = ja.SubGoalID
    WHERE ja.UserID = @UserID
      AND g.GoalStatus NOT IN ('Draft', 'Rejected')
    ORDER BY g.CreatedDate DESC,
             CASE WHEN ja.SubGoalID IS NULL THEN 0 ELSE 1 END, sg.SubGoalNo
  `);
  return result.recordset;
};

// The requester's own joint rows on one goal (main goal and/or sub-goals).
// Draft and Rejected goals are hidden from joint participants.
const getUserJointAssignmentsForGoal = async (goalId, userId) => {
  const pool = await poolPromise;
  const result = await pool
    .request()
    .input("GoalID", sql.BigInt, goalId)
    .input("UserID", sql.Int, userId)
    .query(`
      SELECT ja.JointAccountabilityID, ja.SubGoalID, ja.ContributionNote,
             ja.Status, sg.SubGoalNo, sg.SubGoalTitle
      FROM dbo.GoalJointAccountability ja
      JOIN dbo.Goals g ON g.GoalID = ja.GoalID
      LEFT JOIN dbo.GoalSubGoals sg ON sg.SubGoalID = ja.SubGoalID
      WHERE ja.GoalID = @GoalID AND ja.UserID = @UserID
        AND g.GoalStatus NOT IN ('Draft', 'Rejected') -- drafts and rejected goals are hidden from joint participants
      ORDER BY CASE WHEN ja.SubGoalID IS NULL THEN 0 ELSE 1 END, sg.SubGoalNo
    `);
  return result.recordset;
};

// True when the user is a joint user on at least one goal they can see
// (same Draft / Rejected rule as getJointGoalsForUser). Users below the
// Goal Tracker grade get the joint-goals pages only when this is true.
const userHasJointGoals = async (userId) => {
  const pool = await poolPromise;
  const result = await pool
    .request()
    .input("UserID", sql.Int, userId)
    .query(`
      SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM dbo.GoalJointAccountability ja
        JOIN dbo.Goals g ON g.GoalID = ja.GoalID
        WHERE ja.UserID = @UserID
          AND g.GoalStatus NOT IN ('Draft', 'Rejected')
      ) THEN 1 ELSE 0 END AS HasJointGoals
    `);
  return result.recordset[0]?.HasJointGoals === 1;
};

// Makes a goal's joint rows match `jointAccountabilities` (resolved rows).
// A row is identified by (UserID, SubGoalID): kept rows keep their
// Accepted/Declined status, missing rows are deleted, new rows start Pending.
const syncJointAccountabilities = async (
  goalId,
  jointAccountabilities,
  transaction,
) => {
  const pool = await poolPromise;
  const request = transaction ? new sql.Request(transaction) : pool.request();
  const existingResult = await request
    .input("GoalID", sql.Int, goalId)
    .query(`
      SELECT JointAccountabilityID, UserID, SubGoalID
      FROM dbo.GoalJointAccountability
      WHERE GoalID = @GoalID
    `);
  const selected = new Map(
    (Array.isArray(jointAccountabilities) ? jointAccountabilities : [])
      .filter((item) => Number.isInteger(Number(item?.UserID)) && Number(item.UserID) > 0)
      .map((item) => [jointRowKey(item.UserID, item.SubGoalID), item]),
  );
  const existingKeys = new Set();

  for (const existing of existingResult.recordset) {
    const key = jointRowKey(existing.UserID, existing.SubGoalID);
    existingKeys.add(key);
    const item = selected.get(key);
    const rowRequest = transaction
      ? new sql.Request(transaction)
      : pool.request();
    rowRequest.input("ID", sql.Int, existing.JointAccountabilityID);

    if (!item) {
      await rowRequest.query(`
        DELETE FROM dbo.GoalJointAccountability
        WHERE JointAccountabilityID = @ID
      `);
      continue;
    }

    rowRequest.input(
      "ContributionNote",
      sql.NVarChar(500),
      item.ContributionNote || null,
    );
    rowRequest.input(
      "Weightage",
      sql.Decimal(5, 2),
      item.Weightage === "" ? null : item.Weightage ?? null,
    );
    await rowRequest.query(`
      UPDATE dbo.GoalJointAccountability
      SET ContributionNote = @ContributionNote,
          Weightage = @Weightage,
          ModifiedDate = GETDATE()
      WHERE JointAccountabilityID = @ID
    `);
  }

  const additions = [...selected.entries()]
    .filter(([key]) => !existingKeys.has(key))
    .map(([, item]) => item);
  await insertJointAccountabilities(goalId, additions, transaction);
};

// Deletes the joint rows of the given sub-goals (before the sub-goals
// themselves are deleted), inside `transaction`.
const deleteJointAccountabilitiesForSubGoals = async (
  transaction,
  goalId,
  subGoalIds,
) => {
  for (const subGoalId of subGoalIds) {
    await new sql.Request(transaction)
      .input("GoalID", sql.BigInt, goalId)
      .input("SubGoalID", sql.BigInt, subGoalId)
      .query(`
        DELETE FROM dbo.GoalJointAccountability
        WHERE GoalID = @GoalID AND SubGoalID = @SubGoalID
      `);
  }
};

// Accept / Decline — scoped to the logged-in user's own row; not on a
// Draft or Rejected goal (hidden from joint participants).
const updateJointAccountabilityStatus = async (jointAccountabilityId, userId, status) => {
  const pool = await poolPromise;
  const request = pool.request();
  request.input("ID", sql.Int, jointAccountabilityId);
  request.input("UserID", sql.Int, userId);
  request.input("Status", sql.NVarChar(20), status);

  const result = await request.query(`
    UPDATE dbo.GoalJointAccountability
    SET Status = @Status, ModifiedDate = GETDATE()
    OUTPUT INSERTED.*
    WHERE JointAccountabilityID = @ID AND UserID = @UserID AND Status = 'Pending'
      AND EXISTS (
        SELECT 1 FROM dbo.Goals g
        WHERE g.GoalID = dbo.GoalJointAccountability.GoalID
          AND g.GoalStatus NOT IN ('Draft', 'Rejected')
      )
  `);
  return result.recordset[0];
};

module.exports = {
  insertJointAccountabilities,
  getJointAccountabilitiesByGoalId,
  getJointGoalsForUser,
  getUserJointAssignmentsForGoal,
  userHasJointGoals,
  syncJointAccountabilities,
  deleteJointAccountabilitiesForSubGoals,
  updateJointAccountabilityStatus,
};
