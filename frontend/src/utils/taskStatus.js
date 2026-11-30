import { formatIdeaDate, formatIdeaDateTime, getTodayKey } from "./ideaStatus";

// Task Tracker values (same as the backend's taskConstants.js).
// Order = workflow order. "Completed" is the closed state; the rest are open.
export const TASK_STATUS = {
  NOT_STARTED: "Not Started",
  STARTED: "Started",
  IN_PROGRESS: "In Progress",
  COMPLETED: "Completed",
};
export const TASK_STATUSES = Object.values(TASK_STATUS);

export const isTaskCompleted = (task) => task?.Status === TASK_STATUS.COMPLETED;
export const TASK_PRIORITIES = ["Low", "Medium", "High"];

export const TASK_NAME_MAX = 500;
export const TASK_REMARKS_MAX = 2000;

// Self-added / Assigned filter (backend `source`).
export const TASK_SOURCES = [
  { value: "self", label: "Self-added" },
  { value: "assigned", label: "Assigned" },
];

// Who assigned a task: "CFO" for the Business Head, otherwise the assigner's
// name (a Reporting Manager, or a project creator), whatever their Role -
// same rule as the task emails (backend taskMailService).
export const getAssignerLabel = (task) =>
  String(task?.AssignedByRole || "").toLowerCase() === "businesshead"
    ? "CFO"
    : task?.AssignedByName || "Manager";

// The two remarks columns, kept separate: CFO's Remarks (the CFO only;
// "Assigned by CFO" by default on tasks the CFO assigns) and Manager's
// Remarks (whoever assigned the task, or a project's creator; "Assigned by
// Reporting Manager" by default on tasks a Reporting Manager assigns).
export const CFO_REMARKS_LABEL = "CFO's Remarks";
export const MANAGER_REMARKS_LABEL = "Manager's Remarks";

const STATUS_CLASSES = {
  "Not Started": "bg-gray-100 text-gray-700",
  Started: "bg-amber-100 text-amber-800",
  "In Progress": "bg-blue-100 text-blue-800",
  Completed: "bg-emerald-100 text-emerald-800",
};

const PRIORITY_CLASSES = {
  Low: "bg-slate-100 text-slate-700",
  Medium: "bg-amber-100 text-amber-800",
  High: "bg-red-100 text-red-800",
};

export const getTaskStatusClasses = (status) => STATUS_CLASSES[status] || STATUS_CLASSES["Not Started"];

export const getTaskPriorityClasses = (priority) => PRIORITY_CLASSES[priority] || PRIORITY_CLASSES.Low;

// Dates are shown the same way as in the Ideas module (DD/MM/YYYY, server
// time as stored).
export const formatTaskDate = formatIdeaDate;
export const formatTaskDateTime = formatIdeaDateTime;
export { getTodayKey };

// Month sheets (Assign Task, My Tasks): "YYYY-MM-DD" -> "YYYY-MM".
export const getMonthKey = (dateKey) => dateKey.slice(0, 7);

// "YYYY-MM" -> "November 2026".
export const formatMonthLabel = (month) => {
  const [year, m] = month.split("-").map(Number);
  return new Date(year, m - 1, 1).toLocaleString("en-GB", { month: "long", year: "numeric" });
};

// "November 2026" or "October 2026 – November 2026".
export const formatMonthRangeLabel = (fromMonth, toMonth) =>
  fromMonth === toMonth
    ? formatMonthLabel(fromMonth)
    : `${formatMonthLabel(fromMonth)} – ${formatMonthLabel(toMonth)}`;
