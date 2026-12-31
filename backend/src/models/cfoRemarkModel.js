const { sql } = require("../config/db");

/**
 * dbo.GoalCFORemarks: one row per UserID + Quarter. `db` is a pool or a
 * transaction.
 */
const REMARK_COLUMNS = "UserID, Quarter, Remark, CreatedDate, ModifiedDate";

const getRemark = async (db, userId, quarter) => {
  const result = await db
    .request()
    .input("UserID", sql.Int, userId)
    .input("Quarter", sql.NVarChar(20), quarter).query(`
      SELECT ${REMARK_COLUMNS}
      FROM dbo.GoalCFORemarks
      WHERE UserID = @UserID AND Quarter = @Quarter
    `);
  return result.recordset[0] || null;
};

// The same row, locked until the transaction ends, so two saves at the same
// moment cannot both insert.
const getRemarkForUpdate = async (transaction, userId, quarter) => {
  const result = await transaction
    .request()
    .input("UserID", sql.Int, userId)
    .input("Quarter", sql.NVarChar(20), quarter).query(`
      SELECT ${REMARK_COLUMNS}
      FROM dbo.GoalCFORemarks WITH (UPDLOCK, HOLDLOCK)
      WHERE UserID = @UserID AND Quarter = @Quarter
    `);
  return result.recordset[0] || null;
};

// Quarter labels are "Q<1-4>-<fiscal year end>", so sort by year, then label.
const getLatestRemark = async (db, userId) => {
  const result = await db.request().input("UserID", sql.Int, userId).query(`
      SELECT TOP 1 ${REMARK_COLUMNS}
      FROM dbo.GoalCFORemarks
      WHERE UserID = @UserID
      ORDER BY RIGHT(Quarter, 4) DESC, Quarter DESC
    `);
  return result.recordset[0] || null;
};

const insertRemark = async (db, { userId, quarter, remark, remarkBy }) => {
  await db
    .request()
    .input("UserID", sql.Int, userId)
    .input("Quarter", sql.NVarChar(20), quarter)
    .input("Remark", sql.NVarChar(1000), remark)
    .input("RemarkBy", sql.Int, remarkBy).query(`
      INSERT INTO dbo.GoalCFORemarks (UserID, Quarter, Remark, RemarkBy, CreatedDate)
      VALUES (@UserID, @Quarter, @Remark, @RemarkBy, GETDATE())
    `);
};

const updateRemark = async (db, { userId, quarter, remark, remarkBy }) => {
  await db
    .request()
    .input("UserID", sql.Int, userId)
    .input("Quarter", sql.NVarChar(20), quarter)
    .input("Remark", sql.NVarChar(1000), remark)
    .input("RemarkBy", sql.Int, remarkBy).query(`
      UPDATE dbo.GoalCFORemarks
      SET Remark = @Remark, RemarkBy = @RemarkBy, ModifiedDate = GETDATE()
      WHERE UserID = @UserID AND Quarter = @Quarter
    `);
};

// At least one goal of any status after Draft in the quarter.
const hasSubmittedGoal = async (db, userId, quarter) => {
  const result = await db
    .request()
    .input("UserID", sql.Int, userId)
    .input("Quarter", sql.NVarChar(20), quarter).query(`
      SELECT TOP 1 1 AS Found
      FROM dbo.Goals
      WHERE UserID = @UserID AND Quarter = @Quarter AND GoalStatus <> 'Draft'
    `);
  return result.recordset.length > 0;
};

const getActiveUserRole = async (db, userId) => {
  const result = await db
    .request()
    .input("UserID", sql.Int, userId)
    .query("SELECT Role FROM dbo.Users WHERE UserID = @UserID AND IsActive = 1");
  return result.recordset[0]?.Role || null;
};

module.exports = {
  getRemark,
  getRemarkForUpdate,
  getLatestRemark,
  insertRemark,
  updateRemark,
  hasSubmittedGoal,
  getActiveUserRole,
};
