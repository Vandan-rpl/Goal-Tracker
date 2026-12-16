const { poolPromise } = require("../config/db");
const taskNoteModel = require("../models/taskNoteModel");
const AppError = require("../utils/AppError");
const StatusCodes = require("../constants/statusCodes");
const { helpers } = require("./taskService");

/**
 * ============================================================
 * Task Note Service ("My Notes" tab)
 * The CFO (Business Head) only: a plain list of task names with no
 * priority, due date or status. Each CFO sees and changes only their own
 * rows. "Add to archive" / Clear all set IsDeleted = 1 (shown under
 * Archive, can be restored); clearing a cell removes the row for good.
 * Nothing here touches dbo.Tasks, so notes never reach task lists, reports
 * or emails.
 * ============================================================
 */

const NOTE_NAME_MAX = 500;

const assertCanUseNotes = (user) => {
    if (!helpers.isBusinessHead(user)) {
        throw helpers.forbidden("Only the CFO can use My Notes.");
    }
};

const checkName = (body = {}) => {
    const itemName = String(body.itemName ?? "").trim();

    if (!itemName) throw helpers.validationError(["Name is required."]);
    if (itemName.length > NOTE_NAME_MAX) {
        throw helpers.validationError([`Name cannot exceed ${NOTE_NAME_MAX} characters.`]);
    }

    return itemName;
};

const parseItemId = (value) => {
    const itemId = Number(value);
    if (!Number.isInteger(itemId) || itemId <= 0) {
        throw new AppError("Invalid note.", StatusCodes.BAD_REQUEST);
    }
    return itemId;
};

const notFound = () => new AppError("Note not found.", StatusCodes.NOT_FOUND);

// query.archived = "1" / "true" for the archive.
const listNotes = async (user, query = {}) => {
    assertCanUseNotes(user);
    const archived = ["1", "true"].includes(String(query.archived || "").toLowerCase());
    return await taskNoteModel.listNotes(await poolPromise, Number(user.userId), archived);
};

const createNote = async (body, user) => {
    assertCanUseNotes(user);
    const itemName = checkName(body);
    return await taskNoteModel.insertNote(await poolPromise, Number(user.userId), itemName);
};

const updateNote = async (itemIdParam, body, user) => {
    assertCanUseNotes(user);
    const itemId = parseItemId(itemIdParam);
    const itemName = checkName(body);

    const note = await taskNoteModel.updateNote(await poolPromise, Number(user.userId), itemId, itemName);
    if (!note) throw notFound();
    return note;
};

const deleteNote = async (itemIdParam, user) => {
    assertCanUseNotes(user);
    const itemId = parseItemId(itemIdParam);

    const deleted = await taskNoteModel.deleteNote(await poolPromise, Number(user.userId), itemId);
    if (!deleted) throw notFound();
    return { itemId };
};

const setArchived = async (itemIdParam, user, archived) => {
    assertCanUseNotes(user);
    const itemId = parseItemId(itemIdParam);

    const changed = await taskNoteModel.setArchived(await poolPromise, Number(user.userId), itemId, archived);
    if (!changed) throw notFound();
    return { itemId };
};

const archiveNote = (itemIdParam, user) => setArchived(itemIdParam, user, true);
const restoreNote = (itemIdParam, user) => setArchived(itemIdParam, user, false);

const archiveAllNotes = async (user) => {
    assertCanUseNotes(user);
    return { archivedCount: await taskNoteModel.archiveAll(await poolPromise, Number(user.userId)) };
};

module.exports = {
    NOTE_NAME_MAX,
    listNotes,
    createNote,
    updateNote,
    deleteNote,
    archiveNote,
    restoreNote,
    archiveAllNotes,
};
