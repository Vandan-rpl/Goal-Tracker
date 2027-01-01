import React, {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useRef,
} from "react";
import { useDispatch } from "react-redux";
import { toast } from "react-toastify";
import ConfirmDialog from "../ConfirmDialog/ConfirmDialog";
import TaskFormDialog from "../TaskFormDialog/TaskFormDialog";
import useFrozenColumns, {
  FROZEN_COLUMNS,
  frozenCellClass,
  frozenHeadClass,
} from "../../hooks/useFrozenColumns";
import TaskWorkbookFrame, {
  taskSheetScrollClass,
  taskFilterControlClass as selectClass,
  taskFilterLabelClass as filterLabelClass,
  taskSecondaryButtonClass,
} from "../TaskWorkbookFrame/TaskWorkbookFrame";
import {
  deleteTask,
  getTaskApiError,
  markTasksSeen,
  submitCFORemarks,
  submitManagerRemarks,
} from "../../services/taskService";
import { taskUnseenCountReceived } from "../../redux/slices/taskSlice";
import { worksheetControlClass } from "../../utils/goalWorksheet";
import {
  TASK_PRIORITIES,
  TASK_REMARKS_MAX,
  TASK_SOURCES,
  TASK_STATUSES,
  formatTaskDate,
  formatTaskDateTime,
  getAssignerLabel,
  CFO_REMARKS_LABEL,
  MANAGER_REMARKS_LABEL,
} from "../../utils/taskStatus";
import DateInput from "../DateInput/DateInput";

const PAGE_SIZE = 20;

const EMPTY_FILTERS = {
  project: "",
  department: "",
  employeeId: "",
  status: "",
  priority: "",
  dueFrom: "",
  dueTo: "",
  source: "",
};

// Same look as the Add Goal worksheet and TaskSheet.
const headClass =
  "sticky top-0 z-4 border-r border-b border-[#cbd4e2] bg-[#dce5f2] px-2.5 py-2.5 text-left text-[11px] font-bold leading-[1.35] text-[#30415f] align-middle whitespace-nowrap last:border-r-0";
const cellClass =
  "border-r border-b border-[#d5dce5] px-2.5 py-2.5 align-top text-xs text-[#202522] last:border-r-0";

// Square labels in the workbook palette.
const STATUS_LABEL_CLASSES = {
  "Not Started": "border-slate-300 bg-slate-50 text-slate-700",
  Started: "border-amber-200 bg-amber-50 text-amber-800",
  "In Progress": "border-blue-200 bg-blue-50 text-[#2c3e82]",
  Completed: "border-green-200 bg-green-50 text-green-800",
};

const PRIORITY_LABEL_CLASSES = {
  High: "border-red-200 bg-red-50 text-[#b3403f]",
  Medium: "border-amber-200 bg-amber-50 text-amber-900",
  Low: "border-slate-200 bg-white text-slate-600",
};

// The two remarks columns (see utils/taskStatus).
const REMARKS = {
  cfo: {
    key: "cfo",
    label: CFO_REMARKS_LABEL,
    field: "CFORemarks",
    dateField: "CFORemarksDate",
    canEdit: "CanEditCFORemarks",
    submit: submitCFORemarks,
  },
  manager: {
    key: "manager",
    label: MANAGER_REMARKS_LABEL,
    field: "ManagerRemarks",
    dateField: "ManagerRemarksDate",
    canEdit: "CanEditManagerRemarks",
    submit: submitManagerRemarks,
  },
};

const labelClass =
  "inline-flex border px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap";

/**
 * Team Tasks / All Tasks: workbook frame with summary counts, filters, the
 * task grid and row actions. Columns: Sr.No. | [Employee Name | Department]
 * | Task Name | Priority | Due Date | Status | CFO's Remarks | Manager's Remarks | User's Remarks
 * [| Actions]. Which controls show comes from each row's Can* flags (the
 * backend checks the same rules).
 *
 * Props:
 *   title, description, badge, barSubtitle
 *   loadTasks(params)      list API (getTeamTasks / getAllTasks / getMyTasks)
 *   loadFilterOptions()    optional: { employees, departments }
 *   filterKeys             any of project, department, employee, status,
 *                          priority, dueRange, source
 *   showEmployee           Employee Name and Department columns
 *   groupByEmployee        one collapsible row per employee; click it to
 *                          list that employee's tasks underneath
 *   allowAdd              Add Task button
 *   cfoEditable            CFO's / Manager's Remarks editable with Submit
 *                          (rows with CanEditCFORemarks / CanEditManagerRemarks)
 *   markSeenOnLoad         highlight unseen rows as New and mark them seen
 *   initialFilters         filter values to start with (e.g. { employeeId })
 *   headerActions          extra controls on the right of the title
 *   footer                 note under the grid
 */
export default function TaskListView({
  title,
  description,
  badge,
  barSubtitle,
  loadTasks,
  loadFilterOptions,
  filterKeys = [],
  showEmployee = false,
  groupByEmployee = false,
  allowAdd = false,
  cfoEditable = false,
  markSeenOnLoad = false,
  emptyTitle = "No tasks yet.",
  initialFilters = null,
  headerActions = null,
  footer = null,
}) {
  const dispatch = useDispatch();

  const [tasks, setTasks] = useState([]);
  const [options, setOptions] = useState({
    employees: [],
    departments: [],
    projects: [],
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filters, setFilters] = useState(() => ({
    ...EMPTY_FILTERS,
    ...initialFilters,
  }));
  const [page, setPage] = useState(1);
  const [reloadKey, setReloadKey] = useState(0);

  // Client-side only: text search and the Overdue box.
  const [search, setSearch] = useState("");
  const [overdueOnly, setOverdueOnly] = useState(false);

  // Rows that were unseen when the list loaded; they stay highlighted as
  // New on this visit even after being marked seen.
  const [newTaskIds, setNewTaskIds] = useState(() => new Set());

  const [editing, setEditing] = useState(null); // task, or "new"
  const [deleting, setDeleting] = useState(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // Remarks drafts / saving, keyed "<kind>:<TaskID>" (kind = cfo | manager).
  const [remarkDrafts, setRemarkDrafts] = useState({});
  const [remarkSavingKey, setRemarkSavingKey] = useState(null);

  // groupByEmployee: UserIDs whose task rows are shown.
  const [expandedIds, setExpandedIds] = useState(() => new Set());

  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  useEffect(() => {
    if (!loadFilterOptions) return undefined;
    let ignore = false;
    loadFilterOptions()
      .then((result) => {
        if (!ignore) {
          setOptions({
            employees: result?.employees || [],
            departments: result?.departments || [],
            projects: result?.projects || [],
          });
        }
      })
      .catch(() => {
        // The grid still works without the dropdown options.
      });
    return () => {
      ignore = true;
    };
  }, [loadFilterOptions]);

  useEffect(() => {
    let ignore = false;

    const params = Object.fromEntries(
      Object.entries(filters).filter(([, value]) => value !== ""),
    );

    const load = async () => {
      try {
        setLoading(true);
        setError("");
        const list = (await loadTasks(params)) || [];
        if (ignore) return;
        setTasks(list);
        setRemarkDrafts({});

        if (markSeenOnLoad) {
          const unseenIds = list
            .filter((task) => !task.IsSeenByUser)
            .map((task) => task.TaskID);
          if (unseenIds.length > 0) {
            setNewTaskIds((current) => new Set([...current, ...unseenIds]));
            markTasksSeen(unseenIds)
              .then((result) =>
                dispatch(taskUnseenCountReceived(result?.unseenCount)),
              )
              .catch(() => {
                // Stays unseen; it is marked on the next visit.
              });
          }
        }
      } catch (err) {
        if (!ignore)
          setError(getTaskApiError(err, "Failed to load tasks.").message);
      } finally {
        if (!ignore) setLoading(false);
      }
    };

    load();
    return () => {
      ignore = true;
    };
  }, [loadTasks, filters, reloadKey, markSeenOnLoad, dispatch]);

  // Counts for the summary strip, over what the server returned.
  const summary = useMemo(
    () => ({
      total: tasks.length,
      notStarted: tasks.filter((t) => t.Status === "Not Started").length,
      started: tasks.filter((t) => t.Status === "Started").length,
      inProgress: tasks.filter((t) => t.Status === "In Progress").length,
      completed: tasks.filter((t) => t.Status === "Completed").length,
      overdue: tasks.filter((t) => t.IsOverdue).length,
      assigned: tasks.filter((t) => t.IsAssignedByBusinessHead).length,
      employees: new Set(tasks.map((t) => t.UserID)).size,
    }),
    [tasks],
  );

  const visibleTasks = useMemo(() => {
    const term = search.trim().toLowerCase();
    return tasks.filter((task) => {
      if (overdueOnly && !task.IsOverdue) return false;
      if (!term) return true;
      return (
        (task.TaskName || "").toLowerCase().includes(term) ||
        (task.EmployeeName || "").toLowerCase().includes(term) ||
        (task.EmployeeCode || "").toLowerCase().includes(term) ||
        (task.ProjectName || "").toLowerCase().includes(term)
      );
    });
  }, [tasks, search, overdueOnly]);

  // The project picked in the Project filter, if any.
  const selectedProject = useMemo(
    () =>
      (options.projects || []).find(
        (p) => String(p.ProjectID) === String(filters.project),
      ) || null,
    [options.projects, filters.project],
  );

  // groupByEmployee: one group per employee, by name, keeping task order.
  // With a project picked, its members with no matching tasks get a group
  // too (0 tasks), within the Department / Employee filters and search.
  const employeeGroups = useMemo(() => {
    if (!groupByEmployee) return [];
    const groups = new Map();
    if (selectedProject) {
      const term = search.trim().toLowerCase();
      (options.employees || [])
        .filter((emp) => selectedProject.MemberIDs.includes(emp.UserID))
        .filter(
          (emp) =>
            !filters.department || emp.DepartmentName === filters.department,
        )
        .filter(
          (emp) =>
            !filters.employeeId ||
            String(emp.UserID) === String(filters.employeeId),
        )
        .filter(
          (emp) => !term || (emp.FullName || "").toLowerCase().includes(term),
        )
        .forEach((emp) => {
          groups.set(emp.UserID, {
            userId: emp.UserID,
            name: emp.FullName,
            code: emp.EmployeeCode,
            department: emp.DepartmentName,
            tasks: [],
          });
        });
    }
    visibleTasks.forEach((task) => {
      if (!groups.has(task.UserID)) {
        groups.set(task.UserID, {
          userId: task.UserID,
          name: task.EmployeeName,
          code: task.EmployeeCode,
          department: task.DepartmentName,
          tasks: [],
        });
      }
      const group = groups.get(task.UserID);
      // Prefer the task row's details (it carries the employee code).
      group.name = task.EmployeeName;
      group.code = task.EmployeeCode;
      group.department = task.DepartmentName;
      group.tasks.push(task);
    });
    return [...groups.values()].sort((a, b) =>
      (a.name || "").localeCompare(b.name || ""),
    );
  }, [
    groupByEmployee,
    visibleTasks,
    selectedProject,
    options.employees,
    filters.department,
    filters.employeeId,
    search,
  ]);

  // Pages count employees when grouped, tasks otherwise.
  const pageItems = groupByEmployee ? employeeGroups : visibleTasks;
  const totalPages = Math.max(1, Math.ceil(pageItems.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageTasks = visibleTasks.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );
  const pageGroups = employeeGroups.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  const toggleEmployee = (userId) =>
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });

  const allExpanded =
    employeeGroups.length > 0 &&
    employeeGroups.every((g) => expandedIds.has(g.userId));
  const toggleAllEmployees = () =>
    setExpandedIds(
      allExpanded ? new Set() : new Set(employeeGroups.map((g) => g.userId)),
    );

  const hasFilters =
    Object.values(filters).some((value) => value !== "") ||
    Boolean(search) ||
    overdueOnly;
  const hasActions = useMemo(
    () =>
      tasks.some(
        (t) =>
          t.CanEditDetails ||
          t.CanEditStatus ||
          t.CanEditUserRemarks ||
          t.CanDelete,
      ),
    [tasks],
  );

  const changeFilter = (field, value) => {
    setFilters((current) => ({ ...current, [field]: value }));
    setPage(1);
  };

  const clearFilters = () => {
    setFilters(EMPTY_FILTERS);
    setSearch("");
    setOverdueOnly(false);
    setPage(1);
  };

  const handleSaved = (message) => {
    setEditing(null);
    toast.success(message);
    reload();
  };

  const handleDelete = async () => {
    try {
      setDeleteBusy(true);
      await deleteTask(deleting.TaskID);
      toast.success("Task deleted.");
      setDeleting(null);
      reload();
    } catch (err) {
      toast.error(getTaskApiError(err, "Failed to delete the task.").message);
    } finally {
      setDeleteBusy(false);
    }
  };

  const draftKey = (kind, task) => `${kind.key}:${task.TaskID}`;
  const remarkDraftOf = (kind, task) =>
    remarkDrafts[draftKey(kind, task)] ?? task[kind.field] ?? "";

  const handleRemarkSubmit = async (kind, task) => {
    const remarks = remarkDraftOf(kind, task).trim();
    const key = draftKey(kind, task);
    try {
      setRemarkSavingKey(key);
      const result = await kind.submit(task.TaskID, remarks);
      if (result?.mailWarning)
        toast.warning(`Remark saved. ${result.mailWarning}`);
      else
        toast.success(
          `Remark saved and emailed to ${task.EmployeeName || "the employee"}.`,
        );
      reload();
    } catch (err) {
      const apiError = getTaskApiError(err, `Failed to save ${kind.label}.`);
      toast.error([apiError.message, ...apiError.details].join(" "));
    } finally {
      setRemarkSavingKey(null);
    }
  };

  // One remarks cell: editable with Submit when `cfoEditable` and the row's
  // Can* flag allow it, otherwise read-only.
  const renderRemarks = (kind, task) => {
    if (cfoEditable && task[kind.canEdit]) {
      const key = draftKey(kind, task);
      const draft = remarkDraftOf(kind, task);
      const changed = draft.trim() !== (task[kind.field] || "").trim();
      const saving = remarkSavingKey === key;
      return (
        <div className="min-w-[230px]">
          <textarea
            rows={2}
            maxLength={TASK_REMARKS_MAX}
            value={draft}
            onChange={(e) =>
              setRemarkDrafts((current) => ({
                ...current,
                [key]: e.target.value,
              }))
            }
            disabled={saving}
            placeholder="Add a remark..."
            aria-label={`${kind.label} for ${task.TaskName}`}
            className={`${worksheetControlClass} min-h-[52px] resize-y border-[#d5dce5] bg-white`}
          />
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <span className="text-[10px] text-slate-500">
              {task[kind.dateField]
                ? `Last: ${formatTaskDateTime(task[kind.dateField])}`
                : ""}
            </span>
            <button
              type="button"
              onClick={() => handleRemarkSubmit(kind, task)}
              disabled={saving || !changed || !draft.trim()}
              className="cursor-pointer bg-[#2c3e82] px-3 py-1 text-[11px] font-semibold text-white shadow-sm transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-30"
            >
              {saving ? "Sending..." : "Submit"}
            </button>
          </div>
        </div>
      );
    }

    if (!task[kind.field]) return <span className="text-slate-400">—</span>;
    return (
      <div className="max-w-xs">
        <p className="whitespace-pre-wrap break-words">{task[kind.field]}</p>
        {task[kind.dateField] && (
          <p className="mt-0.5 text-[10px] text-slate-500">
            {formatTaskDateTime(task[kind.dateField])}
          </p>
        )}
      </div>
    );
  };

  const headings = [
    "Sr.No.",
    // Grouped rows carry the employee in their group header instead.
    ...(showEmployee && !groupByEmployee
      ? ["Employee Name", "Department"]
      : []),
    "Task Name",
    "Priority",
    "Due Date",
    "Status",
    CFO_REMARKS_LABEL,
    MANAGER_REMARKS_LABEL,
    "User's Remarks",
    ...(hasActions ? ["Actions"] : []),
  ];

  const sheetBoxRef = useRef(null);
  useFrozenColumns(sheetBoxRef, headings.join("|"));

  const renderTaskRow = (task, srNo) => {
    const isNew = markSeenOnLoad && newTaskIds.has(task.TaskID);
    const canEdit =
      task.CanEditDetails || task.CanEditStatus || task.CanEditUserRemarks;
    return (
      <tr
        key={task.TaskID}
        className={`${isNew ? "bg-blue-50" : "bg-white"} hover:bg-[#f4f6fa]`}
      >
        <td
          className={`${cellClass} ${frozenCellClass("sr")} w-14 bg-[#edf1f7] text-center font-medium text-slate-600`}
        >
          {srNo}
        </td>
        {showEmployee && !groupByEmployee && (
          <>
            <td className={`${cellClass} whitespace-nowrap`}>
              <p className="font-semibold text-slate-900">
                {task.EmployeeName}
              </p>
              {task.EmployeeCode && (
                <p className="text-[10px] text-slate-500">
                  {task.EmployeeCode}
                </p>
              )}
            </td>
            <td className={`${cellClass} whitespace-nowrap text-slate-600`}>
              {task.DepartmentName || "—"}
            </td>
          </>
        )}
        <td
          className={`${cellClass} ${frozenCellClass("task")} min-w-[220px] max-w-sm bg-inherit`}
        >
          {(isNew || task.IsAssignedByBusinessHead || task.ProjectName) && (
            <div className="mb-1 flex flex-wrap gap-1">
              {isNew && (
                <span className="bg-[#2c3e82] px-1.5 py-0.5 text-[10px] font-bold text-white">
                  New
                </span>
              )}
              {task.ProjectName && (
                <span
                  className={`${labelClass} border-violet-200 bg-violet-50 text-violet-800`}
                >
                  Project: {task.ProjectName}
                </span>
              )}
              {task.IsAssignedByBusinessHead && (
                <span
                  className={`${labelClass} border-blue-200 bg-blue-50 text-[#2c3e82]`}
                >
                  Assigned by {getAssignerLabel(task)}
                </span>
              )}
            </div>
          )}
          <p className="font-semibold whitespace-pre-wrap break-words">
            {task.TaskName}
          </p>
        </td>
        <td className={cellClass}>
          <span
            className={`${labelClass} ${PRIORITY_LABEL_CLASSES[task.Priority] || PRIORITY_LABEL_CLASSES.Low}`}
          >
            {task.Priority}
          </span>
        </td>
        <td
          className={`${cellClass} whitespace-nowrap ${task.IsOverdue ? "font-semibold text-[#b3403f]" : ""}`}
        >
          {formatTaskDate(task.DueDate)}
        </td>
        <td className={`${cellClass} whitespace-nowrap`}>
          <div className="flex flex-wrap items-center gap-1">
            <span
              className={`${labelClass} ${STATUS_LABEL_CLASSES[task.Status] || STATUS_LABEL_CLASSES.Pending}`}
            >
              {task.Status}
            </span>
            {task.IsOverdue && (
              <span
                className={`${labelClass} border-red-200 bg-red-50 text-[#b3403f]`}
              >
                Overdue
              </span>
            )}
          </div>
        </td>
        <td className={cellClass}>{renderRemarks(REMARKS.cfo, task)}</td>
        <td className={cellClass}>{renderRemarks(REMARKS.manager, task)}</td>
        <td className={`${cellClass} min-w-[180px]`}>
          {task.UserRemarks ? (
            <p className="max-w-xs whitespace-pre-wrap break-words">
              {task.UserRemarks}
            </p>
          ) : (
            <span className="text-slate-400">—</span>
          )}
        </td>
        {hasActions && (
          <td className={`${cellClass} whitespace-nowrap`}>
            <div className="flex flex-col items-start gap-1.5">
              {canEdit && (
                <button
                  type="button"
                  onClick={() => setEditing(task)}
                  className="cursor-pointer text-[11px] font-semibold text-[#2c3e82] hover:underline"
                >
                  Edit
                </button>
              )}
              {task.CanDelete && (
                <button
                  type="button"
                  onClick={() => setDeleting(task)}
                  className="cursor-pointer text-[11px] font-semibold text-[#b3403f] hover:underline"
                >
                  Delete
                </button>
              )}
            </div>
          </td>
        )}
      </tr>
    );
  };

  // With a project picked, the Employee dropdown lists only its members.
  const employeeOptions = (options.employees || []).filter(
    (emp) => !selectedProject || selectedProject.MemberIDs.includes(emp.UserID),
  );

  const changeProject = (value) => {
    const project = (options.projects || []).find(
      (p) => String(p.ProjectID) === String(value),
    );
    setFilters((current) => ({
      ...current,
      project: value,
      // Drop an employee who isn't in the newly picked project.
      employeeId:
        project &&
        current.employeeId &&
        !project.MemberIDs.includes(Number(current.employeeId))
          ? ""
          : current.employeeId,
    }));
    setPage(1);
  };

  const summaryBoxes = [
    showEmployee && { label: "Employees", value: summary.employees },
    { label: "Tasks", value: summary.total },
    { label: "Not Started", value: summary.notStarted },
    { label: "Started", value: summary.started },
    { label: "In Progress", value: summary.inProgress },
    { label: "Completed", value: summary.completed },
    { label: "Assigned", value: summary.assigned },
  ].filter(Boolean);

  const filterControls = (
    <>
      <div>
        <label htmlFor="task-filter-search" className={filterLabelClass}>
          Search
        </label>
        <input
          id="task-filter-search"
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          placeholder={showEmployee ? "Task, employee or code" : "Task name"}
          className={selectClass}
        />
      </div>

      {filterKeys.includes("project") && (
        <div>
          <label htmlFor="task-filter-project" className={filterLabelClass}>
            Project
          </label>
          <select
            id="task-filter-project"
            value={filters.project}
            onChange={(e) => changeProject(e.target.value)}
            className={selectClass}
          >
            <option value="">All Tasks</option>
            <option value="none">Non-project tasks</option>
            {(options.projects || []).map((p) => (
              <option key={p.ProjectID} value={p.ProjectID}>
                {p.ProjectName}
              </option>
            ))}
          </select>
        </div>
      )}

      {filterKeys.includes("department") && (
        <div>
          <label htmlFor="task-filter-department" className={filterLabelClass}>
            Department
          </label>
          <select
            id="task-filter-department"
            value={filters.department}
            onChange={(e) => changeFilter("department", e.target.value)}
            className={selectClass}
          >
            <option value="">All Departments</option>
            {(options.departments || []).map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>
      )}

      {filterKeys.includes("employee") && (
        <div>
          <label htmlFor="task-filter-employee" className={filterLabelClass}>
            Employee
          </label>
          <select
            id="task-filter-employee"
            value={filters.employeeId}
            onChange={(e) => changeFilter("employeeId", e.target.value)}
            className={selectClass}
          >
            <option value="">All Employees</option>
            {employeeOptions
              .filter(
                (emp) =>
                  !filters.department ||
                  emp.DepartmentName === filters.department,
              )
              .map((emp) => (
                <option key={emp.UserID} value={emp.UserID}>
                  {emp.FullName}
                  {emp.DepartmentName ? ` – ${emp.DepartmentName}` : ""}
                </option>
              ))}
          </select>
        </div>
      )}

      {filterKeys.includes("status") && (
        <div>
          <label htmlFor="task-filter-status" className={filterLabelClass}>
            Status
          </label>
          <select
            id="task-filter-status"
            value={filters.status}
            onChange={(e) => changeFilter("status", e.target.value)}
            className={selectClass}
          >
            <option value="">All Status</option>
            {TASK_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      )}

      {filterKeys.includes("priority") && (
        <div>
          <label htmlFor="task-filter-priority" className={filterLabelClass}>
            Priority
          </label>
          <select
            id="task-filter-priority"
            value={filters.priority}
            onChange={(e) => changeFilter("priority", e.target.value)}
            className={selectClass}
          >
            <option value="">All Priorities</option>
            {TASK_PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </div>
      )}

      {filterKeys.includes("dueRange") && (
        <>
          <div>
            <label htmlFor="task-filter-due-from" className={filterLabelClass}>
              Due Date From
            </label>
            <DateInput
              id="task-filter-due-from"
              value={filters.dueFrom}
              max={filters.dueTo || undefined}
              onChange={(e) => changeFilter("dueFrom", e.target.value)}
              className={selectClass}
            />
          </div>
          <div>
            <label htmlFor="task-filter-due-to" className={filterLabelClass}>
              Due Date To
            </label>
            <DateInput
              id="task-filter-due-to"
              value={filters.dueTo}
              min={filters.dueFrom || undefined}
              onChange={(e) => changeFilter("dueTo", e.target.value)}
              className={selectClass}
            />
          </div>
        </>
      )}

      {filterKeys.includes("source") && (
        <div>
          <label htmlFor="task-filter-source" className={filterLabelClass}>
            Source
          </label>
          <select
            id="task-filter-source"
            value={filters.source}
            onChange={(e) => changeFilter("source", e.target.value)}
            className={selectClass}
          >
            <option value="">Self-added and Assigned</option>
            {TASK_SOURCES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      )}

      {hasFilters && (
        <div className="flex items-end">
          <button
            type="button"
            onClick={clearFilters}
            className="cursor-pointer px-3 py-2 text-sm font-semibold text-slate-600 hover:text-[#2c3e82]"
          >
            Clear filters
          </button>
        </div>
      )}
    </>
  );

  const pagerButtonClass =
    "cursor-pointer border border-blue-200 bg-white px-3 py-1.5 text-xs font-semibold text-[#2c3e82] transition hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-40";

  return (
    <TaskWorkbookFrame
      fillHeight
      barSubtitle={barSubtitle}
      badge={badge}
      title={title}
      description={description}
      actions={
        (headerActions || allowAdd) && (
          <>
            {headerActions}
            {allowAdd && (
              <button
                type="button"
                onClick={() => setEditing("new")}
                className={taskSecondaryButtonClass}
              >
                + Add Task
              </button>
            )}
          </>
        )
      }
      filters={filterControls}
      footer={footer}
    >
      {/* Summary line */}
      <div className="mb-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-slate-500">
        {summaryBoxes.map((box) => (
          <span key={box.label}>
            <strong className="mr-1.5 text-base font-bold text-[#2c3e82]">
              {loading ? "–" : box.value}
            </strong>
            {box.label}
          </span>
        ))}
        <button
          type="button"
          onClick={() => {
            setOverdueOnly((value) => !value);
            setPage(1);
          }}
          aria-pressed={overdueOnly}
          title={overdueOnly ? "Show all tasks" : "Show only overdue tasks"}
          className={`cursor-pointer px-3 py-1 font-semibold transition ${
            overdueOnly
              ? "bg-[#b3403f] text-white"
              : "bg-red-50 text-[#b3403f] hover:bg-red-100"
          }`}
        >
          <strong className="mr-1.5 text-base font-bold">
            {loading ? "–" : summary.overdue}
          </strong>
          Overdue{overdueOnly ? " · showing" : ""}
        </button>
        {groupByEmployee && !loading && employeeGroups.length > 0 && (
          <button
            type="button"
            onClick={toggleAllEmployees}
            className="ml-auto cursor-pointer font-semibold text-[#2c3e82] hover:underline"
          >
            {allExpanded ? "Collapse all" : "Expand all"}
          </button>
        )}
      </div>

      {error && (
        <div className="mb-4 border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-700">
          {error}
        </div>
      )}

      {/* Task Grid */}
      <div ref={sheetBoxRef} className={taskSheetScrollClass}>
        <table className="min-w-full border-separate border-spacing-0">
          <thead>
            <tr>
              {headings.map((heading, i) => (
                <th
                  key={heading}
                  data-freeze={FROZEN_COLUMNS[heading]}
                  className={`${headClass} ${frozenHeadClass(heading)} ${i === 0 ? "bg-[#e5eaf3] text-center" : ""}`}
                >
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td
                  colSpan={headings.length}
                  className="px-4 py-10 text-center text-sm text-slate-500"
                >
                  Loading tasks...
                </td>
              </tr>
            ) : groupByEmployee && pageGroups.length > 0 ? (
              pageGroups.map((group) => {
                const expanded = expandedIds.has(group.userId);
                const open = group.tasks.filter(
                  (t) => t.Status !== "Completed",
                ).length;
                const overdue = group.tasks.filter((t) => t.IsOverdue).length;
                return (
                  <React.Fragment key={group.userId}>
                    <tr
                      onClick={() => toggleEmployee(group.userId)}
                      className="cursor-pointer bg-[#f4f6fa] hover:bg-[#e8edf6]"
                    >
                      <td colSpan={headings.length} className={cellClass}>
                        <button
                          type="button"
                          aria-expanded={expanded}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleEmployee(group.userId);
                          }}
                          className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 text-left"
                        >
                          <span
                            aria-hidden="true"
                            className={`inline-block w-3 text-[#2c3e82] transition-transform ${expanded ? "rotate-90" : ""}`}
                          >
                            ▶
                          </span>
                          <span className="font-semibold text-slate-900">
                            {group.name}
                          </span>
                          {group.code && (
                            <span className="text-[11px] text-slate-500">
                              {group.code}
                            </span>
                          )}
                          {group.department && (
                            <span className="text-[11px] text-slate-600">
                              · {group.department}
                            </span>
                          )}
                          <span className="ml-auto flex flex-wrap items-center gap-1">
                            <span
                              className={`${labelClass} border-blue-200 bg-white text-[#2c3e82]`}
                            >
                              {group.tasks.length}{" "}
                              {group.tasks.length === 1 ? "task" : "tasks"}
                            </span>
                            <span
                              className={`${labelClass} ${STATUS_LABEL_CLASSES.Pending}`}
                            >
                              {open} open
                            </span>
                            {overdue > 0 && (
                              <span
                                className={`${labelClass} border-red-200 bg-red-50 text-[#b3403f]`}
                              >
                                {overdue} overdue
                              </span>
                            )}
                          </span>
                        </button>
                      </td>
                    </tr>
                    {expanded && group.tasks.length === 0 && (
                      <tr>
                        <td
                          colSpan={headings.length}
                          className={`${cellClass} bg-white text-center text-slate-500`}
                        >
                          No tasks in this project
                          {hasFilters ? " match the selected filters" : ""}.
                        </td>
                      </tr>
                    )}
                    {expanded &&
                      group.tasks.map((task, index) =>
                        renderTaskRow(task, index + 1),
                      )}
                  </React.Fragment>
                );
              })
            ) : !groupByEmployee && pageTasks.length > 0 ? (
              pageTasks.map((task, index) =>
                renderTaskRow(task, (currentPage - 1) * PAGE_SIZE + index + 1),
              )
            ) : (
              <tr>
                <td
                  colSpan={headings.length}
                  className="px-4 py-10 text-center"
                >
                  <p className="text-sm font-semibold text-slate-700">
                    {hasFilters
                      ? "No tasks match the selected filters."
                      : emptyTitle}
                  </p>
                  {hasFilters && (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="mt-2 cursor-pointer text-xs font-semibold text-[#2c3e82] hover:underline"
                    >
                      Clear filters
                    </button>
                  )}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {!loading && pageItems.length > PAGE_SIZE && (
        <div className="mt-3 flex flex-col items-center justify-between gap-3 text-xs text-slate-600 sm:flex-row">
          <span>
            Showing {(currentPage - 1) * PAGE_SIZE + 1}–
            {Math.min(currentPage * PAGE_SIZE, pageItems.length)} of{" "}
            {pageItems.length}
            {groupByEmployee ? " employees" : ""}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage(currentPage - 1)}
              disabled={currentPage === 1}
              className={pagerButtonClass}
            >
              Previous
            </button>
            <span className="px-2">
              Page {currentPage} of {totalPages}
            </span>
            <button
              type="button"
              onClick={() => setPage(currentPage + 1)}
              disabled={currentPage === totalPages}
              className={pagerButtonClass}
            >
              Next
            </button>
          </div>
        </div>
      )}

      {editing && (
        <TaskFormDialog
          task={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={handleSaved}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title="Delete task?"
          message={`"${deleting.TaskName}" will be removed from every task list.`}
          confirmLabel="Delete"
          busyLabel="Deleting..."
          tone="danger"
          busy={deleteBusy}
          onConfirm={handleDelete}
          onCancel={() => setDeleting(null)}
        />
      )}
    </TaskWorkbookFrame>
  );
}
