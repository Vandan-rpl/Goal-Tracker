import { useEffect, useState } from "react";
import { toast } from "react-toastify";
import ConfirmDialog from "../../components/ConfirmDialog/ConfirmDialog";
import TaskWorkbookFrame, { taskSecondaryButtonClass } from "../../components/TaskWorkbookFrame/TaskWorkbookFrame";
import {
  archiveAllTaskNotes,
  archiveTaskNote,
  createTaskNote,
  deleteTaskNote,
  getTaskApiError,
  getTaskNotes,
  restoreTaskNote,
  updateTaskNote,
} from "../../services/taskService";
import { formatTaskDateTime } from "../../utils/taskStatus";

// My Notes (CFO only): an Excel-like sheet of task names. Sr. No. is
// automatic; there are always BLANK_ROWS empty rows at the bottom. Enter
// saves the cell and moves down (in an empty row it adds the task and the
// cursor goes to the first empty row). Leaving a cell also saves it;
// emptying a cell deletes that task for good. "Add to archive" (one row) and
// Clear all (every row) move tasks to the Archive, where they can be
// restored. Stored in dbo.CFOTaskList, never in dbo.Tasks.

const NAME_MAX = 500;
const BLANK_ROWS = 3;
const BLANK_KEYS = Array.from({ length: BLANK_ROWS }, (_, i) => `new-${i}`);
const isBlankKey = (key) => typeof key === "string";

const headClass =
  "border-r border-b border-[#cbd4e2] bg-[#dce5f2] px-2.5 py-2 text-left text-[11px] font-bold text-[#30415f] whitespace-nowrap last:border-r-0";
const numberCellClass =
  "w-16 border-r border-b border-[#d5dce5] bg-[#f4f6fa] px-2 py-0 text-center text-xs font-semibold text-[#30415f]";
const nameCellClass = "border-r border-b border-[#d5dce5] p-0";
const actionCellClass = "w-40 border-b border-[#d5dce5] px-2 py-0 text-center whitespace-nowrap";
const archiveButtonClass =
  "inline-flex cursor-pointer items-center gap-1 text-xs font-semibold text-emerald-700 hover:underline disabled:cursor-not-allowed disabled:opacity-50";
const textCellClass = "border-r border-b border-[#d5dce5] px-2.5 py-2 text-sm text-[#202522] break-words";
const inputClass =
  "w-full bg-transparent px-2.5 py-2 text-sm text-[#202522] outline-none focus:bg-blue-50/60 focus:ring-2 focus:ring-inset focus:ring-[#2c3e82]";

const errorText = (error, fallback) => {
  const { message, details } = getTaskApiError(error, fallback);
  return details.length ? details.join(" ") : message;
};

const TaskNotes = () => {
  const [notes, setNotes] = useState([]);
  // Typed but not yet saved text, by ItemID (or a BLANK_KEYS key).
  const [drafts, setDrafts] = useState({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [adding, setAdding] = useState(false);
  // ItemID being archived / restored (disables its button).
  const [busyId, setBusyId] = useState(null);

  // Archive view: null = not loaded yet.
  const [showArchive, setShowArchive] = useState(false);
  const [archived, setArchived] = useState(null);
  const [archiveError, setArchiveError] = useState("");

  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    let ignore = false;

    getTaskNotes()
      .then((rows) => {
        if (!ignore) setNotes(rows);
      })
      .catch((error) => {
        if (!ignore) setLoadError(errorText(error, "Failed to load notes."));
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });

    return () => {
      ignore = true;
    };
  }, []);

  const rowKeys = [...notes.map((note) => note.ItemID), ...BLANK_KEYS];

  const valueOf = (key) => {
    if (drafts[key] !== undefined) return drafts[key];
    if (isBlankKey(key)) return "";
    return notes.find((note) => note.ItemID === key)?.ItemName ?? "";
  };

  const setDraft = (key, value) => setDrafts((current) => ({ ...current, [key]: value }));

  const clearDraft = (key) =>
    setDrafts((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });

  // Focus the cell in row `index` of the sheet that holds `fromInput`.
  const focusRow = (fromInput, index) => {
    const inputs = fromInput.closest("tbody")?.querySelectorAll("input") ?? [];
    inputs[Math.max(0, Math.min(index, inputs.length - 1))]?.focus();
  };

  // Save one cell: add (empty row), change, or delete (emptied cell).
  const saveRow = async (key) => {
    if (drafts[key] === undefined) return;
    const itemName = drafts[key].trim();

    if (isBlankKey(key)) {
      if (!itemName || adding) return;
      setAdding(true);
      clearDraft(key);
      try {
        const note = await createTaskNote(itemName);
        setNotes((current) => [...current, note]);
      } catch (error) {
        setDraft(key, itemName);
        toast.error(errorText(error, "Failed to add the task."));
      } finally {
        setAdding(false);
      }
      return;
    }

    const note = notes.find((row) => row.ItemID === key);
    if (!note) return;
    clearDraft(key);
    if (itemName === note.ItemName) return;

    try {
      if (!itemName) {
        await deleteTaskNote(key);
        setNotes((current) => current.filter((row) => row.ItemID !== key));
      } else {
        const updated = await updateTaskNote(key, itemName);
        setNotes((current) => current.map((row) => (row.ItemID === key ? updated : row)));
      }
    } catch (error) {
      toast.error(errorText(error, "Failed to save the task."));
    }
  };

  const handleKeyDown = (event, key, index) => {
    if (event.key === "Enter") {
      event.preventDefault();
      // Empty row with text: add it, then go to the first empty row (the
      // saved task is now just above it). Other rows: moving down saves
      // them (blur).
      const input = event.currentTarget;
      if (isBlankKey(key) && (drafts[key] ?? "").trim()) {
        saveRow(key).then(() => {
          setTimeout(() => input.closest("tbody")?.querySelector(`[data-row="${BLANK_KEYS[0]}"]`)?.focus());
        });
      } else {
        focusRow(input, index + 1);
      }
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      focusRow(event.currentTarget, index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusRow(event.currentTarget, index - 1);
    } else if (event.key === "Escape") {
      clearDraft(key);
      event.currentTarget.blur();
    }
  };

  const handleArchive = async (key) => {
    setBusyId(key);
    try {
      await archiveTaskNote(key);
      setNotes((current) => current.filter((row) => row.ItemID !== key));
      clearDraft(key);
      setArchived(null);
    } catch (error) {
      toast.error(errorText(error, "Failed to archive the task."));
    } finally {
      setBusyId(null);
    }
  };

  const handleClearAll = async () => {
    setClearing(true);
    try {
      await archiveAllTaskNotes();
      setNotes([]);
      setDrafts({});
      setArchived(null);
      setConfirmClearAll(false);
    } catch (error) {
      toast.error(errorText(error, "Failed to clear the list."));
    } finally {
      setClearing(false);
    }
  };

  const openArchive = async () => {
    setShowArchive(true);
    setArchiveError("");
    try {
      setArchived(await getTaskNotes(true));
    } catch (error) {
      setArchiveError(errorText(error, "Failed to load the archive."));
    }
  };

  // Back to the list, reloaded so restored tasks are in their place.
  const closeArchive = async () => {
    setShowArchive(false);
    try {
      setNotes(await getTaskNotes());
    } catch (error) {
      toast.error(errorText(error, "Failed to reload notes."));
    }
  };

  const handleRestore = async (itemId) => {
    setBusyId(itemId);
    try {
      await restoreTaskNote(itemId);
      setArchived((current) => (current || []).filter((row) => row.ItemID !== itemId));
    } catch (error) {
      toast.error(errorText(error, "Failed to restore the task."));
    } finally {
      setBusyId(null);
    }
  };

  if (showArchive) {
    return (
      <TaskWorkbookFrame
        badge="MY NOTES"
        barSubtitle="Archive"
        title="Archive"
        description="Tasks you added to the archive. Restore puts a task back in My Notes."
        actions={
          <button type="button" onClick={closeArchive} className={taskSecondaryButtonClass}>
            ← Back to My Notes
          </button>
        }
      >
        {archiveError && (
          <div className="mb-4 border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-700">{archiveError}</div>
        )}

        <div className="max-w-3xl border border-[#aeb9cc] bg-white">
          <table className="w-full border-separate border-spacing-0">
            <thead>
              <tr>
                <th className={`${headClass} w-16 bg-[#e5eaf3] text-center`}>Sr. No.</th>
                <th className={headClass}>Name</th>
                <th className={`${headClass} w-44`}>Archived On</th>
                <th className={`${headClass} w-28`} />
              </tr>
            </thead>
            <tbody>
              {archived === null ? (
                <tr>
                  <td colSpan={4} className="px-4 py-8 text-center text-sm text-slate-500">
                    {archiveError ? "" : "Loading..."}
                  </td>
                </tr>
              ) : archived.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-4 py-8 text-center text-sm text-slate-500">The archive is empty.</td>
                </tr>
              ) : (
                archived.map((note, index) => (
                  <tr key={note.ItemID}>
                    <td className={`${numberCellClass} py-2`}>{index + 1}</td>
                    <td className={textCellClass}>{note.ItemName}</td>
                    <td className={`${textCellClass} text-xs text-slate-600`}>{formatTaskDateTime(note.ModifiedDate)}</td>
                    <td className={actionCellClass}>
                      <button
                        type="button"
                        onClick={() => handleRestore(note.ItemID)}
                        disabled={busyId === note.ItemID}
                        className="cursor-pointer text-xs font-semibold text-[#2c3e82] hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        ↺ Restore
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </TaskWorkbookFrame>
    );
  }

  return (
    <TaskWorkbookFrame
      badge="MY NOTES"
      barSubtitle="Personal task list"
      title="My Notes"
      description="Type a task and press Enter."
      footer="Clear a cell to delete that task for good. Archived tasks can be restored from Archive."
      actions={
        <>
          <button type="button" onClick={openArchive} className={taskSecondaryButtonClass}>
            Archive
          </button>
          <button
            type="button"
            onClick={() => setConfirmClearAll(true)}
            disabled={loading || notes.length === 0}
            className={taskSecondaryButtonClass}
          >
            Clear all
          </button>
        </>
      }
    >
      {loadError && (
        <div className="mb-4 border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-700">{loadError}</div>
      )}

      <div className="max-w-3xl border border-[#aeb9cc] bg-white">
        <table className="w-full border-separate border-spacing-0">
          <thead>
            <tr>
              <th className={`${headClass} w-16 bg-[#e5eaf3] text-center`}>Sr. No.</th>
              <th className={headClass}>Name</th>
              <th className={`${headClass} w-40`} />
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={3} className="px-4 py-8 text-center text-sm text-slate-500">Loading...</td>
              </tr>
            ) : (
              rowKeys.map((key, index) => (
                <tr key={key}>
                  <td className={numberCellClass}>{index + 1}</td>
                  <td className={nameCellClass}>
                    <input
                      type="text"
                      value={valueOf(key)}
                      onChange={(event) => setDraft(key, event.target.value)}
                      onBlur={() => saveRow(key)}
                      onKeyDown={(event) => handleKeyDown(event, key, index)}
                      maxLength={NAME_MAX}
                      autoFocus={key === BLANK_KEYS[0]}
                      data-row={key}
                      className={inputClass}
                      aria-label={`Task ${index + 1}`}
                    />
                  </td>
                  <td className={actionCellClass}>
                    {!isBlankKey(key) && (
                      <button
                        type="button"
                        onClick={() => handleArchive(key)}
                        disabled={busyId === key}
                        className={archiveButtonClass}
                        title="Move this task to the Archive"
                      >
                        ✓ Add to archive
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {confirmClearAll && (
        <ConfirmDialog
          title="Clear all tasks?"
          message={`All ${notes.length} task(s) will be moved to the Archive. You can restore them from there.`}
          confirmLabel="Clear all"
          busyLabel="Clearing..."
          tone="danger"
          busy={clearing}
          onConfirm={handleClearAll}
          onCancel={() => setConfirmClearAll(false)}
        />
      )}
    </TaskWorkbookFrame>
  );
};

export default TaskNotes;
