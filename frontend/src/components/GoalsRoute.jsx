import { Navigate, Outlet } from "react-router-dom";
import useAuth from "../hooks/useAuth";
import { getNoGoalAccessHome, hasGoalAccess, hasJointGoalsOnly } from "../utils/goalAccess";

/**
 * Guards every Goal Tracker page. Users below grade 303 are sent to the
 * Task Tracker, or to Innovation Ideas when they don't have that either
 * (the backend returns 403 for goal data anyway).
 * allowJointOnly: the Joint Goals pages, also open to users below the grade
 * who are joint users on someone's goal.
 */
const GoalsRoute = ({ allowJointOnly = false }) => {
  const { user } = useAuth();

  if (!hasGoalAccess(user) && !(allowJointOnly && hasJointGoalsOnly(user))) {
    return <Navigate to={getNoGoalAccessHome(user)} replace />;
  }

  return <Outlet />;
};

export default GoalsRoute;
