import React, { useState, useEffect, useMemo } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  getCfoApprovalWindow,
  getCurrentFiscalQuarterValue,
  getManagerHodApprovalWindow,
  getReviewQuarterValue,
  getFiscalQuarterOptions,
  formatFiscalQuarterLabel,
  formatQuarterLabel,
} from "../../utils/fiscalQuarter";
import useAuth from "../../hooks/useAuth";
import CompletionRequests from "../../components/GoalCompletion/CompletionRequests";
import CfoRemarkEditor from "../../components/CfoRemarks/CfoRemarkEditor";
import { formatDisplayDate } from "../../utils/dateTime";
import { getGoalDisplayStatus, getGoalStatusLabelOf } from "../../utils/goalStatus";
import { getRoleLabel } from "../../utils/roleLabel";
import { getGoalReviewActions } from "../../utils/goalReviewActions";
import api from "../../services/api";
import { authFetch, getCurrentUserId } from "../../utils/authSession";

const MAX_GOALS_PER_QUARTER = 10;

// One colour per goal status, so the stage is readable at a glance:
// waiting for a decision (amber/sky/violet), approved and in progress
// (blue), completion stages (cyan/green), rejected (red).
const STATUS_BADGE_CLASSES = {
  Submitted: "bg-amber-100 text-amber-800",
  "Manager Approved": "bg-sky-100 text-sky-800",
  "HOD Approved": "bg-sky-100 text-sky-800",
  "Reviewed By HOD": "bg-sky-100 text-sky-800",
  "Business Head Approved": "bg-violet-100 text-violet-800",
  "Review By Business Head": "bg-violet-100 text-violet-800",
  Approved: "bg-blue-100 text-blue-800",
  Running: "bg-blue-100 text-blue-800",
  "Completion Submitted": "bg-cyan-100 text-cyan-800",
  Completed: "bg-emerald-100 text-emerald-800",
  Postpone: "bg-orange-100 text-orange-800",
  Rejected: "bg-red-100 text-red-800",
  "Completion Rejected": "bg-rose-100 text-rose-800",
  Cancelled: "bg-gray-200 text-gray-700",
};
const DEFAULT_STATUS_BADGE_CLASS = "bg-gray-100 text-gray-800";
// The quarter whose goals are being added and approved now: the user's goal
// list opens filtered to it.
const REVIEW_QUARTER = getReviewQuarterValue();
const QUARTER_OPTIONS = (() => {
  const options = getFiscalQuarterOptions();
  return options.some((option) => option.value === REVIEW_QUARTER)
    ? options
    : [...options, { value: REVIEW_QUARTER, label: formatFiscalQuarterLabel(REVIEW_QUARTER) }];
})();
// URL value for "All Quarters" (no ?quarter= means the review quarter).
const ALL_QUARTERS_PARAM = "all";

// The reviewer's people as one flat list (no tree): the server sends
// everyone in their tree with PendingGoals (goals waiting for the logged-in
// user's approval: Manager/HOD approved ones for the CFO, Submitted ones of
// direct reports for a Manager/HOD), most pending first. Search by
// name/designation and narrow to pending only.
const ReviewUserList = ({ users, loading, onViewGoals, isCfo }) => {
  const [search, setSearch] = useState("");
  const [pendingOnly, setPendingOnly] = useState(false);
  const approvalWindow = isCfo
    ? getCfoApprovalWindow()
    : getManagerHodApprovalWindow();
  const windowRule = isCfo
    ? "from day 1 to the end of the last month of each quarter"
    : "from day 1 to day 15 of the last month of each quarter";

  const pendingUserCount = users.filter((u) => u.PendingGoals > 0).length;
  const visibleUsers = useMemo(() => {
    const term = search.trim().toLowerCase();
    return users.filter((u) => {
      if (pendingOnly && !(u.PendingGoals > 0)) return false;
      if (!term) return true;
      return [u.FirstName, u.LastName, `${u.FirstName} ${u.LastName}`, u.Designation]
        .some((value) => String(value || "").toLowerCase().includes(term));
    });
  }, [users, search, pendingOnly]);

  return (
    <>
      <div
        className={`mb-4 rounded-lg border p-4 text-sm font-medium ${
          approvalWindow.isOpen
            ? "border-emerald-200 bg-emerald-50 text-emerald-900"
            : "border-amber-200 bg-amber-50 text-amber-900"
        }`}
        role="status"
      >
        {approvalWindow.isOpen
          ? "Your approvals are open through "
          : `Your approvals are open only ${windowRule}. This quarter's window is `}
        {formatDisplayDate(approvalWindow.startDate)} through{" "}
        {formatDisplayDate(approvalWindow.endDate)}.
      </div>

      <div className="flex flex-wrap items-center gap-4 mb-4">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search employee or designation"
          className="w-full sm:w-80 border border-gray-200 rounded-lg bg-white px-3 py-2 text-sm text-gray-700 focus:outline-none focus:ring-2 focus:ring-indigo-500"
        />
        <label className="inline-flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
          <input
            type="checkbox"
            checked={pendingOnly}
            onChange={(e) => setPendingOnly(e.target.checked)}
            className="h-4 w-4 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
          />
          Pending for approval
          <span className="text-gray-400">({pendingUserCount} employees)</span>
        </label>
      </div>

      <div className="bg-white shadow rounded-lg overflow-hidden mb-6">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-gray-200">
            <thead className="bg-gray-50">
              <tr>
                <th className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase whitespace-nowrap">
                  User Name
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase whitespace-nowrap">
                  Post / Role
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase whitespace-nowrap">
                  Reporting Manager
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase whitespace-nowrap">
                  Submitted Goals
                </th>
                <th className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase whitespace-nowrap">
                  Pending Your Approval
                </th>
                <th className="px-6 py-3 text-right text-xs font-semibold text-gray-500 uppercase whitespace-nowrap">
                  Action
                </th>
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-gray-200">
              {loading ? (
                <tr>
                  <td colSpan="6" className="px-6 py-12 text-center text-sm text-gray-500">
                    Loading employees...
                  </td>
                </tr>
              ) : visibleUsers.length > 0 ? (
                visibleUsers.map((user) => {
                  const name = `${user.FirstName} ${user.LastName}`;
                  return (
                    <tr
                      key={user.UserID}
                      onClick={() => onViewGoals(user.UserID, name)}
                      className={`cursor-pointer transition ${
                        user.PendingGoals > 0 ? "bg-amber-50/40 hover:bg-amber-50" : "hover:bg-gray-50"
                      }`}
                    >
                      <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900">
                        {name}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                        {user.Designation || getRoleLabel(user.Role)}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                        {user.ReportingManagerName || "-"}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-600">
                        <span className="px-2.5 py-1 bg-indigo-50 text-indigo-700 rounded-full text-xs font-semibold">
                          {user.TotalGoals} Submitted
                        </span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm">
                        {user.PendingGoals > 0 ? (
                          <span className="px-2.5 py-1 bg-amber-100 text-amber-800 rounded-full text-xs font-semibold">
                            {user.PendingGoals} Pending
                          </span>
                        ) : (
                          <span className="text-gray-400">-</span>
                        )}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onViewGoals(user.UserID, name);
                          }}
                          className="text-indigo-600 hover:text-indigo-900 font-semibold bg-indigo-50 px-3 py-1.5 rounded-md transition hover:bg-indigo-100 cursor-pointer"
                        >
                          View Goals
                        </button>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan="6" className="px-6 py-12 text-center text-sm text-gray-500">
                    {users.length === 0
                      ? "No employees found under you."
                      : pendingOnly
                        ? "No employees with goals pending your approval."
                        : "No employees match your search."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
};

// Logged-in user's id from the in-memory access token (same as Final Evaluation).
const getLoggedInUserId = () => getCurrentUserId();

const TeamManagement = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const loggedInUserId = getLoggedInUserId();
  const role = String(user?.Role || user?.role || "").toUpperCase();
  const [users, setUsers] = useState([]);
  // The user whose goals are open is kept in the URL (?userId=&name=), so
  // "Back to Goals" on a goal page returns to that user's goals, not the list.
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedUserId = searchParams.get("userId");
  const selectedUser = useMemo(
    () =>
      selectedUserId
        ? { id: selectedUserId, name: searchParams.get("name") || "" }
        : null,
    [selectedUserId, searchParams],
  );
  // Quarter filter for the user's goals ("" = all), also kept in the URL.
  // Opening a user starts on the review quarter (no ?quarter= in the URL);
  // "All Quarters" is kept as ?quarter=all.
  const quarterParam = searchParams.get("quarter");
  const quarterFilter =
    quarterParam === ALL_QUARTERS_PARAM ? "" : quarterParam || REVIEW_QUARTER;

  const setQuarterFilter = (value) => {
    const next = new URLSearchParams(searchParams);
    next.set("quarter", value || ALL_QUARTERS_PARAM);
    setSearchParams(next, { replace: true });
  };
  const [goals, setGoals] = useState([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const filteredGoals = useMemo(
    () =>
      quarterFilter
        ? goals.filter((goal) => goal.Quarter === quarterFilter)
        : goals,
    [goals, quarterFilter],
  );

  // Allocation of the filtered quarter, or the current one when showing all.
  const quarterGoalSummary = useMemo(() => {
    const quarter = quarterFilter || getCurrentFiscalQuarterValue();
    const activeQuarterGoals = goals.filter(
      (goal) =>
        goal.Quarter === quarter &&
        !["Rejected", "Cancelled"].includes(goal.GoalStatus),
    );
    const allocatedHundredths = activeQuarterGoals.reduce((total, goal) => {
      const weightage = Number(goal.Weightage);
      return (
        total + (Number.isFinite(weightage) ? Math.round(weightage * 100) : 0)
      );
    }, 0);

    return {
      quarter,
      goalCount: activeQuarterGoals.length,
      allocatedPercentage: allocatedHundredths / 100,
      remainingPercentage: Math.max(0, 10000 - allocatedHundredths) / 100,
    };
  }, [goals, quarterFilter]);

  useEffect(() => {
    fetchTeamUsers();
  }, []);

  const fetchTeamUsers = async () => {
    try {
      setLoading(true);
      const response = await authFetch(
        `${import.meta.env.VITE_API_URL}/teams/members`,
        {
          headers: {
            "Content-Type": "application/json",
          },
        },
      );

      const contentType = response.headers.get("content-type");
      if (!contentType || !contentType.includes("application/json")) {
        throw new Error(
          "Server returned non-JSON response (HTML page). Check backend route or URL.",
        );
      }

      const result = await response.json();
      if (result.success) {
        setUsers(result.data);
      } else {
        setErrorMsg(result.message || "Failed to fetch team members");
      }
    } catch (error) {
      console.error("Error fetching team users:", error);
      setErrorMsg(error.message);
    } finally {
      setLoading(false);
    }
  };

  const handleViewGoals = (userId, userName) => {
    setSearchParams({ userId: String(userId), name: userName });
  };

  const fetchUserGoals = async (userId) => {
    setGoals([]);
    setLoading(true);
    try {
      const response = await authFetch(
        `${import.meta.env.VITE_API_URL}/teams/user-goals/${userId}`,
        {
          headers: {
            "Content-Type": "application/json",
          },
        },
      );

      const contentType = response.headers.get("content-type");
      if (!contentType || !contentType.includes("application/json")) {
        throw new Error("Server returned non-JSON response for user goals.");
      }

      const result = await response.json();

      if (result.success) {
        setGoals(result.data);
      } else {
        setGoals([]);
      }
    } catch (error) {
      console.error("Error fetching user goals:", error);
    } finally {
      setLoading(false);
    }
  };

  // Approve / Reject from the list: same call as the goal page.
  const [actionGoalId, setActionGoalId] = useState(null);
  const handleGoalAction = async (goal, newStatus, verb) => {
    if (!window.confirm(`Are you sure you want to ${verb} "${goal.GoalTitle}"?`)) return;
    try {
      setActionGoalId(goal.GoalID);
      const response = await api.put(`/goals/status/${goal.GoalID}`, {
        goalStatus: newStatus,
      });
      if (response.data.success) {
        await fetchUserGoals(selectedUserId);
      } else {
        alert(response.data.message || "Failed to update status.");
      }
    } catch (error) {
      alert(error.response?.data?.message || "Server error while updating status.");
    } finally {
      setActionGoalId(null);
    }
  };

  // Load the goals of the user in the URL (also when coming back to it).
  useEffect(() => {
    if (selectedUserId) fetchUserGoals(selectedUserId);
  }, [selectedUserId]);

  return (
    <div className="p-6">
      <div className="flex justify-between items-center mb-6">
        <h2 className="text-2xl font-bold text-gray-800">
          Goal Review & approval
        </h2>
      </div>

      {errorMsg && (
        <div className="mb-4 p-4 bg-red-100 text-red-700 rounded-md text-sm">
          {errorMsg}
        </div>
      )}

      {/* /teams/members returns everyone below the logged-in user (empty
          when they have no reports). The CFO always sees completion
          requests: they approve them for users with no Reporting Manager. */}
      {!selectedUser && (role === "BUSINESSHEAD" || users.length > 0) && (
        <CompletionRequests />
      )}

      {!selectedUser ? (
        <ReviewUserList
          users={users}
          loading={loading}
          onViewGoals={handleViewGoals}
          isCfo={role === "BUSINESSHEAD"}
        />
      ) : (
        <div>
          <div className="flex justify-between items-center mb-4">
            <h3 className="text-lg font-semibold text-gray-700">
              Goals for:{" "}
              <span className="text-indigo-600">{selectedUser.name}</span>
              <span className="ml-2 text-xs font-normal text-gray-500">
                {formatQuarterLabel(quarterGoalSummary.quarter)}:{" "}
                {quarterGoalSummary.allocatedPercentage.toFixed(2)}% allocated,{" "}
                {quarterGoalSummary.remainingPercentage.toFixed(2)}% remaining ·{" "}
                {quarterGoalSummary.goalCount}/{MAX_GOALS_PER_QUARTER} goals
              </span>
            </h3>
            <div className="flex items-center gap-3">
              {/* Nobody can view their own Final Evaluation. */}
              {Number(selectedUser.id) !== Number(loggedInUserId) && (
                <Link
                  to={`/goals/final-evaluation/${selectedUser.id}`}
                  className="text-sm bg-indigo-50 text-indigo-700 px-3 py-1.5 rounded-md hover:bg-indigo-100 font-semibold transition"
                >
                  View Final Evaluation
                </Link>
              )}
              <button
                onClick={() => setSearchParams({})}
                className="text-sm bg-gray-200 text-gray-700 px-3 py-1.5 rounded-md hover:bg-gray-300 font-medium transition"
              >
                &larr; Back to Team List
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-3 mb-4">
            <div className="w-full sm:w-72">
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">
                Quarter
              </label>
              <select
                value={quarterFilter}
                onChange={(e) => setQuarterFilter(e.target.value)}
                className="w-full border border-gray-200 rounded-lg bg-white px-3 py-2 text-sm text-gray-700 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                <option value="">All Quarters</option>
                {QUARTER_OPTIONS.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            {quarterFilter && (
              <button
                onClick={() => setQuarterFilter("")}
                className="text-sm font-semibold text-gray-500 hover:text-gray-700 px-3 py-2"
              >
                Clear filter
              </button>
            )}
          </div>

          {/* The CFO's overall remark for the filtered quarter (the review
              quarter when showing all). */}
          {role === "BUSINESSHEAD" && (
            <CfoRemarkEditor
              key={`${selectedUser.id}-${quarterFilter || REVIEW_QUARTER}`}
              userId={selectedUser.id}
              quarter={quarterFilter || REVIEW_QUARTER}
            />
          )}

          <div className="bg-white shadow rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-gray-200">
                <thead className="bg-gray-50/75">
                  <tr>
                    <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider whitespace-nowrap">
                      Goal No / Description
                    </th>
                    <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider whitespace-nowrap">
                      Start Date
                    </th>
                    <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider whitespace-nowrap">
                      Due Date
                    </th>
                    <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider whitespace-nowrap">
                      Weightage
                    </th>
                    <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider whitespace-nowrap">
                      Priority
                    </th>
                    <th className="px-6 py-4 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider whitespace-nowrap">
                      Status
                    </th>
                    <th className="px-6 py-4 text-right text-xs font-semibold text-gray-500 uppercase tracking-wider whitespace-nowrap">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="bg-white divide-y divide-gray-200">
                  {loading ? (
                    <tr>
                      <td
                        colSpan="7"
                        className="px-6 py-12 text-center text-sm text-gray-500"
                      >
                        Loading goals...
                      </td>
                    </tr>
                  ) : filteredGoals.length > 0 ? (
                    filteredGoals.map((goal) => (
                      // Clicking a goal opens its page: description, joint
                      // accountability users, sub goals, and Approve / Reject.
                      <tr
                        key={goal.GoalID}
                        onClick={() => navigate(`/goals/view/${goal.GoalID}`)}
                        className="hover:bg-indigo-50/40 transition cursor-pointer"
                        title="Click to view goal details"
                      >
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="text-sm font-bold text-gray-900 hover:text-indigo-700">
                            #{goal.GoalNumber} - {goal.GoalTitle}
                          </div>
                          <div className="text-xs text-gray-400">
                            Created:{" "}
                            {goal.SubmittedDate || goal.CreatedDate
                              ? formatDisplayDate(goal.SubmittedDate || goal.CreatedDate)
                              : "N/A"}
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-700">
                          {goal.StartDate ? formatDisplayDate(goal.StartDate) : "N/A"}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-700">
                          {goal.Timeline ? formatDisplayDate(goal.Timeline) : "N/A"}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm font-semibold text-gray-700">
                          {goal.Weightage}%
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <span
                            className={`px-2.5 py-1 inline-flex text-xs leading-5 font-semibold rounded-full ${
                              goal.Priority === "High"
                                ? "bg-orange-100 text-orange-800"
                                : goal.Priority === "Medium"
                                  ? "bg-blue-100 text-blue-800"
                                  : "bg-gray-100 text-gray-800"
                            }`}
                          >
                            {goal.Priority}
                          </span>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <span
                            className={`px-2.5 py-1 inline-flex text-xs leading-5 font-semibold rounded-full ${
                              STATUS_BADGE_CLASSES[getGoalDisplayStatus(goal)] || DEFAULT_STATUS_BADGE_CLASS
                            }`}
                          >
                            {getGoalStatusLabelOf(goal)}
                          </span>
                        </td>
                        <td
                          className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium space-x-3"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {(() => {
                            const actions = getGoalReviewActions(goal, role);
                            const busy = actionGoalId === goal.GoalID;
                            // Edit / Approve / Reject available: no View link
                            // (clicking the row opens the goal anyway).
                            const showView = !(actions.canEdit && actions.canApproveReject);
                            return (
                              <>
                                {showView && (
                                  <Link
                                    to={`/goals/view/${goal.GoalID}`}
                                    className="text-indigo-600 hover:text-indigo-900 font-semibold"
                                  >
                                    View
                                  </Link>
                                )}
                                {actions.canEdit && (
                                  <Link
                                    to={`/goals/edit/${goal.GoalID}`}
                                    className="text-gray-700 hover:text-gray-900 font-semibold"
                                  >
                                    Edit
                                  </Link>
                                )}
                                {actions.canApproveReject && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() =>
                                        handleGoalAction(goal, actions.approveStatus, "approve")
                                      }
                                      className="text-emerald-600 hover:text-emerald-800 font-semibold disabled:opacity-50 cursor-pointer"
                                    >
                                      Approve
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() =>
                                        handleGoalAction(goal, "Rejected", "reject")
                                      }
                                      className="text-rose-600 hover:text-rose-800 font-semibold disabled:opacity-50 cursor-pointer"
                                    >
                                      Reject
                                    </button>
                                  </>
                                )}
                              </>
                            );
                          })()}
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td
                        colSpan="7"
                        className="px-6 py-12 text-center text-sm text-gray-500"
                      >
                        {quarterFilter
                          ? "No goals found for this user in the selected quarter."
                          : "No active goals found for this user."}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default TeamManagement;
