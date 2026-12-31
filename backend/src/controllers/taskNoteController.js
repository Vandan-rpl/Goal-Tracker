const taskNoteService = require("../services/taskNoteService");
const { successResponse, errorResponse } = require("../utils/apiResponse");

/**
 * "My Notes" (CFO only). Same response shape as taskController.
 */
const handle =
  (label, fallbackMessage, status, message, run) => async (req, res) => {
    try {
      const result = await run(req);
      return successResponse(res, status, message, result);
    } catch (error) {
      if (error.statusCode) {
        return errorResponse(
          res,
          error.statusCode,
          error.message,
          error.errors,
        );
      }
      console.error(`${label} Error:`, error);
      return errorResponse(res, 500, fallbackMessage, [error.message]);
    }
  };

/** GET /api/v1/tasks/notes?archived=1 */
exports.getNotes = handle(
  "Get Task Notes",
  "Failed to fetch notes.",
  200,
  "Notes fetched successfully.",
  (req) => taskNoteService.listNotes(req.user, req.query),
);

/** POST /api/v1/tasks/notes   body: { itemName } */
exports.createNote = handle(
  "Create Task Note",
  "Failed to add note.",
  201,
  "Note added successfully.",
  (req) => taskNoteService.createNote(req.body, req.user),
);

/** PUT /api/v1/tasks/notes/:itemId   body: { itemName } */
exports.updateNote = handle(
  "Update Task Note",
  "Failed to update note.",
  200,
  "Note updated successfully.",
  (req) => taskNoteService.updateNote(req.params.itemId, req.body, req.user),
);

/** DELETE /api/v1/tasks/notes/:itemId */
exports.deleteNote = handle(
  "Delete Task Note",
  "Failed to delete note.",
  200,
  "Note deleted successfully.",
  (req) => taskNoteService.deleteNote(req.params.itemId, req.user),
);

/** POST /api/v1/tasks/notes/archive-all */
exports.archiveAllNotes = handle(
  "Archive All Task Notes",
  "Failed to archive notes.",
  200,
  "Notes archived successfully.",
  (req) => taskNoteService.archiveAllNotes(req.user),
);

/** POST /api/v1/tasks/notes/:itemId/archive */
exports.archiveNote = handle(
  "Archive Task Note",
  "Failed to archive note.",
  200,
  "Note archived successfully.",
  (req) => taskNoteService.archiveNote(req.params.itemId, req.user),
);

/** POST /api/v1/tasks/notes/:itemId/restore */
exports.restoreNote = handle(
  "Restore Task Note",
  "Failed to restore note.",
  200,
  "Note restored successfully.",
  (req) => taskNoteService.restoreNote(req.params.itemId, req.user),
);
