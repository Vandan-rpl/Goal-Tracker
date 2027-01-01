import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import TaskWorkbookFrame, {
  taskSecondaryButtonClass,
  taskSheetScrollClass,
  taskFilterControlClass,
  taskFilterLabelClass,
} from "../../components/TaskWorkbookFrame/TaskWorkbookFrame";
import DateInput from "../../components/DateInput/DateInput";
import MonthInput from "../../components/MonthInput/MonthInput";
import TaskExcelPanel from "../../components/TaskExcelPanel/TaskExcelPanel";
import {
  assignTasks,
  getAssignableEmployees,
  getAssignedByMonth,
  getEmployeeProjects,
  getTaskApiError,
} from "../../services/taskService";
import {
  TASK_NAME_MAX,
  TASK_PRIORITIES,
  formatMonthRangeLabel,
  getMonthKey,
  getTaskStatusClasses,
  getTodayKey,
} from "../../utils/taskStatus";
import { worksheetControlClass, worksheetLineRemoveClass } from "../../utils/goalWorksheet";
import { formatDisplayDate } from "../../utils/dateTime";
import useTasksAccess from "../../hooks/useTasksAccess";
import useFrozenColumns, { FROZEN_COLUMNS, frozenCellClass, frozenHeadClass } from "../../hooks/useFrozenColumns";
import { NEW_TASK_STATUSES, findProjectByName, invalidCellClass, taskMatchKey } from "../../utils/taskImport";

// Same grid look as the task sheet (components/TaskSheet).
const COLUMNS = ["Sr.No.", "Employee", "Project", "Task Name", "Priority", "Created Date", "Due Date", "Status", ""];
const headClass =
  "sticky top-0 z-4 h-10.5 border-r border-b border-[#cbd4e2] bg-[#dce5f2] px-2.5 py-2 text-left text-[11px] font-bold leading-[1.35] text-[#30415f] align-middle whitespace-nowrap last:border-r-0";
const cellClass = "p-0 border-r border-b border-[#d5dce5] last:border-r-0 align-top";
const cellInputClass = `${worksheetControlClass} disabled:text-slate-500`;
const readOnlyClass = "px-2.5 py-3 text-xs text-[#202522]";

const INITIAL_ROWS = 5;

let rowCounter = 0;
// imported: the row came from an Excel upload (its problems show at once);
// issues: why an Excel value could not be used (shown while that cell is
// empty); excelProject: the Excel's project name, kept until the user
// changes the Project cell so it can be matched again if the Employee is
// changed. If the employee is not a member, Project is left blank (with a
// note), which does not block Submit.
const newRow = (values = {}) => ({
  key: `row-${(rowCounter += 1)}`,
  employeeId: "",
  projectId: "",
  taskName: "",
  priority: "Medium",
  dueDate: "",
  status: "Not Started",
  imported: false,
  issues: {},
  excelProject: "",
  ...values,
});
const freshRows = () => Array.from({ length: INITIAL_ROWS }, () => newRow());

const isBlank = (row) => !row.imported && !row.employeeId && !row.taskName.trim() && !row.dueDate;

/**
 * Problems of a row, by cell ({ employee, project, taskName, priority,
 * dueDate, status }); empty = OK. Same rules as before (Employee, Task Name
 * and Due Date required, Due Date not in the past), plus the cells an Excel
 * upload can leave unusable. `projects` = the employee's projects (null
 * while loading).
 */
const rowFieldErrors = (row, today, projects) => {
  const errors = {};
  if (!row.employeeId) errors.employee = row.issues.employee || "Employee is required.";
  // An Excel project that is not one of the employee's projects is simply
  // left blank (see the note in the Project cell); only wait while their
  // projects are still loading.
  if (row.excelProject && !row.projectId && row.employeeId && !Array.isArray(projects)) {
    errors.project = "Checking the employee's projects...";
  }
  const name = row.taskName.trim();
  if (!name) errors.taskName = "Task Name is required.";
  else if (name.length > TASK_NAME_MAX) errors.taskName = `Task Name cannot exceed ${TASK_NAME_MAX} characters.`;
  if (!row.priority) errors.priority = row.issues.priority || "Priority is required.";
  if (!row.dueDate) errors.dueDate = row.issues.dueDate || "Due Date is required.";
  else if (row.dueDate < today) errors.dueDate = "Due Date cannot be in the past.";
  if (!row.status) errors.status = row.issues.status || "Status is required.";
  return errors;
};

/**
 * Business Head (any employee) or Reporting Manager (their direct reports;
 * the backend sends only those in the dropdown and checks it again on
 * Submit): assign tasks to several employees at once. The sheet is
 * a range of months (From / To month filters, default this month): tasks
 * already assigned in it are listed read-only first, numbered in the order
 * they were assigned; when the range reaches the current month blank rows
 * follow them. One
 * employee per row; Project (optional) lists the projects that employee
 * is a member of, making it a task in that project. "+ Add row" adds a row and the single Submit at the
 * bottom assigns every filled row (all or none) and emails each employee.
 * After Submit the new tasks join the list and numbering continues. Rows
 * left completely blank are skipped. To change tasks: All Tasks.
 */
const AssignTask = () => {
  const { isBusinessHead } = useTasksAccess();
  const [employees, setEmployees] = useState([]);
  const [employeesLoading, setEmployeesLoading] = useState(true);
  const [rows, setRows] = useState(freshRows);
  // Rows checked by Submit: their problems are shown (an uploaded row's
  // always are) until fixed.
  const [checkedKeys, setCheckedKeys] = useState(() => new Set());
  const [error, setError] = useState(null); // { message, details }
  const [success, setSuccess] = useState(null); // { message, warning }
  const [saving, setSaving] = useState(false);

  const today = getTodayKey();
  const currentMonth = getMonthKey(today);
  const [fromMonth, setFromMonth] = useState(currentMonth);
  const [toMonth, setToMonth] = useState(currentMonth);
  // New tasks are always assigned today, so blank rows show only when the
  // range ends in the current month.
  const isCurrentMonth = toMonth === currentMonth;
  const range = `${fromMonth}..${toMonth}`;
  const rangeLabel = formatMonthRangeLabel(fromMonth, toMonth);

  // Tasks already assigned in the selected months; loading while that differs.
  const [saved, setSaved] = useState({ range: null, tasks: [] });
  const [reloadKey, setReloadKey] = useState(0);
  const reloadSaved = useCallback(() => setReloadKey((key) => key + 1), []);
  const savedLoading = saved.range !== range;
  const savedTasks = savedLoading ? [] : saved.tasks;

  useEffect(() => {
    let ignore = false;
    getAssignedByMonth(fromMonth, toMonth)
      .then((list) => {
        if (!ignore) setSaved({ range, tasks: list || [] });
      })
      .catch((err) => {
        if (ignore) return;
        setSaved({ range, tasks: [] });
        setError({ message: getTaskApiError(err, "Failed to load assigned tasks.").message, details: [] });
      });
    return () => {
      ignore = true;
    };
  }, [fromMonth, toMonth, range, reloadKey]);

  useEffect(() => {
    let ignore = false;
    getAssignableEmployees()
      .then((list) => {
        if (!ignore) setEmployees(list || []);
      })
      .catch((err) => {
        if (!ignore) setError({ message: getTaskApiError(err, "Failed to load employees.").message, details: [] });
      })
      .finally(() => {
        if (!ignore) setEmployeesLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, []);

  const employeeOptions = useMemo(
    () =>
      employees.map((emp) => ({
        value: String(emp.UserID),
        label: [emp.FullName, emp.EmployeeCode, emp.DepartmentName].filter(Boolean).join(" – "),
      })),
    [employees],
  );

  // Projects per employee (UserID -> list, or null while loading), fetched
  // the first time that employee is picked on any row.
  const [projectsByUser, setProjectsByUser] = useState({});
  // UserID -> promise of their project list (each employee fetched once).
  const projectRequests = useRef({});

  const loadProjects = (userId) => {
    if (!userId) return Promise.resolve([]);
    if (!projectRequests.current[userId]) {
      setProjectsByUser((current) => ({ ...current, [userId]: null }));
      projectRequests.current[userId] = getEmployeeProjects(userId)
        .then((list) => list || [])
        .catch((err) => {
          setError({ message: getTaskApiError(err, "Failed to load the employee's projects.").message, details: [] });
          return [];
        })
        .then((list) => {
          setProjectsByUser((current) => ({ ...current, [userId]: list }));
          return list;
        });
    }
    return projectRequests.current[userId];
  };

  const changeEmployee = (key, employeeId) => {
    // A project belongs to the previous employee; pick again.
    setRows((current) => current.map((row) => (row.key === key ? { ...row, employeeId, projectId: "" } : row)));
    setSuccess(null);
    // An uploaded row's Excel project is matched again for the new
    // employee once their projects are known; if they are not a member the
    // Project cell stays highlighted.
    loadProjects(employeeId).then((projects) => {
      setRows((current) =>
        current.map((row) => {
          if (row.key !== key || row.employeeId !== employeeId || !row.excelProject || row.projectId) return row;
          const project = findProjectByName(projects, row.excelProject);
          return project ? { ...row, projectId: String(project.ProjectID), excelProject: "" } : row;
        }),
      );
    });
  };

  const updateRow = (key, field, value) => {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, [field]: value } : row)));
    setSuccess(null);
  };

  // Picking a project (or none) settles an uploaded row's Excel project.
  const changeProject = (key, projectId) => {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, projectId, excelProject: "" } : row)));
    setSuccess(null);
  };

  // "+ Add row" sits below the sheet, always in view; it scrolls the sheet
  // to the new row at the end.
  const sheetBoxRef = useRef(null);
  useFrozenColumns(sheetBoxRef, "assign");
  const addRow = () => {
    flushSync(() => setRows((current) => [...current, newRow()]));
    const box = sheetBoxRef.current;
    box?.scrollTo({ top: box.scrollHeight, left: 0 });
  };

  const removeRow = (key) => {
    setRows((current) => (current.length > 1 ? current.filter((row) => row.key !== key) : current));
  };

  const filledRows = rows.filter((row) => !isBlank(row));

  const errorsOf = (row) => rowFieldErrors(row, today, row.employeeId ? projectsByUser[row.employeeId] : undefined);

  /**
   * Excel upload: each row becomes a new row below the rows already
   * filled in (blank rows move to the bottom); nothing is removed or saved.
   * Rows repeating a Task Name already on the page for the same employee
   * are skipped. The employees' projects are loaded first so each row's
   * project can be selected. Returns the summary for the upload box.
   */
  const importRows = async (excelRows) => {
    setError(null);
    setSuccess(null);
    // New rows exist only in the current month's sheet.
    if (!isCurrentMonth) {
      setFromMonth(currentMonth);
      setToMonth(currentMonth);
    }

    const pageNames = new Set(
      rows
        .filter((row) => row.employeeId && row.taskName.trim())
        .map((row) => `${row.employeeId}|${taskMatchKey(row.taskName)}`),
    );
    const skipped = [];
    const kept = excelRows.filter((excelRow) => {
      if (!excelRow.employeeId || !taskMatchKey(excelRow.taskName)) return true;
      if (pageNames.has(`${excelRow.employeeId}|${taskMatchKey(excelRow.taskName)}`)) {
        skipped.push({ rowNumber: excelRow.rowNumber, reason: "same task is already on the page for this employee" });
        return false;
      }
      return true;
    });

    const employeeIds = [...new Set(kept.map((excelRow) => excelRow.employeeId).filter(Boolean))];
    const projectLists = Object.fromEntries(
      await Promise.all(employeeIds.map(async (userId) => [userId, await loadProjects(userId)])),
    );

    const imported = kept.map((excelRow) => {
      const project = excelRow.employeeId ? findProjectByName(projectLists[excelRow.employeeId], excelRow.project) : null;
      return newRow({
        employeeId: excelRow.employeeId || "",
        projectId: project ? String(project.ProjectID) : "",
        excelProject: project ? "" : excelRow.project || "",
        taskName: excelRow.taskName || "",
        priority: excelRow.priority || "",
        dueDate: excelRow.dueDate || "",
        status: excelRow.status || "",
        imported: true,
        issues: excelRow.issues || {},
      });
    });

    setRows((current) => [
      ...current.filter((row) => !isBlank(row)),
      ...imported,
      ...current.filter((row) => isBlank(row)),
    ]);

    const problems = imported.filter(
      (row) => Object.keys(rowFieldErrors(row, today, row.employeeId ? projectLists[row.employeeId] : undefined)).length > 0,
    ).length;
    return { loaded: imported.length, skipped, problems };
  };

  const handleSubmit = async () => {
    setError(null);
    setSuccess(null);

    if (filledRows.length === 0) {
      setError({ message: "Fill in at least one row to assign.", details: [] });
      return;
    }

    setCheckedKeys((current) => new Set([...current, ...filledRows.map((row) => row.key)]));
    if (filledRows.some((row) => Object.keys(errorsOf(row)).length > 0)) {
      setError({ message: "Please fix the highlighted rows.", details: [] });
      return;
    }

    setSaving(true);
    try {
      const result = await assignTasks(
        filledRows.map((row) => ({
          employeeId: Number(row.employeeId),
          projectId: row.projectId ? Number(row.projectId) : null,
          taskName: row.taskName.trim(),
          priority: row.priority,
          dueDate: row.dueDate,
          status: row.status || "Not Started",
        })),
      );
      const people = new Set(filledRows.map((row) => row.employeeId)).size;
      setSuccess({
        message: `${result.assignedCount} task(s) assigned to ${people} employee(s). ${result.mailSent ? "The employees have been emailed." : ""}`.trim(),
        warning: result.mailWarning,
      });
      setRows(freshRows());
      setCheckedKeys(new Set());
      reloadSaved();
    } catch (err) {
      const apiError = getTaskApiError(err, "Failed to assign tasks.");
      // Backend row numbers count only the filled rows; map them back to the sheet's Sr.No.
      const serialOf = filledRows.map((row) => savedTasks.length + rows.indexOf(row) + 1);
      const details = apiError.details.map((detail) =>
        detail.replace(/^Row (\d+):/, (match, n) => `Row ${serialOf[Number(n) - 1] ?? n}:`),
      );
      setError({ message: apiError.message, details });
    } finally {
      setSaving(false);
    }
  };

  return (
    <TaskWorkbookFrame
      fillHeight
      barSubtitle="Assign tasks"
      // badge="CFO"
      title="Assign Task"
      description={`Pick ${isBusinessHead ? "an employee" : "one of your direct reports"} on each row and type the task. Use + Add row for more, then press Submit once to assign them all. Each employee is emailed.`}
      filters={
        <>
          <div>
            <label htmlFor="assign-from-month" className={taskFilterLabelClass}>From Month</label>
            <MonthInput
              id="assign-from-month"
              value={fromMonth}
              max={currentMonth}
              onChange={(value) => {
                const next = value > currentMonth ? currentMonth : value;
                setFromMonth(next);
                // Keep the range valid: a later From moves To with it.
                if (next > toMonth) setToMonth(next);
                setSuccess(null);
              }}
              className={taskFilterControlClass}
            />
          </div>
          <div>
            <label htmlFor="assign-to-month" className={taskFilterLabelClass}>To Month</label>
            <MonthInput
              id="assign-to-month"
              value={toMonth}
              max={currentMonth}
              onChange={(value) => {
                const next = value > currentMonth ? currentMonth : value;
                setToMonth(next);
                // An earlier To moves From with it.
                if (next < fromMonth) setFromMonth(next);
                setSuccess(null);
              }}
              className={taskFilterControlClass}
            />
          </div>
        </>
      }
      footer={`Tasks assigned in the selected months are listed first. New tasks can be added only when the range ends in the current month; Upload Excel fills rows from a file (nothing is saved until Submit). Rows left completely blank are skipped. Status sets the task's starting status (blank = Not Started); after that, Status and User's Remarks are updated by the employee. Assigned tasks cannot be edited; add remarks or delete them in ${isBusinessHead ? "All Tasks" : "Team Tasks"}.`}
    >
      {error && (
        <div className="mb-4 border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-700" role="alert">
          {error.message}
          {error.details.length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-xs font-normal">
              {error.details.map((detail) => <li key={detail}>{detail}</li>)}
            </ul>
          )}
        </div>
      )}
      {success && (
        <div className="mb-4 border border-green-200 bg-green-50 p-4 text-sm font-medium text-green-800" role="status">
          {success.message}
          {success.warning && <p className="mt-1 text-xs font-normal text-amber-800">{success.warning}</p>}
        </div>
      )}

      <TaskExcelPanel mode="assign" onRows={importRows} />

      <div ref={sheetBoxRef} className={taskSheetScrollClass}>
        <table className="min-w-full border-separate border-spacing-0 text-xs text-[#202522]">
          <thead>
            <tr>
              {COLUMNS.map((heading, i) => (
                <th key={heading || `col-${i}`} data-freeze={FROZEN_COLUMNS[heading]} className={`${headClass} ${frozenHeadClass(heading)} ${i === 0 ? "bg-[#e5eaf3] text-center" : ""}`}>{heading}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {savedLoading && (
              <tr>
                <td colSpan={COLUMNS.length} className="border-b border-[#d5dce5] px-4 py-3 text-center text-xs text-slate-500">
                  Loading tasks for {rangeLabel}...
                </td>
              </tr>
            )}
            {!savedLoading && savedTasks.length === 0 && !isCurrentMonth && (
              <tr>
                <td colSpan={COLUMNS.length} className="border-b border-[#d5dce5] px-4 py-6 text-center text-xs text-slate-500">
                  No tasks were assigned in {rangeLabel}.
                </td>
              </tr>
            )}
            {savedTasks.map((task, index) => (
              <tr key={task.TaskID} className="bg-[#fafbfd]">
                <td className={`${cellClass} ${frozenCellClass("sr")} w-14 bg-[#edf1f7] pt-3 text-center text-xs font-medium text-slate-600`}>{index + 1}</td>
                <td className={`${cellClass} w-60 min-w-[240px]`}>
                  <div className={readOnlyClass}>
                    {task.EmployeeName}
                    {task.EmployeeCode && <span className="text-slate-500"> – {task.EmployeeCode}</span>}
                  </div>
                </td>
                <td className={`${cellClass} w-45 min-w-[180px]`}>
                  <div className={`${readOnlyClass} ${task.ProjectName ? "" : "text-slate-400"}`}>
                    {task.ProjectName || "—"}
                  </div>
                </td>
                <td className={`${cellClass} ${frozenCellClass("task")} min-w-[260px] bg-inherit`}>
                  <div className={`${readOnlyClass} whitespace-pre-wrap break-words`}>{task.TaskName}</div>
                </td>
                <td className={`${cellClass} w-32 min-w-[110px]`}>
                  <div className={`${readOnlyClass} text-center`}>{task.Priority}</div>
                </td>
                <td className={`${cellClass} w-32 min-w-[110px]`}>
                  <div className={`${readOnlyClass} text-center`}>{formatDisplayDate(task.AssignedDate || task.CreatedDate)}</div>
                </td>
                <td className={`${cellClass} w-40 min-w-[150px]`}>
                  <div className={`${readOnlyClass} text-center`}>{formatDisplayDate(task.DueDate)}</div>
                </td>
                <td className={`${cellClass} min-w-[150px]`}>
                  <div className="flex flex-wrap items-center gap-1.5 px-2.5 py-2.5">
                    <span className={`px-1.5 py-0.5 text-[10px] font-semibold ${getTaskStatusClasses(task.Status)}`}>{task.Status}</span>
                    {task.IsOverdue && (
                      <span className="border border-red-200 bg-red-50 px-1.5 py-0.5 text-[10px] font-semibold text-[#b3403f]">Overdue</span>
                    )}
                  </div>
                </td>
                <td className={`${cellClass} w-10`} />
              </tr>
            ))}
            {isCurrentMonth && rows.map((row, index) => {
              const serial = savedTasks.length + index + 1;
              const showErrors = row.imported || checkedKeys.has(row.key);
              const fieldErrors = showErrors && !isBlank(row) ? errorsOf(row) : {};
              const message = Object.values(fieldErrors).join(" ");
              const cellError = (field) => (fieldErrors[field] ? invalidCellClass : "");
              return (
                <React.Fragment key={row.key}>
                  <tr className={message ? "bg-[#fffafa]" : "bg-white"}>
                    <td className={`${cellClass} ${frozenCellClass("sr")} w-14 bg-[#edf1f7] pt-3 text-center text-xs font-medium text-slate-600`}>{serial}</td>

                    <td className={`${cellClass} w-60 min-w-[240px] ${cellError("employee")}`}>
                      <select
                        value={row.employeeId}
                        onChange={(e) => changeEmployee(row.key, e.target.value)}
                        disabled={saving || employeesLoading}
                        aria-label={`Employee, row ${serial}`}
                        className={`${cellInputClass} cursor-pointer ${row.employeeId ? "" : "text-slate-400"}`}
                      >
                        <option value="">{employeesLoading ? "Loading employees..." : "Select employee..."}</option>
                        {employeeOptions.map((opt) => (
                          <option key={opt.value} value={opt.value} className="text-[#202522]">{opt.label}</option>
                        ))}
                      </select>
                    </td>

                    <td className={`${cellClass} w-45 min-w-[180px] ${cellError("project")}`}>
                      {(() => {
                        const projects = row.employeeId ? projectsByUser[row.employeeId] : undefined;
                        const loadingProjects = Boolean(row.employeeId) && projects === null;
                        const placeholder = !row.employeeId
                          ? "Select employee first"
                          : loadingProjects
                            ? "Loading projects..."
                            : projects?.length
                              ? "Select project (optional)"
                              : "Not in any project";
                        return (
                          <>
                          <select
                            value={row.projectId}
                            onChange={(e) => changeProject(row.key, e.target.value)}
                            disabled={saving || !row.employeeId || loadingProjects || !projects?.length}
                            aria-label={`Project, row ${serial}`}
                            className={`${cellInputClass} cursor-pointer disabled:cursor-not-allowed ${row.projectId ? "" : "text-slate-400"}`}
                          >
                            <option value="">{placeholder}</option>
                            {(projects || []).map((project) => (
                              <option key={project.ProjectID} value={String(project.ProjectID)} className="text-[#202522]">
                                {project.ProjectName}
                              </option>
                            ))}
                          </select>
                          {row.excelProject && !row.projectId && row.employeeId && Array.isArray(projects) && (
                            <div className="px-2.5 pb-1.5 text-[10px] leading-snug text-slate-500">
                              Excel project "{row.excelProject}" left blank: not one of this employee's projects.
                            </div>
                          )}
                          </>
                        );
                      })()}
                    </td>

                    <td className={`${cellClass} ${frozenCellClass("task")} min-w-[260px] ${cellError("taskName") || "bg-inherit"}`}>
                      <input
                        type="text"
                        value={row.taskName}
                        maxLength={TASK_NAME_MAX}
                        onChange={(e) => updateRow(row.key, "taskName", e.target.value)}
                        disabled={saving}
                        placeholder="Type a task..."
                        aria-label={`Task name, row ${serial}`}
                        className={cellInputClass}
                      />
                    </td>

                    <td className={`${cellClass} w-32 min-w-[110px] ${cellError("priority")}`}>
                      <select
                        value={row.priority}
                        onChange={(e) => updateRow(row.key, "priority", e.target.value)}
                        disabled={saving}
                        aria-label={`Priority, row ${serial}`}
                        className={`${cellInputClass} text-center cursor-pointer`}
                      >
                        {!row.priority && <option value="">Select...</option>}
                        {TASK_PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                      </select>
                    </td>

                    <td className={`${cellClass} w-32 min-w-[110px]`}>
                      <div className={`${readOnlyClass} text-center text-slate-500`}>{formatDisplayDate(today)}</div>
                    </td>

                    <td className={`${cellClass} w-40 min-w-[150px] ${cellError("dueDate")}`}>
                      <DateInput
                        value={row.dueDate}
                        min={today}
                        onChange={(e) => updateRow(row.key, "dueDate", e.target.value)}
                        disabled={saving}
                        aria-label={`Due date, row ${serial}`}
                        className={`${cellInputClass} text-center`}
                      />
                    </td>

                    <td className={`${cellClass} min-w-[150px] ${cellError("status")}`}>
                      <select
                        value={row.status}
                        onChange={(e) => updateRow(row.key, "status", e.target.value)}
                        disabled={saving}
                        aria-label={`Status, row ${serial}`}
                        className={`${cellInputClass} cursor-pointer`}
                      >
                        {!row.status && <option value="">Select...</option>}
                        {NEW_TASK_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                      </select>
                    </td>

                    <td className={`${cellClass} w-10`}>
                      {rows.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeRow(row.key)}
                          disabled={saving}
                          title="Remove row"
                          aria-label={`Remove row ${serial}`}
                          className={`${worksheetLineRemoveClass} h-[42px] w-full`}
                        >
                          ×
                        </button>
                      )}
                    </td>
                  </tr>
                  {message && (
                    <tr className="bg-red-50">
                      <td colSpan={COLUMNS.length} className="border-b border-[#d5dce5] px-4 py-1.5 text-[11px] font-medium text-[#b3403f]">
                        Row {serial}: {message}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-end gap-3">
        {isCurrentMonth && (
          <button type="button" onClick={addRow} disabled={saving} className={`${taskSecondaryButtonClass} mr-auto`}>
            + Add row
          </button>
        )}
        <span className="text-xs text-slate-500">
          {savedLoading ? "" : `${savedTasks.length} task(s) assigned in ${rangeLabel}`}
          {isCurrentMonth && ` · ${filledRows.length} ready to assign`}
        </span>
        {isCurrentMonth && (
        <button
          type="button"
          onClick={handleSubmit}
          disabled={saving || filledRows.length === 0}
          className="cursor-pointer bg-[#2c3e82] px-6 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {saving ? "Assigning..." : "Submit"}
        </button>
        )}
      </div>
    </TaskWorkbookFrame>
  );
};

export default AssignTask;
