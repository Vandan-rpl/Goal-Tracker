import React, { useEffect, useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { jwtDecode } from "jwt-decode";
import api from "../../services/api";
import GoalStatusStepper from "../../components/GoalStatusStepper/GoalStatusStepper";
import GoalHistory from "./Goalhistory";
import MarkCompleteButton from "../../components/GoalCompletion/MarkCompleteButton";
import LastSubGoalDialog from "../../components/GoalCompletion/LastSubGoalDialog";
import {
  canEditGoal as isGoalEditable,
} from "../../utils/goalEditability";
import {
  getCompletionRejectionRemark,
  getGoalStatusLabel,
  getGoalDisplayStatus,
  getGoalStatusLabelOf,
  formatGoalStartDate,
  isGoalActiveForOwner,
  isGoalAwaitingStart,
} from "../../utils/goalStatus";
import { REVIEWABLE_GOAL_STATUSES } from "../../utils/goalReviewWindow";
import {
  getCfoApprovalWindow,
  getManagerHodApprovalWindow,
} from "../../utils/fiscalQuarter";
import { formatDisplayDate } from "../../utils/dateTime";
import { formatJointTarget } from "../../utils/jointAccountability";

const jointStatusClass = (status) =>
  status === "Accepted"
    ? "bg-emerald-50 text-emerald-800 border-emerald-200"
    : status === "Declined"
      ? "bg-rose-50 text-rose-800 border-rose-200"
      : "bg-amber-50 text-amber-800 border-amber-200";

const ViewGoal = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const [goal, setGoal] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actionLoading, setActionLoading] = useState(false);
  const [jointActionLoading, setJointActionLoading] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  // Sub-goal currently being saved from the checklist
  const [updatingSubGoalId, setUpdatingSubGoalId] = useState(null);
  // Last pending sub-goal awaiting the "submit for completion" confirmation
  const [lastSubGoalToConfirm, setLastSubGoalToConfirm] = useState(null);
  const [submittingLastSubGoal, setSubmittingLastSubGoal] = useState(false);

  // User & Role parsing
  const user = JSON.parse(localStorage.getItem("user") || "{}");

  const rawRole =
    user.role ||
    user.Role ||
    user.userRole ||
    user.UserRole ||
    user.designation ||
    user.Designation ||
    "";

  const normalizedRole = String(rawRole)
    .toLowerCase()
    .trim()
    .replace(/_/g, " ")
    .replace(/\s+/g, " ");

  const approverRoles = [
    "hod",
    "cfo",
    "businesshead",
    "business head",
    "business_head",
    "manager",
  ];
  const isAuthorizedApprover = approverRoles.includes(normalizedRole);

  const getApprovalStatusForRole = () => {
    if (normalizedRole === "cfo") {
      return "Approved";
    }
    if (
      ["businesshead", "business head", "business_head"].includes(
        normalizedRole,
      )
    ) {
      // The API treats a Business Head decision as the final workflow
      // transition, including when the employee reports directly to them.
      // "Business Head Approved" is not an accepted target status there.
      return "Approved";
    }
    return normalizedRole === "manager" ? "Manager Approved" : "HOD Approved";
  };

  const approvalStatus = getApprovalStatusForRole();
  const canCfoApprove = ["cfo", "businesshead", "business head"].includes(
    normalizedRole,
  );
  const isManagerHodApprover = ["manager", "hod"].includes(normalizedRole);
  const approvalWindow = canCfoApprove
    ? getCfoApprovalWindow()
    : isManagerHodApprover
      ? getManagerHodApprovalWindow()
      : null;
  // Goals in a go-live quarter are not held to the approval window (the
  // server sets ApprovalWindowExempt and enforces the same rule).
  const isApprovalWindowExempt =
    Boolean(approvalWindow) && goal?.ApprovalWindowExempt === true;
  const isApprovalWindowOpen =
    approvalWindow?.isOpen === true || isApprovalWindowExempt;

  const reviewableStatuses = REVIEWABLE_GOAL_STATUSES;
  let loggedInUserId = null;
  try {
    const token = localStorage.getItem("token");
    if (token) {
      loggedInUserId = jwtDecode(token).userId;
    }
  } catch (e) {
    loggedInUserId = null;
  }

  const isGoalOwner =
    goal &&
    (goal.IsGoalOwner === true ||
      (goal.IsGoalOwner == null &&
        loggedInUserId != null &&
        Number(goal.UserID) === Number(loggedInUserId)));
  const canEditCurrentGoal = isGoalEditable(
    goal,
    isAuthorizedApprover && !isGoalOwner && isApprovalWindowOpen,
    normalizedRole,
  );
  const isJointParticipant = goal?.IsJointParticipant === true && !isGoalOwner;
  // The requester's joint rows; older responses carry only the one row.
  const jointAssignments =
    goal?.JointAssignments?.length > 0
      ? goal.JointAssignments
      : goal?.JointAccountabilityID
        ? [
            {
              JointAccountabilityID: goal.JointAccountabilityID,
              SubGoalNo: null,
              SubGoalTitle: null,
              Status: goal.JointStatus,
              ContributionNote: goal.ContributionNote,
            },
          ]
        : [];
  // A main-goal joint user keeps the original single-request banner.
  const isMainGoalJoint = jointAssignments.some(
    (assignment) => assignment.SubGoalNo == null && assignment.SubGoalID == null,
  );

  const canShowApproveReject =
    goal &&
    !isJointParticipant &&
    isApprovalWindowOpen &&
    ((canCfoApprove &&
      [
        "HOD Approved",
        "Manager Approved",
        "Reviewed By HOD",
        "Review By Business Head",
        "Business Head Approved",
      ].includes(goal.GoalStatus)) ||
      (goal.CanApproveOrReject === true && goal.GoalStatus === "Submitted"));

  const canShowCfoActions =
    !isJointParticipant &&
    canCfoApprove &&
    isApprovalWindowOpen &&
    [
      "HOD Approved",
      "Manager Approved",
      "Reviewed By HOD",
      "Review By Business Head",
      // "Business Head Approved",
    ].includes(goal?.GoalStatus);

  // Completion Submitted / Completed goals are read-only for the owner.
  const canWorkOnGoal = isGoalOwner && isGoalActiveForOwner(goal);

  useEffect(() => {
    fetchGoalDetails();
  }, [id]);

  const fetchGoalDetails = async () => {
    try {
      setLoading(true);
      const res = await api.get(`/goals/${id}`);
      if (res.data.success) {
        setGoal(res.data.data);
      }
    } catch (err) {
      console.error("Error loading goal details", err);
      setError("Failed to load goal details.");
    } finally {
      setLoading(false);
    }
  };

  const handleSubGoalToggle = async (subGoal) => {
    const nextStatus = subGoal.Status === "Completed" ? "Pending" : "Completed";
    const isLastPending =
      nextStatus === "Completed" &&
      (goal.SubGoals || []).every(
        (item) =>
          item.SubGoalID === subGoal.SubGoalID || item.Status === "Completed",
      );
    // Ticking the last step submits the goal, so confirm first. Nothing is
    // saved until the user chooses Submit.
    if (isLastPending) {
      setLastSubGoalToConfirm(subGoal);
      return;
    }

    try {
      setUpdatingSubGoalId(subGoal.SubGoalID);
      const response = await api.put(
        `/goals/${goal.GoalID}/subgoals/${subGoal.SubGoalID}/status`,
        { Status: nextStatus },
      );
      if (response.data.success) {
        setGoal((previous) => ({
          ...previous,
          SubGoals: (previous.SubGoals || []).map((item) =>
            item.SubGoalID === subGoal.SubGoalID
              ? { ...item, Status: nextStatus }
              : item,
          ),
        }));
      } else {
        alert(response.data.message || "Failed to update sub-goal.");
      }
    } catch (err) {
      // The backend decides what is "last"; if it disagrees with our view
      // (stale data), fall back to the confirmation flow.
      if (err.response?.data?.requiresCompletionSubmit) {
        setLastSubGoalToConfirm(subGoal);
        return;
      }
      alert(
        err.response?.data?.message || "Server error while updating sub-goal.",
      );
    } finally {
      setUpdatingSubGoalId(null);
    }
  };

  const handleSubmitLastSubGoal = async () => {
    if (!lastSubGoalToConfirm) return;
    try {
      setSubmittingLastSubGoal(true);
      const response = await api.post(
        `/goals/${goal.GoalID}/subgoals/${lastSubGoalToConfirm.SubGoalID}/complete-and-submit`,
      );
      if (response.data.success) {
        setLastSubGoalToConfirm(null);
        await fetchGoalDetails();
      } else {
        alert(response.data.message || "Failed to submit the goal for completion.");
      }
    } catch (err) {
      alert(
        err.response?.data?.message ||
          "Server error while submitting the goal for completion.",
      );
      setLastSubGoalToConfirm(null);
      await fetchGoalDetails();
    } finally {
      setSubmittingLastSubGoal(false);
    }
  };

  const handleGoalAction = async (newStatus) => {
    if (!isApprovalWindowOpen) {
      alert(
        canCfoApprove
          ? "CFO approvals are available only from day 1 to the end of the last month of each quarter."
          : "Manager/HOD approvals are available only on days 1-15 of the last month of each quarter.",
      );
      return;
    }

    try {
      setActionLoading(true);
      const response = await api.put(`/goals/status/${id}`, {
        goalStatus: newStatus,
      });
      if (response.data.success) {
        alert(`Goal successfully ${newStatus.toLowerCase()}!`);
        setGoal((prev) => ({ ...prev, GoalStatus: newStatus }));
      } else {
        alert(response.data.message || "Failed to update status.");
      }
    } catch (err) {
      console.error("Error updating goal status:", err);
      alert(
        err.response?.data?.message || "Server error while updating status.",
      );
    } finally {
      setActionLoading(false);
    }
  };

  // Accept / decline one of the requester's joint rows (main goal or a
  // sub-goal).
  const handleJointStatusUpdate = async (jointAccountabilityId, status) => {
    try {
      setJointActionLoading(true);
      await api.patch(
        `/goals/joint-accountability/${jointAccountabilityId}/status`,
        { status },
      );
      setGoal((previous) => ({
        ...previous,
        JointStatus:
          previous.JointAccountabilityID === jointAccountabilityId
            ? status
            : previous.JointStatus,
        JointAssignments: (previous.JointAssignments || []).map((assignment) =>
          assignment.JointAccountabilityID === jointAccountabilityId
            ? { ...assignment, Status: status }
            : assignment,
        ),
      }));
    } catch (err) {
      alert(err.response?.data?.message || "Unable to update your invitation.");
    } finally {
      setJointActionLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="flex-1 bg-slate-50/50 min-h-screen flex flex-col items-center justify-center text-slate-500 gap-3">
        <div className="w-9 h-9 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin"></div>
        <p className="text-sm font-medium animate-pulse">
          Loading goal details...
        </p>
      </div>
    );
  }

  if (error || !goal) {
    return (
      <div className="flex-1 bg-slate-50 min-h-screen p-8 flex flex-col justify-center items-center">
        <div className="bg-red-50/80 border border-red-200 text-red-700 p-6 rounded-2xl max-w-md w-full text-center shadow-xs mb-4">
          <svg
            className="w-10 h-10 mx-auto text-red-400 mb-2"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
            />
          </svg>
          <p className="font-semibold text-base">
            {error || "Goal not found."}
          </p>
        </div>
        <button
          onClick={() => navigate(-1)}
          className="inline-flex items-center gap-2 text-indigo-600 font-semibold hover:text-indigo-800 transition cursor-pointer text-sm"
        >
          &larr; Back to Goals
        </button>
      </div>
    );
  }

  const isApproved =
    goal.GoalStatus === "Approved" ||
    goal.GoalStatus === "HOD Approved" ||
    goal.GoalStatus === "Manager Approved" ||
    goal.GoalStatus === "Business Head Approved";

  const subGoals = (goal.SubGoals || []).filter((subGoal) =>
    String(subGoal.SubGoalTitle || "").trim(),
  );
  const completedSubGoalCount = subGoals.filter(
    (subGoal) => subGoal.Status === "Completed",
  ).length;
  // Mark Complete for any finally Approved, started goal, with or without
  // sub-goals (pending sub-goals keep their status), at any time including
  // after its End Date. Ticking the last sub-goal still submits it too.
  const canMarkComplete = canWorkOnGoal;
  const completionRejectionRemark = getCompletionRejectionRemark(goal);

  const getStatusBadgeStyle = (status) => {
    if (status === "Completed")
      return "bg-emerald-50 text-emerald-700 border-emerald-200/60";
    if (status === "Completion Submitted")
      return "bg-sky-50 text-sky-700 border-sky-200/60";
    if (status === "Completion Rejected")
      return "bg-rose-50 text-rose-700 border-rose-200/60";
    if (isApproved)
      return "bg-emerald-50 text-emerald-700 border-emerald-200/60";
    if (status === "Submitted")
      return "bg-indigo-50 text-indigo-700 border-indigo-200/60";
    if (status === "Rejected")
      return "bg-rose-50 text-rose-700 border-rose-200/60";
    return "bg-amber-50 text-amber-700 border-amber-200/60";
  };

  return (
    <div className="flex-1 bg-slate-50 min-h-screen overflow-y-auto py-10 px-4 sm:px-6 lg:px-8 text-slate-800 selection:bg-indigo-100 selection:text-indigo-900">
      <div className="max-w-5xl mx-auto space-y-8">
        {/* Top Bar Navigation */}
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <button
            onClick={() => navigate(-1)}
            className="group inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white border border-slate-200 text-sm font-semibold text-slate-700 hover:text-indigo-600 hover:bg-slate-100 hover:border-slate-300 transition-all cursor-pointer shadow-xs"
          >
            <span className="transition-transform group-hover:-translate-x-1">
              ←
            </span>
            <span>Back to Goals</span>
          </button>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => setShowHistory((visible) => !visible)}
              className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 transition-all cursor-pointer shadow-xs"
              aria-expanded={showHistory}
            >
              {showHistory ? "Hide History" : "View History"}
            </button>
            {canMarkComplete && (
              <MarkCompleteButton
                goalId={goal.GoalID}
                goalTitle={goal.GoalTitle}
                onCompleted={fetchGoalDetails}
                compact
              />
            )}
            <span
              className={`px-3.5 py-1.5 text-xs font-semibold rounded-lg border shadow-xs ${getStatusBadgeStyle(getGoalDisplayStatus(goal))}`}
            >
              {getGoalStatusLabelOf(goal)}
            </span>
            <span className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-white text-slate-700 border border-slate-200 shadow-xs">
              Priority:{" "}
              <span className="text-indigo-600 font-bold">{goal.Priority}</span>
            </span>
          </div>
        </div>

        {isGoalOwner && isGoalAwaitingStart(goal) && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm font-medium text-amber-800">
            This goal starts on {formatGoalStartDate(goal)}. You can update
            sub-goals and mark it complete from that date.
          </div>
        )}

        {isApprovalWindowExempt && !approvalWindow.isOpen && !isGoalOwner && (
          <div
            className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm font-medium text-emerald-900"
            role="status"
          >
            {goal.Quarter} goals can be approved and edited outside the normal
            approval window.
          </div>
        )}

        {approvalWindow && !isGoalOwner && !(isApprovalWindowExempt && !approvalWindow.isOpen) && (
          <div
            className={`rounded-xl border p-4 text-sm font-medium ${
              approvalWindow.isOpen
                ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                : "border-amber-200 bg-amber-50 text-amber-900"
            }`}
            role="status"
          >
            {canCfoApprove
              ? approvalWindow.isOpen
                ? "CFO approval and goal editing are open through "
                : "CFO approval and goal editing are available only from day 1 to the end of the last month of each quarter. This quarter's window is "
              : approvalWindow.isOpen
                ? "Manager/HOD approval and goal editing are open through "
                : "Manager/HOD approval and goal editing are available only on days 1-15 of the last month of each quarter. This quarter's window is "}
            {formatDisplayDate(approvalWindow.startDate)} through{" "}
            {formatDisplayDate(approvalWindow.endDate)}.
            {approvalWindow.note && <span className="block mt-1">{approvalWindow.note}</span>}
          </div>
        )}

        {isJointParticipant && (
          <section className="bg-sky-50 border border-sky-200 rounded-2xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-sky-800">
                  Joint accountability
                </p>
                <p className="text-sm text-slate-700 mt-1">
                  Goal owner:{" "}
                  <span className="font-semibold">
                    {[goal.OwnerFirstName, goal.OwnerLastName]
                      .filter(Boolean)
                      .join(" ") || "Unknown"}
                  </span>
                </p>
                {goal.IsSubGoalJointOnly && (
                  <p className="text-xs text-slate-600 mt-1">
                    You are a joint user on the sub-goal(s) below only. The
                    goal is shown for context; it is read-only.
                  </p>
                )}
              </div>
              {isMainGoalJoint && (
                <span className="text-xs font-semibold text-sky-900 bg-white border border-sky-200 rounded-lg px-3 py-1.5">
                  Your response: {goal.JointStatus || "Pending"}
                </span>
              )}
            </div>
            {isMainGoalJoint ? (
              <>
                {goal.JointStatus === "Pending" && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        handleJointStatusUpdate(goal.JointAccountabilityID, "Accepted")
                      }
                      disabled={jointActionLoading}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-sm font-semibold disabled:opacity-50"
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleJointStatusUpdate(goal.JointAccountabilityID, "Declined")
                      }
                      disabled={jointActionLoading}
                      className="px-4 py-2 bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 rounded-lg text-sm font-semibold disabled:opacity-50"
                    >
                      Decline
                    </button>
                  </div>
                )}
                {goal.ContributionNote && (
                  <div className="space-y-2">
                    <p className="text-xs font-bold uppercase tracking-wider text-slate-600">
                      Your contribution
                    </p>
                    <p className="text-sm text-slate-700 whitespace-pre-wrap">
                      {goal.ContributionNote}
                    </p>
                  </div>
                )}
              </>
            ) : jointAssignments.map((assignment) => (
              <div
                key={assignment.JointAccountabilityID}
                className="bg-white border border-sky-200 rounded-xl p-4 space-y-3"
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <p className="text-sm text-slate-800">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                      Request for:{" "}
                    </span>
                    <span className="font-semibold">
                      {formatJointTarget(
                        assignment.SubGoalNo,
                        assignment.SubGoalTitle,
                      )}
                    </span>
                  </p>
                  <span
                    className={`text-xs font-semibold border rounded-lg px-3 py-1.5 ${jointStatusClass(assignment.Status)}`}
                  >
                    Your response: {assignment.Status || "Pending"}
                  </span>
                </div>
                {assignment.Status === "Pending" && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        handleJointStatusUpdate(
                          assignment.JointAccountabilityID,
                          "Accepted",
                        )
                      }
                      disabled={jointActionLoading}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-sm font-semibold disabled:opacity-50"
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleJointStatusUpdate(
                          assignment.JointAccountabilityID,
                          "Declined",
                        )
                      }
                      disabled={jointActionLoading}
                      className="px-4 py-2 bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 rounded-lg text-sm font-semibold disabled:opacity-50"
                    >
                      Decline
                    </button>
                  </div>
                )}
                {assignment.ContributionNote && (
                  <div className="space-y-1">
                    <p className="text-xs font-bold uppercase tracking-wider text-slate-600">
                      Your contribution
                    </p>
                    <p className="text-sm text-slate-700 whitespace-pre-wrap">
                      {assignment.ContributionNote}
                    </p>
                  </div>
                )}
              </div>
            ))}
          </section>
        )}

        {/* Main Container Card */}
        <div className="bg-white rounded-3xl border border-slate-200 shadow-xl p-6 sm:p-10 space-y-10">
          {/* Goal Status Stepper Container */}
          <div className="bg-slate-50 p-5 rounded-2xl border border-slate-200/80">
            <GoalStatusStepper status={goal.GoalStatus || "Draft"} />
          </div>

          {/* History Drawer */}
          {showHistory && (
            <section className="bg-slate-50 p-6 rounded-2xl border border-indigo-200 shadow-sm space-y-4 animate-in fade-in slide-in-from-top-4 duration-300">
              <h2 className="text-base font-bold text-slate-800 uppercase tracking-wider flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-indigo-600 animate-pulse" />
                Goal History
              </h2>
              <GoalHistory goalId={goal.GoalID} />
            </section>
          )}

          {/* Goal Header */}
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <span className="text-[11px] font-extrabold uppercase tracking-widest text-indigo-700 bg-indigo-50 px-3 py-1 rounded-md border border-indigo-200">
                Goal #{goal.GoalNumber}
              </span>
            </div>
            <h1 className="text-2xl sm:text-4xl font-black text-slate-900 tracking-tight leading-tight">
              {goal.GoalTitle}
            </h1>
          </div>

          {completionRejectionRemark && (
            <div
              className="bg-rose-50 border border-rose-200 text-rose-800 p-4 rounded-2xl text-sm"
              role="status"
            >
              <span className="font-bold">Completion rejected: </span>
              {completionRejectionRemark}
            </div>
          )}

          {goal.GoalStatus === "Completion Submitted" && (
            <div
              className="bg-sky-50 border border-sky-200 text-sky-800 p-4 rounded-2xl text-sm font-medium"
              role="status"
            >
              Completion requested
              {goal.CompletionRequestedDate
                ? ` on ${formatDisplayDate(goal.CompletionRequestedDate)}`
                : ""}
              . Waiting for your manager's approval.
            </div>
          )}

          {/* Key Metrics Grid */}
          {/* A sub-goal-only joint user does not see the main goal's
              weightage; their timeline shows the goal's start and end. */}
          <div
            className={`grid gap-4 ${goal.IsSubGoalJointOnly ? "grid-cols-1" : "grid-cols-2"}`}
          >
            {!goal.IsSubGoalJointOnly && (
              <div className="bg-slate-50 p-4 sm:p-5 rounded-2xl border border-slate-200/80 hover:border-indigo-300 transition-all duration-300">
                <span className="text-[10px] text-slate-500 font-bold uppercase tracking-widest">
                  Weightage
                </span>
                <div className="text-2xl font-black text-indigo-600 mt-2">
                  {goal.Weightage}%
                </div>
              </div>
            )}
            <div className="bg-slate-50 p-4 sm:p-5 rounded-2xl border border-slate-200/80 hover:border-indigo-300 transition-all duration-300">
              <span className="text-[10px] text-slate-500 font-bold uppercase tracking-widest">
                Timeline
              </span>
              {goal.IsSubGoalJointOnly ? (
                <div className="text-sm font-bold text-slate-800 mt-3">
                  {formatDisplayDate(goal.StartDate, "N/A")}
                  <span className="text-slate-400 font-semibold"> to </span>
                  {formatDisplayDate(goal.Timeline, "N/A")}
                </div>
              ) : (
                <div className="text-sm font-bold text-slate-800 mt-3 truncate">
                  {goal.Timeline
                    ? formatDisplayDate(goal.Timeline)
                    : "N/A"}
                </div>
              )}
            </div>
          </div>

          {goal.ValidationSource && (
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 text-sm">
              <span className="font-bold text-slate-800">
                Validation Source:{" "}
              </span>
              <span className="text-slate-600">{goal.ValidationSource}</span>
            </div>
          )}

          {/* Owner and approvers: every joint user with what they apply to. */}
          {goal.JointAccountabilities?.length > 0 ? (
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 text-sm space-y-2">
              <span className="font-bold text-slate-800">
                Joint Accountability
              </span>
              <ul className="divide-y divide-slate-200 border border-slate-200 rounded-lg bg-white">
                {goal.JointAccountabilities.map((ja) => (
                  <li
                    key={ja.JointAccountabilityID}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <span className="text-slate-800">
                      <span className="font-semibold">
                        {[ja.FirstName, ja.LastName].filter(Boolean).join(" ")}
                      </span>
                      <span className="text-slate-500">
                        {" "}
                        · {formatJointTarget(ja.SubGoalNo, ja.SubGoalTitle)}
                      </span>
                    </span>
                    <span
                      className={`text-[11px] font-semibold border rounded-md px-2 py-0.5 ${jointStatusClass(ja.Status)}`}
                    >
                      {ja.Status || "Pending"}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : goal.JointAccountability && (
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 text-sm">
              <span className="font-bold text-slate-800">
                Joint Accountability:{" "}
              </span>
              <span className="text-slate-600">{goal.JointAccountability}</span>
            </div>
          )}

          {/* Sub-goals checklist */}
          {subGoals.length > 0 && (
            <>
            <hr className="border-slate-200" />
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-lg font-bold text-slate-900 tracking-tight">
                  Sub-goals
                </h3>
                <span className="text-xs font-semibold text-slate-500">
                  {completedSubGoalCount}/{subGoals.length} steps done
                </span>
              </div>
              <ul className="divide-y divide-slate-200 border border-slate-200 rounded-2xl bg-white overflow-hidden">
                {subGoals.map((subGoal) => {
                  const isDone = subGoal.Status === "Completed";
                  // Sub-goal joint user: the sub-goal's details with a
                  // read-only status (only the owner ticks sub-goals).
                  if (goal.IsSubGoalJointOnly) {
                    return (
                      <li key={subGoal.SubGoalID} className="px-4 py-3 space-y-2">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-800">
                            {formatJointTarget(
                              subGoal.SubGoalNo,
                              subGoal.SubGoalTitle,
                            )}
                          </span>
                          <span
                            className={`text-[11px] font-semibold border rounded-md px-2 py-0.5 ${
                              isDone
                                ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                                : "bg-amber-50 text-amber-800 border-amber-200"
                            }`}
                          >
                            Progress: {subGoal.Status || "Pending"}
                          </span>
                        </div>
                        {subGoal.SubGoalDescription && (
                          <p className="text-sm text-slate-600 whitespace-pre-wrap">
                            {subGoal.SubGoalDescription}
                          </p>
                        )}
                        <dl className="grid grid-cols-1 sm:grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                          <dt className="text-xs font-bold uppercase tracking-wider text-slate-500">
                            Weightage
                          </dt>
                          <dd className="text-slate-800">
                            {subGoal.Weightage !== null &&
                            subGoal.Weightage !== undefined
                              ? `${subGoal.Weightage}%`
                              : "N/A"}
                          </dd>
                        </dl>
                      </li>
                    );
                  }
                  return (
                    <li key={subGoal.SubGoalID}>
                      <label
                        className={`flex items-center gap-3 px-4 py-3 text-sm ${
                          canWorkOnGoal ? "cursor-pointer hover:bg-slate-50" : ""
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={isDone}
                          disabled={
                            !canWorkOnGoal ||
                            updatingSubGoalId === subGoal.SubGoalID ||
                            submittingLastSubGoal
                          }
                          onChange={() => handleSubGoalToggle(subGoal)}
                          className="w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 disabled:opacity-60"
                        />
                        <span
                          className={
                            isDone
                              ? "text-slate-500 line-through"
                              : "text-slate-800"
                          }
                        >
                          {subGoal.SubGoalTitle}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
            </>
          )}

          {/* Reviewer Feedback */}
          {goal.ManagerRating && (
            <>
              <hr className="border-slate-200" />
              <div className="space-y-4">
                <h3 className="text-lg font-bold text-slate-900 tracking-tight">
                  Reviewer Feedback
                </h3>
                <div className="bg-amber-50/60 p-6 rounded-2xl border border-amber-200 space-y-3">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-1.5">
                      {[1, 2, 3, 4, 5].map((star) => (
                        <span
                          key={star}
                          className={`text-lg ${star <= goal.ManagerRating ? "text-amber-500" : "text-slate-300"}`}
                        >
                          ★
                        </span>
                      ))}
                      <span className="ml-2 text-xs font-bold text-amber-800">
                        {goal.ManagerRating} / 5
                      </span>
                    </div>
                    {goal.ReviewedDate && (
                      <span className="text-xs text-slate-500">
                        Reviewed on{" "}
                        {formatDisplayDate(goal.ReviewedDate)}
                      </span>
                    )}
                  </div>
                  <p className="text-slate-700 text-sm leading-relaxed">
                    {goal.ManagerComment || "No comments provided."}
                  </p>
                </div>
              </div>
            </>
          )}

          {/* Reviews from the Manager/HOD and Business Head/CFO */}
          {goal.Reviews?.length > 0 && (
            <>
              <hr className="border-slate-200" />
              <div className="space-y-4">
                <h3 className="text-lg font-bold text-slate-900 tracking-tight">
                  Reviews
                </h3>
                <div className="space-y-3">
                  {goal.Reviews.map((review) => (
                    <div
                      key={`${review.ReviewerType}-${review.ReviewedBy}-${review.ReviewedDate}`}
                      className="bg-slate-50 border border-slate-200 p-5 rounded-2xl space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-sm font-bold text-slate-900">
                            {[review.FirstName, review.LastName]
                              .filter(Boolean)
                              .join(" ") || "Reviewer"}
                          </p>
                          <p className="text-xs font-medium text-slate-500">
                            {review.ReviewerType}
                            {review.ReviewedDate &&
                              ` · ${formatDisplayDate(review.ReviewedDate)}`}
                          </p>
                        </div>
                        <div
                          className="text-xl"
                          aria-label={`Rating ${Number(review.Rating)} out of 5`}
                        >
                          {[1, 2, 3, 4, 5].map((star) => (
                            <span
                              key={star}
                              className={
                                star <= Number(review.Rating)
                                  ? "text-amber-400"
                                  : "text-slate-300"
                              }
                            >
                              ★
                            </span>
                          ))}
                        </div>
                      </div>
                      <p className="text-sm text-slate-700 whitespace-pre-line">
                        {review.Comments || "No comment provided."}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* Bottom Actions */}
          <div className="pt-6 border-t border-slate-200 flex items-center justify-between">
            {isGoalOwner && canEditCurrentGoal ? (
              <Link
                to={`/goals/edit/${goal.GoalID}`}
                className="px-6 py-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold text-sm shadow-md transition-all ml-auto active:scale-[0.98] cursor-pointer"
              >
                {goal.GoalStatus === "Rejected"
                  ? "Revise & Resubmit"
                  : "Edit Goal"}
              </Link>
            ) : canShowCfoActions ? (
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between w-full gap-4">
                <span className="text-xs font-bold text-slate-600 uppercase tracking-wider">
                  CFO approval required:
                </span>
                <div className="flex flex-col sm:flex-row gap-3">
                  {canEditCurrentGoal && (
                    <Link
                      to={`/goals/edit/${goal.GoalID}`}
                      className="flex-1 sm:flex-none px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white text-center rounded-xl font-bold text-sm shadow-sm transition cursor-pointer"
                    >
                      Edit Goal
                    </Link>
                  )}
                  <button
                    onClick={() => handleGoalAction("Rejected")}
                    disabled={actionLoading}
                    className="flex-1 sm:flex-none px-5 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl font-bold text-sm shadow-sm transition disabled:opacity-50 cursor-pointer"
                  >
                    {actionLoading ? "Processing..." : "Reject Goal"}
                  </button>
                  <button
                    onClick={() => handleGoalAction("Approved")}
                    disabled={actionLoading}
                    className="flex-1 sm:flex-none px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-sm shadow-sm transition disabled:opacity-50 cursor-pointer"
                  >
                    {actionLoading ? "Processing..." : "Approve Goal"}
                  </button>
                </div>
              </div>
            ) : isApproved && !reviewableStatuses.includes(goal.GoalStatus) ? (
              <div className="w-full flex items-center justify-center bg-emerald-50 border border-emerald-200 text-emerald-700 py-3.5 px-4 rounded-xl font-bold text-sm">
                ✓ This goal has been successfully {getGoalStatusLabel(goal.GoalStatus)}.
              </div>
            ) : goal.GoalStatus === "Completed" ? (
              <div className="w-full flex items-center justify-center bg-emerald-50 border border-emerald-200 text-emerald-700 py-3.5 px-4 rounded-xl font-bold text-sm">
                ✓ This goal has been completed.
              </div>
            ) : canShowApproveReject ? (
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between w-full gap-4">
                <span className="text-xs font-bold text-slate-600 uppercase tracking-wider">
                  Review and take action on this goal:
                </span>
                <div className="flex flex-col sm:flex-row gap-3">
                  {canEditCurrentGoal && (
                    <Link
                      to={`/goals/edit/${goal.GoalID}`}
                      className="flex-1 sm:flex-none px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white text-center rounded-xl font-bold text-sm shadow-sm transition cursor-pointer"
                    >
                      Modify Goal
                    </Link>
                  )}
                  <button
                    onClick={() => handleGoalAction("Rejected")}
                    disabled={actionLoading}
                    className="flex-1 sm:flex-none px-5 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl font-bold text-sm shadow-sm transition disabled:opacity-50 cursor-pointer"
                  >
                    {actionLoading ? "Processing..." : "Reject Goal"}
                  </button>
                  <button
                    onClick={() => handleGoalAction(approvalStatus)}
                    disabled={actionLoading}
                    className="flex-1 sm:flex-none px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-sm shadow-sm transition disabled:opacity-50 cursor-pointer"
                  >
                    {actionLoading ? "Processing..." : "Approve Goal"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="w-full text-center text-xs font-medium text-slate-500 py-1">
                {goal.GoalStatus === "Rejected"
                  ? "This goal has been rejected."
                  : goal.GoalStatus === "HOD Approved"
                    ? "This goal has been approved by HOD."
                    : goal.GoalStatus === "Manager Approved"
                      ? "This goal has been approved by Manager."
                      : "Goal is currently pending review."}
              </div>
            )}
          </div>
        </div>
      </div>
      {lastSubGoalToConfirm && (
        <LastSubGoalDialog
          goalTitle={goal.GoalTitle}
          submitting={submittingLastSubGoal}
          onSubmit={handleSubmitLastSubGoal}
          onCancel={() => setLastSubGoalToConfirm(null)}
        />
      )}
    </div>
  );
};

export default ViewGoal;
