const { sql } = require("../config/db");

/**
 * ============================================================
 * Task Note Model
 * SQL for dbo.CFOTaskList: the CFO's own list of task names ("My Notes"
 * tab). Each row belongs to the user who created it. IsDeleted = 1 means
 * archived (it can be restored); a cleared cell is deleted for good.
 * `db` is a resolved pool or an open sql.Transaction.
 * ============================================================
 */

const NOTE_SELECT = `
    ItemID,
    ItemName,
    CreatedDate,
    ModifiedDate
`;

// The user's notes. Active: oldest first (Sr. No. = position). Archived
// (IsDeleted = 1): most recently archived first; ModifiedDate is when it
// was archived.
const listNotes = async (db, userId, archived = false) => {
    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .input("IsDeleted", sql.Bit, archived ? 1 : 0)
        .query(`
            SELECT ${NOTE_SELECT}
            FROM dbo.CFOTaskList
            WHERE CreatedBy = @UserID AND IsDeleted = @IsDeleted
            ORDER BY ${archived ? "ModifiedDate DESC, ItemID DESC" : "CreatedDate, ItemID"};
        `);

    return result.recordset;
};

const insertNote = async (db, userId, itemName) => {
    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .input("ItemName", sql.NVarChar(500), itemName)
        .query(`
            INSERT INTO dbo.CFOTaskList (ItemName, IsDeleted, CreatedBy, CreatedDate)
            OUTPUT INSERTED.ItemID, INSERTED.ItemName, INSERTED.CreatedDate, INSERTED.ModifiedDate
            VALUES (@ItemName, 0, @UserID, SYSDATETIME());
        `);

    return result.recordset[0];
};

// Only the owner's own, not deleted row. Returns the row, or undefined.
const updateNote = async (db, userId, itemId, itemName) => {
    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .input("ItemID", sql.Int, itemId)
        .input("ItemName", sql.NVarChar(500), itemName)
        .query(`
            UPDATE dbo.CFOTaskList
            SET ItemName = @ItemName, ModifiedDate = SYSDATETIME()
            OUTPUT INSERTED.ItemID, INSERTED.ItemName, INSERTED.CreatedDate, INSERTED.ModifiedDate
            WHERE ItemID = @ItemID AND CreatedBy = @UserID AND IsDeleted = 0;
        `);

    return result.recordset[0];
};

// Archive (IsDeleted = 1) or restore (IsDeleted = 0) one of the owner's
// rows. Returns true when a row changed.
const setArchived = async (db, userId, itemId, archived) => {
    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .input("ItemID", sql.Int, itemId)
        .input("From", sql.Bit, archived ? 0 : 1)
        .input("To", sql.Bit, archived ? 1 : 0)
        .query(`
            UPDATE dbo.CFOTaskList
            SET IsDeleted = @To, ModifiedDate = SYSDATETIME()
            WHERE ItemID = @ItemID AND CreatedBy = @UserID AND IsDeleted = @From;
        `);

    return result.rowsAffected[0] > 0;
};

// Archive every active row of the owner (Clear all). Returns the count.
const archiveAll = async (db, userId) => {
    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .query(`
            UPDATE dbo.CFOTaskList
            SET IsDeleted = 1, ModifiedDate = SYSDATETIME()
            WHERE CreatedBy = @UserID AND IsDeleted = 0;
        `);

    return result.rowsAffected[0];
};

// Remove an active row for good (the cell was cleared, so it is not kept
// in the archive). Returns true when a row was removed.
const deleteNote = async (db, userId, itemId) => {
    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .input("ItemID", sql.Int, itemId)
        .query(`
            DELETE FROM dbo.CFOTaskList
            WHERE ItemID = @ItemID AND CreatedBy = @UserID AND IsDeleted = 0;
        `);

    return result.rowsAffected[0] > 0;
};

module.exports = {
    listNotes,
    insertNote,
    updateNote,
    setArchived,
    archiveAll,
    deleteNote,
};
