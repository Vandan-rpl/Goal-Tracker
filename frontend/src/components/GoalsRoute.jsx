import { useEffect, useState } from "react";
import { Navigate, Outlet } from "react-router-dom";
import useAuth from "../hooks/useAuth";
import { getNoGoalAccessHome, hasGoalAccess, hasJointGoalsOnly } from "../utils/goalAccess";
import {
  hasLoadedGoalWindowOverrides,
  loadGoalWindowOverrides,
} from "../services/goalWindowService";

/**
 * Guards every Goal Tracker page. Users below grade 303 are sent to the
 * Task Tracker, or to Innovation Ideas when they don't have that either
 * (the backend returns 403 for goal data anyway).
 * allowJointOnly: the Joint Goals pages, also open to users below the grade
 * who are joint users on someone's goal.
 *
 * Also loads the Admin goal window overrides (Settings > Goal Windows)
 * before the first goal page renders, so the window checks those pages make
 * while rendering already include them.
 */
const GoalsRoute = ({ allowJointOnly = false }) => {
  const { user } = useAuth();
  const allowed = hasGoalAccess(user) || (allowJointOnly && hasJointGoalsOnly(user));
  const [windowsReady, setWindowsReady] = useState(hasLoadedGoalWindowOverrides);

  useEffect(() => {
    if (!allowed) return undefined;
    let alive = true;
    // Refreshes when the last load is over a minute old.
    loadGoalWindowOverrides().then(() => alive && setWindowsReady(true));
    return () => {
      alive = false;
    };
  }, [allowed]);

  if (!allowed) {
    return <Navigate to={getNoGoalAccessHome(user)} replace />;
  }

  if (!windowsReady) {
    return <div className="p-6 text-sm text-slate-500">Loading…</div>;
  }

  return <Outlet />;
};

export default GoalsRoute;
