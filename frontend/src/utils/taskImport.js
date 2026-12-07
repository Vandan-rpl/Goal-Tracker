// Task Tracker Excel upload helpers (My Tasks and Assign Task), matching the
// backend's utils/taskImportParser.js.

const NBSP = new RegExp(String.fromCharCode(160), "g");

// Task Name / project name match key: trimmed, repeated spaces as one, case
// ignored.
export const taskMatchKey = (value) =>
  String(value ?? "")
    .replace(NBSP, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

// A project from `projects` ([{ ProjectID, ProjectName }]) by name, or null.
export const findProjectByName = (projects, name) => {
  const key = taskMatchKey(name);
  if (!key || !Array.isArray(projects)) return null;
  return projects.find((project) => taskMatchKey(project.ProjectName) === key) || null;
};

// Statuses a new task can start in (not Completed).
export const NEW_TASK_STATUSES = ["Not Started", "Started", "In Progress"];

// Cell highlight for a value that needs fixing.
export const invalidCellClass = "bg-red-50 shadow-[inset_0_0_0_1px_#e5a3a2]";
