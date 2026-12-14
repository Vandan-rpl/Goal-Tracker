import { TASKS_DASHBOARD_PATH } from "./tasksMenu";
import { IDEAS_DASHBOARD_PATH } from "./ideasMenu";

// Goal Tracker is only for grade 303 and above (Admin always). The backend
// decides at login (hasGoalAccess / hasTaskAccess) and checks again on every
// goal and task API.
// A session saved before a flag existed has no value: it is treated as
// allowed until the next login (the backend still refuses the data).
export const hasGoalAccess = (user) => user?.hasGoalAccess !== false;
export const hasTaskAccess = (user) => user?.hasTaskAccess !== false;

// Below the grade but a joint user on someone else's goal: the Goal Tracker
// shows only the Joint Goals pages (list and goal view).
export const hasJointGoalsOnly = (user) =>
  !hasGoalAccess(user) && user?.hasJointGoals === true;

// The pages a joint-only user may open.
export const JOINT_GOALS_PATH = "/goals/joint";
export const isJointGoalsPath = (pathname = "") =>
  pathname === JOINT_GOALS_PATH || pathname.startsWith("/goals/view/");

// Where users without the Goal Tracker land instead of /dashboard: the Task
// Tracker if they have it, otherwise Innovation Ideas (open to everyone).
export const getNoGoalAccessHome = (user) =>
  hasTaskAccess(user) ? TASKS_DASHBOARD_PATH : IDEAS_DASHBOARD_PATH;

// Where users without the Task Tracker land instead of /tasks.
export const getNoTaskAccessHome = (user) =>
  hasGoalAccess(user) ? "/dashboard" : IDEAS_DASHBOARD_PATH;
