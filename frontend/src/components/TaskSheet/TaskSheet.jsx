import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  taskSecondaryButtonClass,
  taskSheetScrollClass,
} from "../TaskWorkbookFrame/TaskWorkbookFrame";
import { toast } from "react-toastify";
import useFrozenColumns, {
  FROZEN_COLUMNS,
  frozenCellClass,
  frozenHeadClass,
} from "../../hooks/useFrozenColumns";
import ConfirmDialog from "../ConfirmDialog/ConfirmDialog";
import { useAuth } from "../../context/AuthContext";
import {
  findProjectByName,
  invalidCellClass,
  taskMatchKey,
} from "../../utils/taskImport";
import {
  assignProjectTask,
  assignTask,
  createProjectTask,
  createTask,
  createTasks,
  deleteProjectGroup,
  deleteTask,
  getProjectTeamMembers,
  getTaskApiError,
  submitCFORemarks,
  updateProjectGroup,
  updateTask,
} from "../../services/taskService";
import {
  TASK_NAME_MAX,
  TASK_PRIORITIES,
  TASK_REMARKS_MAX,
  TASK_STATUS,
  TASK_STATUSES,
  CFO_REMARKS_LABEL,
  MANAGER_REMARKS_LABEL,
  getAssignerLabel,
  getTodayKey,
} from "../../utils/taskStatus";
import {
  worksheetControlClass,
  worksheetLineAddClass,
} from "../../utils/goalWorksheet";
import DateInput from "../DateInput/DateInput";
import JointUserSelect from "../GoalWorksheet/JointUserSelect";
import { formatDisplayDate } from "../../utils/dateTime";

const EMPTY_DRAFT = {
  taskName: "",
  priority: "Medium",
  dueDate: "",
  status: "Not Started",
  cfoRemarks: "",
  userRemarks: "",
  responsiblePersonId: "",
  assignTo: "",
  projectId: "",
  // CFO's My Tasks only: UserIDs (strings) of the project members who each
  // get a copy of the new task.
  teamMemberIds: [],
};

const draftFromTask = (task) => ({
  taskName: task.TaskName || "",
  priority: task.Priority || "Medium",
  dueDate: task.DueDate || "",
  status: task.Status || "Not Started",
  cfoRemarks: task.CFORemarks || "",
  userRemarks: task.UserRemarks || "",
  responsiblePersonId: task.ResponsiblePersonID
    ? String(task.ResponsiblePersonID)
    : "",
  assignTo: "",
  projectId: "",
  teamMemberIds: [],
});

const BASE_COLUMNS = [
  "Sr.No.",
  "Task Name",
  "Priority",
  "Created Date",
  "Due Date",
  "Status",
];
const projectColumns = (showResponsible) => [
  "Assigned To",
  ...(showResponsible ? ["Responsible Person"] : []),
];
// CFO's Remarks (editable here by the CFO) and Manager's Remarks (shown
// here; the assigning manager edits it on Team Tasks).
const endColumns = (isProject, showRemarks = true) => [
  ...(showRemarks ? [CFO_REMARKS_LABEL, MANAGER_REMARKS_LABEL] : []),
  "User's Remarks",
  "",
];

// Same look as the Add Goal worksheet (components/GoalWorksheet): pale blue
// headings, grey-blue grid lines, navy focus border on the cell being edited.
const headClass =
  "sticky top-0 z-4 h-10.5 border-r border-b border-[#cbd4e2] bg-[#dce5f2] px-2.5 py-2 text-left text-[11px] font-bold leading-[1.35] text-[#30415f] align-middle whitespace-nowrap last:border-r-0";
const cellClass =
  "p-0 border-r border-b border-[#d5dce5] last:border-r-0 align-top";
const cellInputClass = `${worksheetControlClass} disabled:text-slate-500`;
const readOnlyClass = "px-2.5 py-3 text-xs text-[#202522]";
const tagClass = "px-1.5 py-0.5 text-[10px] font-semibold border";

const taskKey = (task) => `task-${task.TaskID}`;
const groupKey = (groupId) => `group-${groupId}`;

let newRowCounter = 0;
const nextNewRowKey = (employeeId) =>
  `new-${employeeId}-${(newRowCounter += 1)}`;

// Backend validation messages as one line.
const apiErrorText = (err, fallback) => {
  const apiError = getTaskApiError(err, fallback);
  return [apiError.message, ...apiError.details].join(" ");
};

const trimmed = (value) => String(value ?? "").trim();

const formatDueDate = (value) => formatDisplayDate(value);

/**
 * In project assign mode, "All members" copies (same AssignmentGroupID)
 * become one group item at the position of the first copy; other tasks stay
 * as they are.
 */
const toSheetItems = (tasks, collapseGroups) => {
  if (!collapseGroups) return tasks.map((task) => ({ task }));

  const items = [];
  const groups = new Map();
  tasks.forEach((task) => {
    if (!task.AssignmentGroupID) {
      items.push({ task });
      return;
    }
    if (!groups.has(task.AssignmentGroupID)) {
      const group = { groupId: task.AssignmentGroupID, copies: [] };
      groups.set(task.AssignmentGroupID, group);
      items.push({ group });
    }
    groups.get(task.AssignmentGroupID).copies.push(task);
  });
  return items;
};

const TaskSheet = forwardRef(function TaskSheet(
  {
    groups,
    mode = "assign",
    project = null,
    showCfoRemarks = true,
    blankRows = 1,
    showGroupHeaders = true,
    newTaskIds = null,
    onSaved,
    ownProjects = undefined,
    bulkSubmit = false,
    teamMembers = false,
  },
  ref,
) {
  const isAssignMode = mode === "assign";
  const isBulk = bulkSubmit && !isAssignMode && !project;
  const { user } = useAuth();
  const remarksLabel = CFO_REMARKS_LABEL;
  const collapseGroups = Boolean(project) && isAssignMode;

  const [drafts, setDrafts] = useState({}); // rowKey -> draft (edited rows only)

  const showResponsible = Boolean(project);
  const showProjectColumn =
    ownProjects !== undefined && !project && !isAssignMode;
  const showTeamMembers = showProjectColumn && isBulk && Boolean(teamMembers);
  const baseColumns = showProjectColumn
    ? [
        BASE_COLUMNS[0],
        "Project",
        ...(showTeamMembers ? ["Team Members"] : []),
        ...BASE_COLUMNS.slice(1),
      ]
    : BASE_COLUMNS;
  const columns = [
    ...baseColumns,
    ...(project ? projectColumns(showResponsible) : []),
    ...endColumns(Boolean(project), showCfoRemarks),
  ];
  // employeeId -> [rowKey] of the blank rows; unset = the default blankRows.
  const [newRowKeys, setNewRowKeys] = useState({});
  const [rowErrors, setRowErrors] = useState({});
  const [savingKey, setSavingKey] = useState(null);
  const [deleting, setDeleting] = useState(null); // task, or { group }
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState(() => new Set());

  const today = getTodayKey();

  // Members that can be picked as Assigned To / Responsible Person.
  const activeMembers = (project?.members || []).filter(
    (m) => m.UserIsActive !== false && m.UserIsActive !== 0,
  );

  const draftOf = (key, task) =>
    drafts[key] || (task ? draftFromTask(task) : EMPTY_DRAFT);

  // Team Members column: ProjectID -> members (null while loading), loaded
  // once per project picked in a new row.
  const [projectMembers, setProjectMembers] = useState({});
  const requestedProjects = useRef(new Set());
  useEffect(() => {
    if (!showTeamMembers) return;
    Object.values(drafts).forEach(({ projectId }) => {
      if (!projectId || requestedProjects.current.has(projectId)) return;
      requestedProjects.current.add(projectId);
      setProjectMembers((current) => ({ ...current, [projectId]: null }));
      getProjectTeamMembers(projectId)
        .then((list) =>
          setProjectMembers((current) => ({
            ...current,
            [projectId]: list || [],
          })),
        )
        .catch((err) => {
          // Let the next pick of this project try again.
          requestedProjects.current.delete(projectId);
          setProjectMembers((current) => ({ ...current, [projectId]: [] }));
          toast.error(
            apiErrorText(err, "Failed to load the project's team members."),
          );
        });
    });
  }, [drafts, showTeamMembers]);

  const isDirty = (key, task) => {
    const draft = drafts[key];
    if (!draft) return false;
    // A row from an Excel upload counts as filled until it is removed.
    if (!task && draft.imported) return true;
    const base = task ? draftFromTask(task) : EMPTY_DRAFT;
    return Object.keys(base).some(
      (field) => trimmed(draft[field]) !== trimmed(base[field]),
    );
  };

  const updateCells = (key, task, changes) => {
    setDrafts((current) => ({
      ...current,
      [key]: { ...(current[key] || draftOf(key, task)), ...changes },
    }));
    setRowErrors((current) => ({ ...current, [key]: undefined }));
  };

  const updateCell = (key, task, field, value) =>
    updateCells(key, task, { [field]: value });

  const clearRow = (key) => {
    setDrafts((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    setRowErrors((current) => ({ ...current, [key]: undefined }));
  };

  const setRowError = (key, message) =>
    setRowErrors((current) => ({ ...current, [key]: message }));

  const toggleGroup = (groupId) =>
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });

  // An employee's blank rows: blankRows to start, plus rows added with
  // "+ Add row". Each row keeps its own key, so submitting one row never
  // touches what is typed in the others.
  const newRowKeysFor = (employeeId) =>
    newRowKeys[employeeId] ||
    Array.from({ length: blankRows }, (_, i) => `new-${employeeId}-base-${i}`);

  const addNewRow = (employeeId) =>
    setNewRowKeys((current) => ({
      ...current,
      [employeeId]: [
        ...(current[employeeId] || newRowKeysFor(employeeId)),
        nextNewRowKey(employeeId),
      ],
    }));

  // After a blank row is submitted: drop it, keeping at least blankRows
  // blank rows (a fresh one is added at the end if needed).
  const retireNewRow = (employeeId, key) =>
    setNewRowKeys((current) => {
      const remaining = (
        current[employeeId] || newRowKeysFor(employeeId)
      ).filter((rowKey) => rowKey !== key);
      if (remaining.length < blankRows)
        remaining.push(nextNewRowKey(employeeId));
      return { ...current, [employeeId]: remaining };
    });

  // ---------- Single Submit and Excel upload (bulkSubmit, My Tasks) ----------

  // New rows checked by the single Submit: their problems are shown (an
  // uploaded row's always are) until fixed.
  const [checkedKeys, setCheckedKeys] = useState(() => new Set());
  const [bulkSaving, setBulkSaving] = useState(false);
  const [bulkError, setBulkError] = useState(null); // { message, details }

  // The group new rows are added to (My Tasks has one: the user).
  const addGroup = groups.find((group) => group.canAdd) || null;

  // Without group headers "+ Add row" sits below the sheet, always in view;
  // it scrolls the sheet to the new row (new rows come last).
  const sheetBoxRef = useRef(null);
  useFrozenColumns(sheetBoxRef, columns.join("|"));
  const showAddButton = Boolean(addGroup) && !showGroupHeaders;
  const addRowAndShow = () => {
    flushSync(() => addNewRow(addGroup.employee.UserID));
    const box = sheetBoxRef.current;
    box?.scrollTo({ top: box.scrollHeight, left: 0 });
  };

  /**
   * Problems of a new row, by cell ({ project, taskName, priority, dueDate,
   * status, userRemarks }); empty = OK. Same rules as a new row's own
   * Submit (validate below), plus the cells an Excel upload can leave
   * unusable: `issues` says why the Excel value could not be used, and
   * `excelProject` is a project name not matched to one of the user's
   * projects.
   */
  const newRowFieldErrors = (draft) => {
    const errors = {};
    const issues = draft.issues || {};
    // An Excel project that is not one of the user's projects is simply
    // left blank (see the note in the Project cell); only wait while the
    // projects are still loading.
    if (draft.excelProject && !draft.projectId && ownProjects === null) {
      errors.project = "Checking your projects...";
    }
    const name = draft.taskName.trim();
    if (!name) errors.taskName = "Task Name is required.";
    else if (name.length > TASK_NAME_MAX)
      errors.taskName = `Task Name cannot exceed ${TASK_NAME_MAX} characters.`;
    if (!draft.priority)
      errors.priority = issues.priority || "Priority is required.";
    if (!draft.dueDate)
      errors.dueDate = issues.dueDate || "Due Date is required.";
    else if (draft.dueDate < today)
      errors.dueDate = "Due Date cannot be in the past.";
    if (!draft.status) errors.status = issues.status || "Status is required.";
    if (draft.userRemarks.trim().length > TASK_REMARKS_MAX) {
      errors.userRemarks = `User's Remarks cannot exceed ${TASK_REMARKS_MAX} characters.`;
    }
    return errors;
  };

  // Remove a new row; at least blankRows rows stay.
  const removeNewRow = (employeeId, key) => {
    clearRow(key);
    retireNewRow(employeeId, key);
  };

  // Projects loaded after an upload: select the uploaded rows' projects.
  useEffect(() => {
    if (!Array.isArray(ownProjects)) return;
    setDrafts((current) => {
      let changed = false;
      const next = { ...current };
      Object.entries(current).forEach(([key, draft]) => {
        if (!draft.excelProject || draft.projectId) return;
        const match = findProjectByName(ownProjects, draft.excelProject);
        if (match) {
          next[key] = {
            ...draft,
            projectId: String(match.ProjectID),
            excelProject: "",
          };
          changed = true;
        }
      });
      return changed ? next : current;
    });
  }, [ownProjects]);

  /**
   * Excel rows -> new rows below the new rows already filled in (blank rows
   * move to the bottom); nothing is removed or saved. Rows repeating a Task
   * Name already typed in a new row are skipped. Returns the upload
   * summary { loaded, skipped, problems }.
   */
  const addImportedRows = (excelRows) => {
    if (!addGroup) return { loaded: 0, skipped: [], problems: 0 };
    const employeeId = addGroup.employee.UserID;
    const keys = newRowKeysFor(employeeId);
    const filledKeys = keys.filter((key) => isDirty(key, null));
    const blankKeys = keys.filter((key) => !isDirty(key, null));

    const pageNames = new Set(
      filledKeys
        .map((key) => taskMatchKey(draftOf(key, null).taskName))
        .filter(Boolean),
    );
    const skipped = [];
    const kept = excelRows.filter((excelRow) => {
      const nameKey = taskMatchKey(excelRow.taskName);
      if (nameKey && pageNames.has(nameKey)) {
        skipped.push({
          rowNumber: excelRow.rowNumber,
          reason: "same task is already on the page",
        });
        return false;
      }
      return true;
    });

    const imported = kept.map((excelRow) => {
      const match = findProjectByName(ownProjects, excelRow.project);
      return [
        nextNewRowKey(employeeId),
        {
          ...EMPTY_DRAFT,
          taskName: excelRow.taskName || "",
          priority: excelRow.priority || "",
          dueDate: excelRow.dueDate || "",
          status: excelRow.status || "",
          projectId: match ? String(match.ProjectID) : "",
          excelProject: match ? "" : excelRow.project || "",
          imported: true,
          issues: excelRow.issues || {},
        },
      ];
    });

    setDrafts((current) => ({ ...current, ...Object.fromEntries(imported) }));
    setNewRowKeys((current) => ({
      ...current,
      [employeeId]: [
        ...filledKeys,
        ...imported.map(([key]) => key),
        ...blankKeys,
      ],
    }));
    setBulkError(null);

    const problems = imported.filter(
      ([, draft]) => Object.keys(newRowFieldErrors(draft)).length > 0,
    ).length;
    return { loaded: imported.length, skipped, problems };
  };

  useImperativeHandle(ref, () => ({ addImportedRows }));

  // The single Submit: every filled new row, all saved or none.
  const submitAllNewRows = async () => {
    if (!addGroup) return;
    const employeeId = addGroup.employee.UserID;
    const keys = newRowKeysFor(employeeId);
    const filled = keys.filter((key) => isDirty(key, null));
    const baseSerial = toSheetItems(addGroup.tasks, collapseGroups).length;

    setBulkError(null);
    if (filled.length === 0) {
      setBulkError({
        message: "Fill in at least one row to save.",
        details: [],
      });
      return;
    }
    setCheckedKeys((current) => new Set([...current, ...filled]));
    if (
      filled.some(
        (key) => Object.keys(newRowFieldErrors(draftOf(key, null))).length > 0,
      )
    ) {
      setBulkError({
        message: "Please fix the highlighted rows.",
        details: [],
      });
      return;
    }

    setBulkSaving(true);
    try {
      const result = await createTasks(
        filled.map((key) => {
          const draft = draftOf(key, null);
          return {
            projectId: draft.projectId ? Number(draft.projectId) : null,
            taskName: draft.taskName.trim(),
            priority: draft.priority,
            dueDate: draft.dueDate,
            status: draft.status,
            userRemarks: draft.userRemarks.trim(),
            ...(showTeamMembers && draft.teamMemberIds.length
              ? { teamMemberIds: draft.teamMemberIds.map(Number) }
              : {}),
          };
        }),
      );
      if (result?.mailWarning) {
        toast.warning(
          `${result.createdCount} task(s) added. ${result.mailWarning}`,
        );
      } else if (result?.assignedCount) {
        toast.success(
          `${result.createdCount} task(s) added; ${result.assignedCount} copy(ies) assigned and emailed to team members.`,
        );
      } else {
        toast.success(`${result.createdCount} task(s) added.`);
      }

      setDrafts((current) => {
        const next = { ...current };
        filled.forEach((key) => delete next[key]);
        return next;
      });
      setNewRowKeys((current) => {
        const remaining = (current[employeeId] || keys).filter(
          (key) => !filled.includes(key),
        );
        while (remaining.length < blankRows)
          remaining.push(nextNewRowKey(employeeId));
        return { ...current, [employeeId]: remaining };
      });
      setCheckedKeys(new Set());
      await onSaved?.(employeeId);
    } catch (err) {
      const apiError = getTaskApiError(err, "Failed to add the tasks.");
      // Backend row numbers count only the filled rows; map them to Sr.No.
      const serialOf = filled.map((key) => baseSerial + keys.indexOf(key) + 1);
      const details = apiError.details.map((detail) =>
        detail.replace(
          /^Row (\d+):/,
          (match, n) => `Row ${serialOf[Number(n) - 1] ?? n}:`,
        ),
      );
      setBulkError({ message: apiError.message, details });
    } finally {
      setBulkSaving(false);
    }
  };

  // Which cells of a row can be edited.
  const editableCells = (task) => {
    if (!task) {
      return {
        details: true,
        status: !isAssignMode,
        cfoRemarks: isAssignMode,
        userRemarks: !isAssignMode,
        // Never picked: the member adding their own task, or when assigning
        // the Assigned To member.
        responsible: false,
        assignTo: Boolean(project) && isAssignMode,
      };
    }
    return {
      details: Boolean(task.CanEditDetails),
      status: Boolean(task.CanEditStatus),
      cfoRemarks: Boolean(task.CanEditCFORemarks),
      userRemarks: Boolean(task.CanEditUserRemarks),
      responsible: Boolean(project) && Boolean(task.CanEditResponsiblePerson),
      assignTo: false,
    };
  };

  const validate = (
    draft,
    { checkDetails, dueMustBeFuture, checkProject = false },
  ) => {
    if (checkDetails) {
      const name = draft.taskName.trim();
      if (!name) return "Task Name is required.";
      if (name.length > TASK_NAME_MAX)
        return `Task Name cannot exceed ${TASK_NAME_MAX} characters.`;
      if (!draft.dueDate) return "Due Date is required.";
      if (dueMustBeFuture && draft.dueDate < today)
        return "Due Date must be today or later.";
    }
    if (checkProject) {
      if (isAssignMode && !draft.assignTo)
        return "Assigned To is required: pick a member.";
    }
    if (draft.cfoRemarks.trim().length > TASK_REMARKS_MAX)
      return `${remarksLabel} cannot exceed ${TASK_REMARKS_MAX} characters.`;
    if (draft.userRemarks.trim().length > TASK_REMARKS_MAX)
      return `User's Remarks cannot exceed ${TASK_REMARKS_MAX} characters.`;
    return "";
  };

  const assignWithMail = async (draft, employee) => {
    if (project) {
      const result = await assignProjectTask(project.ProjectID, {
        assignTo: Number(draft.assignTo),
        taskName: draft.taskName.trim(),
        priority: draft.priority,
        dueDate: draft.dueDate,
        cfoRemarks: draft.cfoRemarks.trim(),
      });
      if (result?.mailWarning)
        toast.warning(`Task assigned to the member. ${result.mailWarning}`);
      else toast.success("Task assigned and emailed to the member.");
      return;
    }

    const result = await assignTask({
      employeeId: employee.UserID,
      taskName: draft.taskName.trim(),
      priority: draft.priority,
      dueDate: draft.dueDate,
      cfoRemarks: draft.cfoRemarks.trim(),
    });
    if (result?.mailWarning)
      toast.warning(`Task assigned. ${result.mailWarning}`);
    else
      toast.success(
        `Task assigned and emailed to ${employee.FullName || "the employee"}.`,
      );
  };

  const submitNewRow = async (key, employee) => {
    const draft = draftOf(key, null);
    const message = validate(draft, {
      checkDetails: true,
      dueMustBeFuture: true,
      checkProject: Boolean(project),
    });
    if (message) {
      setRowError(key, message);
      return;
    }

    try {
      setSavingKey(key);
      if (isAssignMode) {
        await assignWithMail(draft, employee);
      } else {
        const task = {
          taskName: draft.taskName.trim(),
          priority: draft.priority,
          dueDate: draft.dueDate,
          status: draft.status,
          userRemarks: draft.userRemarks.trim(),
        };
        const projectId = project
          ? project.ProjectID
          : draft.projectId
            ? Number(draft.projectId)
            : null;
        if (projectId) await createProjectTask(projectId, task);
        else await createTask(task);
        toast.success("Task added.");
      }

      clearRow(key);
      retireNewRow(employee.UserID, key);
      await onSaved?.(employee.UserID);
    } catch (err) {
      setRowError(
        key,
        apiErrorText(
          err,
          isAssignMode
            ? "Failed to assign the task."
            : "Failed to add the task.",
        ),
      );
    } finally {
      setSavingKey(null);
    }
  };

  const submitTaskRow = async (task) => {
    const key = taskKey(task);
    const draft = draftOf(key, task);
    const base = draftFromTask(task);
    const editable = editableCells(task);

    const changes = {};
    if (editable.details) {
      if (trimmed(draft.taskName) !== trimmed(base.taskName))
        changes.taskName = draft.taskName.trim();
      if (draft.priority !== base.priority) changes.priority = draft.priority;
      if (draft.dueDate !== base.dueDate) changes.dueDate = draft.dueDate;
    }
    if (
      editable.responsible &&
      draft.responsiblePersonId !== base.responsiblePersonId
    ) {
      changes.responsiblePersonId = Number(draft.responsiblePersonId);
    }
    if (editable.status && draft.status !== base.status)
      changes.status = draft.status;
    if (
      editable.userRemarks &&
      trimmed(draft.userRemarks) !== trimmed(base.userRemarks)
    ) {
      changes.userRemarks = draft.userRemarks.trim();
    }
    const remarks = draft.cfoRemarks.trim();
    const remarksChanged =
      editable.cfoRemarks && remarks !== trimmed(base.cfoRemarks);

    const detailsChanged = ["taskName", "priority", "dueDate"].some(
      (field) => field in changes,
    );
    const message =
      validate(draft, {
        checkDetails: detailsChanged,
        // Assigned tasks: a new Due Date must be today or later.
        dueMustBeFuture:
          Boolean(changes.dueDate) && task.IsAssignedByBusinessHead,
      }) ||
      (remarksChanged && !remarks
        ? `${remarksLabel} cannot be cleared; enter a remark.`
        : "");
    if (message) {
      setRowError(key, message);
      return;
    }

    try {
      setSavingKey(key);
      if (Object.keys(changes).length > 0) {
        await updateTask(task.TaskID, changes);
      }
      if (remarksChanged) {
        const result = await submitCFORemarks(task.TaskID, remarks);
        if (result?.mailWarning)
          toast.warning(`Remark saved. ${result.mailWarning}`);
        else
          toast.success(
            `Remark saved and emailed to ${task.EmployeeName || "the employee"}.`,
          );
      } else {
        toast.success("Task updated.");
      }
      clearRow(key);
    } catch (err) {
      setRowError(key, apiErrorText(err, "Failed to save the task."));
    } finally {
      setSavingKey(null);
      await onSaved?.(task.UserID);
    }
  };

  // "All members" task: details for every copy at once.
  const submitGroupRow = async (group) => {
    const key = groupKey(group.groupId);
    const first = group.copies[0];
    const draft = draftOf(key, first);
    const base = draftFromTask(first);

    const changes = {};
    if (trimmed(draft.taskName) !== trimmed(base.taskName))
      changes.taskName = draft.taskName.trim();
    if (draft.priority !== base.priority) changes.priority = draft.priority;
    if (draft.dueDate !== base.dueDate) changes.dueDate = draft.dueDate;

    const message = validate(draft, {
      checkDetails: true,
      dueMustBeFuture: Boolean(changes.dueDate),
    });
    if (message) {
      setRowError(key, message);
      return;
    }

    try {
      setSavingKey(key);
      await updateProjectGroup(project.ProjectID, group.groupId, changes);
      toast.success(`Task updated for all ${group.copies.length} members.`);
      clearRow(key);
    } catch (err) {
      setRowError(key, apiErrorText(err, "Failed to save the task."));
    } finally {
      setSavingKey(null);
      await onSaved?.(first.UserID);
    }
  };

  const handleDelete = async () => {
    try {
      setDeleteBusy(true);
      if (deleting.group) {
        const { group } = deleting;
        await deleteProjectGroup(project.ProjectID, group.groupId);
        toast.success(`Task deleted for all ${group.copies.length} members.`);
        clearRow(groupKey(group.groupId));
        setDeleting(null);
        await onSaved?.(group.copies[0].UserID);
        return;
      }
      await deleteTask(deleting.TaskID);
      toast.success("Task deleted.");
      clearRow(taskKey(deleting));
      const ownerId = deleting.UserID;
      setDeleting(null);
      await onSaved?.(ownerId);
    } catch (err) {
      toast.error(getTaskApiError(err, "Failed to delete the task.").message);
    } finally {
      setDeleteBusy(false);
    }
  };

  // Enter in a single-line cell submits the row.
  const submitOnEnter = (submit) => (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  };

  // Responsible Person options: active members, plus the current person if
  // they have since been removed (so the select still shows them).
  const responsibleOptions = (currentId, currentName) => {
    const options = activeMembers.map((m) => ({
      value: String(m.UserID),
      label: m.FullName,
    }));
    if (currentId && !options.some((o) => o.value === currentId)) {
      options.unshift({
        value: currentId,
        label: `${currentName || "Unknown"} (removed)`,
      });
    }
    return options;
  };

  const renderResponsibleCell = ({ key, task, draft, editable, saving }) => {
    if (editable) {
      return (
        <select
          value={draft.responsiblePersonId}
          onChange={(e) =>
            updateCell(key, task, "responsiblePersonId", e.target.value)
          }
          disabled={saving}
          aria-label="Responsible Person"
          className={`${cellInputClass} cursor-pointer`}
        >
          <option value="">Select...</option>
          {responsibleOptions(
            task?.ResponsiblePersonID ? String(task.ResponsiblePersonID) : "",
            task?.ResponsiblePersonName,
          ).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
    }
    // Blank assign row: the picked member is the Responsible Person (blank
    // until Assigned To is picked).
    if (!task && isAssignMode) {
      const assignee = activeMembers.find(
        (m) => String(m.UserID) === draft.assignTo,
      );
      return <div className={readOnlyClass}>{assignee?.FullName || ""}</div>;
    }
    // Blank row of the member's own task: they are the Responsible Person.
    if (!task)
      return <div className={readOnlyClass}>{user?.FullName || ""}</div>;
    return (
      <div className={readOnlyClass}>
        {task?.ResponsiblePersonName || (
          <span className="text-slate-400">—</span>
        )}
      </div>
    );
  };

  const renderAssignedToCell = ({ key, task, draft, editable, saving }) => {
    if (editable) {
      return (
        <select
          value={draft.assignTo}
          onChange={(e) => updateCell(key, task, "assignTo", e.target.value)}
          disabled={saving}
          aria-label="Assigned To"
          className={`${cellInputClass} cursor-pointer`}
        >
          <option value="">Select...</option>
          {activeMembers.map((m) => (
            <option key={m.UserID} value={String(m.UserID)}>
              {m.FullName}
            </option>
          ))}
        </select>
      );
    }
    if (!task)
      return <div className={`${readOnlyClass} text-slate-400`}>Me</div>;
    return (
      <div className={readOnlyClass}>
        {task.EmployeeName}
        {task.AssigneeIsMember === false && (
          <span
            className={`${tagClass} ml-1 border-slate-300 bg-slate-50 text-slate-600`}
          >
            Removed
          </span>
        )}
      </div>
    );
  };

  const renderRow = ({ key, task, employee, serial, nested = false }) => {
    const draft = draftOf(key, task);
    const isNewRow = !task;
    const editable = editableCells(task);
    const canSubmit =
      editable.details ||
      editable.status ||
      editable.cfoRemarks ||
      editable.userRemarks ||
      editable.responsible;
    const dirty = isDirty(key, task);
    // bulkSubmit: new rows are saved by the Submit below the sheet; Enter
    // does nothing there.
    const bulkNewRow = isBulk && isNewRow;
    const saving = savingKey === key || (bulkNewRow && bulkSaving);
    const submit = () => {
      if (bulkNewRow) return;
      if (isNewRow) submitNewRow(key, employee);
      else submitTaskRow(task);
    };
    const fieldErrors =
      bulkNewRow && dirty && (draft.imported || checkedKeys.has(key))
        ? newRowFieldErrors(draft)
        : {};
    const cellError = (field) => (fieldErrors[field] ? invalidCellClass : "");
    const rowError = [Object.values(fieldErrors).join(" "), rowErrors[key]]
      .filter(Boolean)
      .join(" ");
    const isNew = Boolean(task && newTaskIds?.has(task.TaskID));
    // New rows (self-added or assigned): today or later.
    const dueMin =
      isNewRow ||
      (task?.IsAssignedByBusinessHead && draft.dueDate !== task.DueDate)
        ? today
        : undefined;
    // The Project column shows it instead when there is one.
    const projectTag = !project && !showProjectColumn && task?.ProjectName;
    // "Assigned by ..." tag above the task name on Assign Task and project sheets. My Tasks shows
    // no tag: the CFO's Remark already reads "Assigned by CFO" by default.
    const assignerInName =
      Boolean(task?.IsAssignedByBusinessHead) &&
      !nested &&
      (isAssignMode || Boolean(project));

    const rowBackground = isNew
      ? "bg-blue-50"
      : nested
        ? "bg-[#fafbfd]"
        : "bg-white";

    return (
      <React.Fragment key={key}>
        <tr className={rowBackground}>
          <td
            className={`${cellClass} ${frozenCellClass("sr")} w-14 bg-[#edf1f7] pt-3 text-center text-xs font-medium text-slate-600`}
          >
            {isNewRow && !bulkNewRow ? (
              <span className="text-slate-300">+</span>
            ) : (
              serial
            )}
          </td>

          {showProjectColumn && (
            <td className={`${cellClass} min-w-42.5 ${cellError("project")}`}>
              {isNewRow ? (
                <>
                  <select
                    value={draft.projectId}
                    // A new project clears the team members picked for the old one.
                    onChange={(e) =>
                      updateCells(key, task, {
                        projectId: e.target.value,
                        excelProject: "",
                        teamMemberIds: [],
                      })
                    }
                    disabled={saving || !ownProjects?.length}
                    aria-label="Project"
                    className={`${cellInputClass} cursor-pointer disabled:cursor-not-allowed ${draft.projectId ? "" : "text-slate-400"}`}
                  >
                    <option value="">
                      {ownProjects === null
                        ? "Loading projects..."
                        : ownProjects.length
                          ? "Select project (optional)"
                          : "Not in any project"}
                    </option>
                    {(ownProjects || []).map((p) => (
                      <option
                        key={p.ProjectID}
                        value={String(p.ProjectID)}
                        className="text-[#202522]"
                      >
                        {p.ProjectName}
                      </option>
                    ))}
                  </select>
                  {draft.excelProject &&
                    !draft.projectId &&
                    Array.isArray(ownProjects) && (
                      <div className="px-2.5 pb-1.5 text-[10px] leading-snug text-slate-500">
                        Excel project "{draft.excelProject}" left blank: not one
                        of your projects.
                      </div>
                    )}
                </>
              ) : (
                <div
                  className={`${readOnlyClass} ${task.ProjectName ? "" : "text-slate-400"}`}
                >
                  {task.ProjectName || "—"}
                </div>
              )}
            </td>
          )}

          {showTeamMembers && (
            <td className={`${cellClass} min-w-55 max-w-[320px]`}>
              {isNewRow && draft.projectId ? (
                <JointUserSelect
                  ariaLabel="Team Members"
                  users={(projectMembers[draft.projectId] || []).map((m) => ({
                    UserID: m.UserID,
                    FirstName: m.FullName,
                    Designation: m.Designation,
                  }))}
                  selectedIds={draft.teamMemberIds}
                  loading={projectMembers[draft.projectId] === null}
                  placeholder="Select team members (optional)"
                  onChange={(ids) =>
                    updateCell(key, task, "teamMemberIds", ids)
                  }
                />
              ) : (
                <div className={`${readOnlyClass} text-slate-400`}>
                  {isNewRow && !draft.projectId
                    ? "Select a project first"
                    : "—"}
                </div>
              )}
            </td>
          )}

          <td
            className={`${cellClass} ${frozenCellClass("task")} min-w-60 bg-inherit`}
          >
            {task && (isNew || assignerInName || projectTag) && (
              <div className="flex flex-wrap gap-1 px-2 pt-1.5">
                {isNew && (
                  <span className="px-1.5 py-0.5 text-[10px] font-bold bg-[#2c3e82] text-white">
                    New
                  </span>
                )}
                {projectTag && (
                  <span
                    className={`${tagClass} border-violet-200 bg-violet-50 text-violet-800`}
                  >
                    Project: {task.ProjectName}
                  </span>
                )}
                {assignerInName && (
                  <span
                    className={`${tagClass} border-blue-200 bg-blue-50 text-[#2c3e82]`}
                  >
                    Assigned by {getAssignerLabel(task)}
                  </span>
                )}
              </div>
            )}
            {editable.details ? (
              <input
                type="text"
                value={draft.taskName}
                maxLength={TASK_NAME_MAX}
                onChange={(e) =>
                  updateCell(key, task, "taskName", e.target.value)
                }
                onKeyDown={submitOnEnter(submit)}
                disabled={saving}
                placeholder={
                  isNewRow
                    ? isAssignMode
                      ? project
                        ? "New project task..."
                        : `New task for ${employee.FullName}...`
                      : "Type a new task..."
                    : ""
                }
                aria-label={
                  isNewRow ? "New task name" : `Task name, row ${serial}`
                }
                className={`${cellInputClass} ${cellError("taskName")}`}
              />
            ) : (
              <div
                className={`${readOnlyClass} ${nested ? "text-slate-500" : ""}`}
              >
                {task.TaskName}
              </div>
            )}
          </td>

          <td
            className={`${cellClass} w-32 min-w-27.5 ${cellError("priority")}`}
          >
            {editable.details ? (
              <select
                value={draft.priority}
                onChange={(e) =>
                  updateCell(key, task, "priority", e.target.value)
                }
                disabled={saving}
                aria-label="Priority"
                className={`${cellInputClass} text-center cursor-pointer`}
              >
                {!draft.priority && <option value="">Select...</option>}
                {TASK_PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            ) : (
              <div className={`${readOnlyClass} text-center`}>
                {task.Priority}
              </div>
            )}
          </td>

          <td className={`${cellClass} w-32 min-w-27.5`}>
            <div
              className={`${readOnlyClass} text-center ${isNewRow ? "text-slate-400" : ""}`}
            >
              {formatDisplayDate(isNewRow ? today : task.CreatedDate)}
            </div>
          </td>

          <td
            className={`${cellClass} w-40 min-w-37.5 ${cellError("dueDate")}`}
          >
            {editable.details ? (
              <DateInput
                value={draft.dueDate}
                min={dueMin}
                onChange={(e) =>
                  updateCell(key, task, "dueDate", e.target.value)
                }
                onKeyDown={submitOnEnter(submit)}
                disabled={saving}
                aria-label="Due date"
                className={`${cellInputClass} text-center`}
              />
            ) : (
              <div className={`${readOnlyClass} text-center`}>
                {formatDueDate(task.DueDate)}
              </div>
            )}
          </td>

          <td className={`${cellClass} min-w-52.5 ${cellError("status")}`}>
            <div className="flex items-center gap-1.5">
              {editable.status ? (
                <select
                  value={draft.status}
                  onChange={(e) =>
                    updateCell(key, task, "status", e.target.value)
                  }
                  disabled={saving}
                  aria-label="Status"
                  className={`${cellInputClass} cursor-pointer`}
                >
                  {!draft.status && <option value="">Select...</option>}
                  {/* A task can be marked Completed only after it has been submitted. */}
                  {TASK_STATUSES.filter(
                    (s) => !isNewRow || s !== TASK_STATUS.COMPLETED,
                  ).map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              ) : (
                <span
                  className={`${readOnlyClass} ${isNewRow ? "text-slate-400" : ""}`}
                >
                  {isNewRow ? "Not Started" : task.Status}
                </span>
              )}
              {task?.IsOverdue && (
                <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-red-50 text-[#b3403f] border border-red-200 mr-1 shrink-0 whitespace-nowrap">
                  Overdue
                </span>
              )}
            </div>
          </td>

          {project && (
            <>
              <td className={`${cellClass} min-w-42.5`}>
                {renderAssignedToCell({
                  key,
                  task,
                  draft,
                  editable: editable.assignTo,
                  saving,
                })}
              </td>
              {showResponsible && (
                <td className={`${cellClass} min-w-42.5`}>
                  {renderResponsibleCell({
                    key,
                    task,
                    draft,
                    editable: editable.responsible,
                    saving,
                  })}
                </td>
              )}
            </>
          )}

          {showCfoRemarks && (
            <td className={`${cellClass} min-w-55`}>
              {editable.cfoRemarks ? (
                <textarea
                  rows={1}
                  value={draft.cfoRemarks}
                  maxLength={TASK_REMARKS_MAX}
                  onChange={(e) =>
                    updateCell(key, task, "cfoRemarks", e.target.value)
                  }
                  disabled={saving}
                  aria-label={remarksLabel}
                  className={`${cellInputClass} resize-y`}
                />
              ) : (
                <div
                  className={`${readOnlyClass} whitespace-pre-wrap wrap-break-word`}
                >
                  {task?.CFORemarks || ""}
                </div>
              )}
            </td>
          )}

          {showCfoRemarks && (
            <td className={`${cellClass} min-w-55`}>
              <div
                className={`${readOnlyClass} whitespace-pre-wrap wrap-break-word`}
              >
                {task?.ManagerRemarks || ""}
              </div>
            </td>
          )}

          <td className={`${cellClass} min-w-55 ${cellError("userRemarks")}`}>
            {editable.userRemarks ? (
              <textarea
                rows={1}
                value={draft.userRemarks}
                maxLength={TASK_REMARKS_MAX}
                onChange={(e) =>
                  updateCell(key, task, "userRemarks", e.target.value)
                }
                disabled={saving}
                aria-label="User's Remarks"
                className={`${cellInputClass} resize-y`}
              />
            ) : (
              <div
                className={`${readOnlyClass} whitespace-pre-wrap wrap-break-word`}
              >
                {task?.UserRemarks || ""}
              </div>
            )}
          </td>

          <td className={`${cellClass} w-28 text-center`}>
            <div className="flex flex-col items-center gap-1.5 px-2 py-2">
              {canSubmit && !bulkNewRow && (
                <button
                  type="button"
                  onClick={submit}
                  disabled={saving || !dirty}
                  className="w-full cursor-pointer bg-[#2c3e82] px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-30"
                >
                  {saving ? "Saving..." : "Submit"}
                </button>
              )}
              {bulkNewRow &&
                (dirty ||
                  newRowKeysFor(employee.UserID).length > blankRows) && (
                  <button
                    type="button"
                    onClick={() => removeNewRow(employee.UserID, key)}
                    disabled={bulkSaving}
                    title="Remove row"
                    className="text-[11px] font-semibold text-[#b3403f] hover:underline disabled:opacity-40 cursor-pointer"
                  >
                    Remove
                  </button>
                )}
              {task?.CanDelete && (
                <button
                  type="button"
                  onClick={() => setDeleting(task)}
                  disabled={saving}
                  className="text-[11px] font-semibold text-[#b3403f] hover:underline disabled:opacity-40 cursor-pointer"
                >
                  Delete
                </button>
              )}
            </div>
          </td>
        </tr>
        {rowError && (
          <tr className="bg-red-50">
            <td
              colSpan={columns.length}
              className="border-b border-[#d5dce5] px-4 py-1.5 text-[11px] font-medium text-[#b3403f]"
            >
              {rowError}
            </td>
          </tr>
        )}
      </React.Fragment>
    );
  };

  // One row for an "All members" task: shared details, per-member progress,
  // and the members' own copies underneath when expanded.
  const renderGroupRow = ({ group, employee, serial }) => {
    const key = groupKey(group.groupId);
    const first = group.copies[0];
    const draft = draftOf(key, first);
    // CanDelete on a copy = the Business Head who assigned it.
    const canManage = Boolean(first.CanDelete);
    const dirty = isDirty(key, first);
    const saving = savingKey === key;
    const submit = () => submitGroupRow(group);
    const rowError = rowErrors[key];
    const expanded = expandedGroups.has(group.groupId);

    const total = group.copies.length;
    const done = group.copies.filter((t) => t.Status === "Completed").length;
    const pending = group.copies.filter((t) => t.Status !== "Completed");
    const overdue = group.copies.some((t) => t.IsOverdue);
    const hasNew = group.copies.some((t) => newTaskIds?.has(t.TaskID));

    return (
      <React.Fragment key={key}>
        <tr className={hasNew ? "bg-blue-50" : "bg-white"}>
          <td
            className={`${cellClass} ${frozenCellClass("sr")} w-14 bg-[#edf1f7] pt-3 text-center text-xs font-medium text-slate-600`}
          >
            {serial}
          </td>

          <td
            className={`${cellClass} ${frozenCellClass("task")} min-w-60 bg-inherit`}
          >
            <div className="flex flex-wrap gap-1 px-2 pt-1.5">
              <span
                className={`${tagClass} border-indigo-200 bg-indigo-50 text-indigo-800`}
              >
                All members
              </span>
              <span
                className={`${tagClass} border-blue-200 bg-blue-50 text-[#2c3e82]`}
              >
                Assigned by {getAssignerLabel(first)}
              </span>
            </div>
            {canManage ? (
              <input
                type="text"
                value={draft.taskName}
                maxLength={TASK_NAME_MAX}
                onChange={(e) =>
                  updateCell(key, first, "taskName", e.target.value)
                }
                onKeyDown={submitOnEnter(submit)}
                disabled={saving}
                aria-label={`Task name, row ${serial}`}
                className={cellInputClass}
              />
            ) : (
              <div className={readOnlyClass}>{first.TaskName}</div>
            )}
          </td>

          <td className={`${cellClass} w-32 min-w-27.5`}>
            {canManage ? (
              <select
                value={draft.priority}
                onChange={(e) =>
                  updateCell(key, first, "priority", e.target.value)
                }
                disabled={saving}
                aria-label="Priority"
                className={`${cellInputClass} text-center cursor-pointer`}
              >
                {TASK_PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            ) : (
              <div className={`${readOnlyClass} text-center`}>
                {first.Priority}
              </div>
            )}
          </td>

          <td className={`${cellClass} w-32 min-w-27.5`}>
            <div className={`${readOnlyClass} text-center`}>
              {formatDisplayDate(first.CreatedDate)}
            </div>
          </td>

          <td className={`${cellClass} w-40 min-w-37.5`}>
            {canManage ? (
              <DateInput
                value={draft.dueDate}
                min={draft.dueDate !== first.DueDate ? today : undefined}
                onChange={(e) =>
                  updateCell(key, first, "dueDate", e.target.value)
                }
                onKeyDown={submitOnEnter(submit)}
                disabled={saving}
                aria-label="Due date"
                className={`${cellInputClass} text-center`}
              />
            ) : (
              <div className={`${readOnlyClass} text-center`}>
                {formatDueDate(first.DueDate)}
              </div>
            )}
          </td>

          <td className={`${cellClass} min-w-52.5`}>
            <div className="px-2.5 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={`font-semibold ${done === total ? "text-green-800" : "text-[#2c3e82]"}`}
                >
                  {done} of {total} completed
                </span>
                {overdue && (
                  <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-red-50 text-[#b3403f] border border-red-200">
                    Overdue
                  </span>
                )}
              </div>
              <div
                className="mt-1 h-1.5 w-full bg-slate-200"
                aria-hidden="true"
              >
                <div
                  className="h-1.5 bg-green-600"
                  style={{ width: `${Math.round((done / total) * 100)}%` }}
                />
              </div>
              {pending.length > 0 && (
                <p className="mt-1 text-[10px] leading-snug text-slate-600">
                  Not completed: {pending.map((t) => t.EmployeeName).join(", ")}
                </p>
              )}
            </div>
          </td>

          <td className={`${cellClass} min-w-42.5`}>
            <button
              type="button"
              onClick={() => toggleGroup(group.groupId)}
              aria-expanded={expanded}
              className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-3 text-left text-xs font-semibold text-[#2c3e82] hover:underline"
            >
              <span
                aria-hidden="true"
                className={`inline-block w-3 transition-transform ${expanded ? "rotate-90" : ""}`}
              >
                ▶
              </span>
              All members ({total})
            </button>
          </td>

          {/* No Responsible Person on All-members tasks for now. */}
          {showResponsible && (
            <td className={`${cellClass} min-w-42.5`}>
              <div className={`${readOnlyClass} text-slate-400`}>—</div>
            </td>
          )}

          <td className={`${cellClass} min-w-55`}>
            <div className={`${readOnlyClass} text-slate-400`}>
              Per member — expand to view or add
            </div>
          </td>

          <td className={`${cellClass} min-w-55`}>
            <div className={`${readOnlyClass} text-slate-400`}>Per member</div>
          </td>

          <td className={`${cellClass} min-w-55`}>
            <div className={`${readOnlyClass} text-slate-400`}>Per member</div>
          </td>

          <td className={`${cellClass} w-28 text-center`}>
            <div className="flex flex-col items-center gap-1.5 px-2 py-2">
              {canManage && (
                <>
                  <button
                    type="button"
                    onClick={submit}
                    disabled={saving || !dirty}
                    className="w-full cursor-pointer bg-[#2c3e82] px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-30"
                  >
                    {saving ? "Saving..." : "Submit"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleting({ group })}
                    disabled={saving}
                    className="text-[11px] font-semibold text-[#b3403f] hover:underline disabled:opacity-40 cursor-pointer"
                  >
                    Delete for all
                  </button>
                </>
              )}
            </div>
          </td>
        </tr>
        {rowError && (
          <tr className="bg-red-50">
            <td
              colSpan={columns.length}
              className="border-b border-[#d5dce5] px-4 py-1.5 text-[11px] font-medium text-[#b3403f]"
            >
              {rowError}
            </td>
          </tr>
        )}
        {expanded &&
          group.copies.map((task, index) =>
            renderRow({
              key: taskKey(task),
              task,
              employee,
              serial: `${serial}.${index + 1}`,
              nested: true,
            }),
          )}
      </React.Fragment>
    );
  };

  const bulkFilledCount =
    isBulk && addGroup
      ? newRowKeysFor(addGroup.employee.UserID).filter((key) =>
          isDirty(key, null),
        ).length
      : 0;

  return (
    <>
      <div ref={sheetBoxRef} className={taskSheetScrollClass}>
        <table className="min-w-full border-separate border-spacing-0 text-xs text-[#202522]">
          <thead>
            <tr>
              {columns.map((heading, i) => (
                <th
                  key={heading || `col-${i}`}
                  data-freeze={FROZEN_COLUMNS[heading]}
                  className={`${headClass} ${frozenHeadClass(heading)} ${i === 0 ? "bg-[#e5eaf3] text-center" : ""}`}
                >
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.map(({ employee, tasks, canAdd }) => {
              const newKeys = canAdd ? newRowKeysFor(employee.UserID) : [];
              const openCount = tasks.filter(
                (t) => t.Status !== "Completed",
              ).length;
              const overdueCount = tasks.filter((t) => t.IsOverdue).length;
              const items = toSheetItems(tasks, collapseGroups);
              const addRow = () => addNewRow(employee.UserID);

              return (
                <React.Fragment key={employee.UserID}>
                  {showGroupHeaders && (
                    <tr>
                      <td
                        colSpan={columns.length}
                        className="border-b border-[#cbd4e2] bg-[#e5eaf3] px-3 py-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-sm font-bold text-[#30415f]">
                            {employee.FullName}
                            <span className="font-normal text-slate-600">
                              {[employee.EmployeeCode, employee.DepartmentName]
                                .filter(Boolean)
                                .map((v) => ` · ${v}`)
                                .join("")}
                            </span>
                          </p>
                          <div className="flex items-center gap-3 text-xs text-slate-600">
                            <span>{openCount} open</span>
                            {overdueCount > 0 && (
                              <span className="font-semibold text-[#b3403f]">
                                {overdueCount} overdue
                              </span>
                            )}
                            {canAdd && (
                              <button
                                type="button"
                                onClick={addRow}
                                className={worksheetLineAddClass}
                              >
                                + Add row
                              </button>
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                  {items.map((item, index) =>
                    item.group
                      ? renderGroupRow({
                          group: item.group,
                          employee,
                          serial: index + 1,
                        })
                      : renderRow({
                          key: taskKey(item.task),
                          task: item.task,
                          employee,
                          serial: index + 1,
                        }),
                  )}
                  {newKeys.map((key, index) =>
                    // bulkSubmit: new rows are numbered on from the last task.
                    renderRow({
                      key,
                      task: null,
                      employee,
                      serial: isBulk ? items.length + index + 1 : null,
                    }),
                  )}
                  {tasks.length === 0 && newKeys.length === 0 && (
                    <tr>
                      <td
                        colSpan={columns.length}
                        className="border-b border-[#d5dce5] px-4 py-2 text-xs text-slate-400"
                      >
                        No tasks.
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>

        {deleting && (
          <ConfirmDialog
            title={
              deleting.group ? "Delete task for all members?" : "Delete task?"
            }
            message={
              deleting.group
                ? `"${deleting.group.copies[0].TaskName}" will be removed for all ${deleting.group.copies.length} members.`
                : `"${deleting.TaskName}" will be removed from every task list.`
            }
            confirmLabel="Delete"
            busyLabel="Deleting..."
            tone="danger"
            busy={deleteBusy}
            onConfirm={handleDelete}
            onCancel={() => setDeleting(null)}
          />
        )}
      </div>

      {showAddButton && !isBulk && (
        <div className="mt-3">
          <button
            type="button"
            onClick={addRowAndShow}
            className={taskSecondaryButtonClass}
          >
            + Add row
          </button>
        </div>
      )}

      {isBulk && addGroup && (
        <div className="mt-3">
          {bulkError && (
            <div
              className="mb-3 border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-700"
              role="alert"
            >
              {bulkError.message}
              {bulkError.details.length > 0 && (
                <ul className="mt-2 list-disc pl-5 text-xs font-normal">
                  {bulkError.details.map((detail) => (
                    <li key={detail}>{detail}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-end gap-3">
            {showAddButton && (
              <button
                type="button"
                onClick={addRowAndShow}
                disabled={bulkSaving}
                className={`${taskSecondaryButtonClass} mr-auto`}
              >
                + Add row
              </button>
            )}
            <span className="text-xs text-slate-500">
              {bulkFilledCount} new task(s) ready to save
            </span>
            <button
              type="button"
              onClick={submitAllNewRows}
              disabled={bulkSaving || bulkFilledCount === 0}
              className="cursor-pointer bg-[#2c3e82] px-6 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {bulkSaving ? "Saving..." : "Submit"}
            </button>
          </div>
        </div>
      )}
    </>
  );
});

export default TaskSheet;
