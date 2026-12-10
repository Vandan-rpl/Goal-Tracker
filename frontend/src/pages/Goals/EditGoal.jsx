import React, { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { jwtDecode } from "jwt-decode";
import api from "../../services/api";
import {
  canEditGoal,
  isApproverRole,
} from "../../utils/goalEditability";
import { formatQuarterLabel, getFiscalQuarterDateRange } from "../../utils/fiscalQuarter";
import {
  MAX_SUB_GOALS,
  getSubGoalError,
  getSubGoalWeightageSummary,
} from "../../utils/subGoals";
import DateInput from "../../components/DateInput/DateInput";
import { getGoalStatusLabel } from "../../utils/goalStatus";
import {
  MAIN_GOAL,
  clearRemovedSubGoalTarget,
  getAppliesToForSaved,
  getAppliesToOptions,
  getJointAccountabilityError,
  getJointSubGoalNo,
} from "../../utils/jointAccountability";

// Keys for sub-goal lines, so joint participants can point at a sub-goal
// before it is saved.
let lastSubGoalKey = 0;
const createSubGoalKey = () => `edit-sub-goal-${++lastSubGoalKey}`;

const MIN_GOAL_WEIGHTAGE = 5;
const MAX_GOAL_WEIGHTAGE = 100;

const EditGoal = () => {
  const { id } = useParams();
  const navigate = useNavigate();

  const [formData, setFormData] = useState({
    GoalNumber: 1,
    GoalTitle: "",
    JointAccountability: "",
    Weightage: "",
    Priority: "Medium",
    StartDate: "",
    Timeline: "",
    ValidationSource: "",
    CrossFunctionalGoal: false,
    GoalStatus: "Draft",
  });

  const [originalGoal, setOriginalGoal] = useState(null);
  const [subGoals, setSubGoals] = useState([]);
  const [jointAccountabilities, setJointAccountabilities] = useState([]);
  const [hasExistingJointAccountabilities, setHasExistingJointAccountabilities] = useState(false);
  const [jointAccountabilityUsers, setJointAccountabilityUsers] = useState([]);
  const [jointAccountabilityUsersLoading, setJointAccountabilityUsersLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  // Field-level SMART validation errors from the backend — same 400 shape
  // as AddGoal.jsx: { success:false, message, errors: { Field: "message" } }
  const [fieldErrors, setFieldErrors] = useState({});

  useEffect(() => {
    fetchGoal();
  }, [id]);

  useEffect(() => {
    const loadJointAccountabilityUsers = async () => {
      try {
        const response = await api.get("/goals/joint-accountability-users");
        setJointAccountabilityUsers(response.data?.data || []);
      } catch (err) {
        console.error("Failed to load employees for joint accountability", err);
      } finally {
        setJointAccountabilityUsersLoading(false);
      }
    };

    loadJointAccountabilityUsers();
  }, []);

  const isOwnGoal = (goal) => {
    if (goal.IsGoalOwner != null) return goal.IsGoalOwner === true;
    try {
      const token = localStorage.getItem("token");
      return Boolean(token) && Number(jwtDecode(token).userId) === Number(goal.UserID);
    } catch {
      return false;
    }
  };

  const fetchGoal = async () => {
    try {
      setLoading(true);
      const res = await api.get(`/goals/${id}`);
      if (res.data.success) {
        const goal = res.data.data;
        // The owner's Draft goals are edited and submitted on the Add Goal
        // sheet, next to the quarter's other drafts, so the 100% total is
        // visible and new goals can be added alongside.
        if ((goal.GoalStatus || "Draft") === "Draft" && isOwnGoal(goal)) {
          navigate(
            goal.Quarter
              ? `/goals/add?quarter=${encodeURIComponent(goal.Quarter)}`
              : "/goals/add",
            { replace: true },
          );
          return;
        }
        // The owner's Rejected goals are revised and resubmitted on the
        // Rejected Goals sheet, next to the quarter's other rejected goals,
        // so the quarter's 100% total can be reached.
        if (goal.GoalStatus === "Rejected" && isOwnGoal(goal)) {
          navigate(
            goal.Quarter
              ? `/goals/rejected?quarter=${encodeURIComponent(goal.Quarter)}`
              : "/goals/rejected",
            { replace: true },
          );
          return;
        }
        setOriginalGoal({
          IsGoalOwner: goal.IsGoalOwner,
          UserID: goal.UserID,
          GoalStatus: goal.GoalStatus || "Draft",
          Timeline: goal.Timeline || null,
          QuarterEndDate: goal.QuarterEndDate
            ? String(goal.QuarterEndDate).slice(0, 10)
            : null,
        });
        setFormData({
          GoalNumber: goal.GoalNumber || 1,
          GoalTitle: goal.GoalTitle || "",
          JointAccountability: goal.JointAccountability || "",
          Weightage: goal.Weightage || "",
          Priority: goal.Priority || "Medium",
          StartDate: goal.StartDate ? goal.StartDate.split("T")[0] : "",
          Timeline: goal.Timeline ? goal.Timeline.split("T")[0] : "",
          ValidationSource: goal.ValidationSource || "",
          CrossFunctionalGoal: Boolean(goal.CrossFunctionalGoal),
          GoalStatus: goal.GoalStatus || "Draft",
        });
        const loadedSubGoals = (goal.SubGoals || []).map((sub) => ({
          key: createSubGoalKey(),
          SubGoalID: sub.SubGoalID,
          SubGoalNo: sub.SubGoalNo,
          SubGoalTitle: sub.SubGoalTitle || "",
          Weightage:
            sub.Weightage == null ? "" : String(Number(sub.Weightage)),
        }));
        const existingJointAccountabilities = goal.JointAccountabilities || [];
        setHasExistingJointAccountabilities(
          existingJointAccountabilities.length > 0,
        );
        setJointAccountabilities(
          existingJointAccountabilities.map((item) => ({
            UserID: String(item.UserID),
            AppliesTo: getAppliesToForSaved(item.SubGoalID, loadedSubGoals),
            ContributionNote: item.ContributionNote || "",
            FirstName: item.FirstName,
            LastName: item.LastName,
          })),
        );
        setSubGoals(loadedSubGoals);
      }
    } catch (err) {
      console.error("Failed to load goal", err);
      setError("Failed to load goal details.");
    } finally {
      setLoading(false);
    }
  };

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    setFormData((prev) => ({
      ...prev,
      [name]: type === "checkbox" ? checked : value,
    }));
    if (fieldErrors[name]) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    }
  };

  const handleSubGoalChange = (index, e) => {
    const { name, value } = e.target;
    const updated = [...subGoals];
    updated[index][name] = value;
    setSubGoals(updated);
    setFieldErrors((prev) => {
      const next = { ...prev };
      delete next.SubGoals;
      return next;
    });
  };

  const handleJointAccountabilityChange = (index, e) => {
    const { name, value } = e.target;
    setJointAccountabilities((previous) =>
      previous.map((item, currentIndex) =>
        currentIndex === index ? { ...item, [name]: value } : item,
      ),
    );
    setFieldErrors((prev) => {
      if (!prev.JointAccountabilities) return prev;
      const next = { ...prev };
      delete next.JointAccountabilities;
      return next;
    });
  };

  const addJointAccountability = () => {
    setJointAccountabilities((previous) => [
      ...previous,
      { UserID: "", AppliesTo: MAIN_GOAL, ContributionNote: "" },
    ]);
  };

  const getJointParticipantName = (userId) => {
    const employee = jointAccountabilityUsers.find(
      (candidate) => String(candidate.UserID) === String(userId),
    );
    const saved = jointAccountabilities.find(
      (item) => String(item.UserID) === String(userId),
    );
    return [
      (employee || saved)?.FirstName,
      (employee || saved)?.LastName,
    ]
      .filter(Boolean)
      .join(" ");
  };

  const jointAccountabilityError = getJointAccountabilityError(
    jointAccountabilities,
    subGoals,
    getJointParticipantName,
  );

  const removeJointAccountability = (index) => {
    setJointAccountabilities((previous) =>
      previous.filter((_, currentIndex) => currentIndex !== index),
    );
  };

  const handleSubmit = async (e, status = formData.GoalStatus) => {
    e.preventDefault();
    setError("");
    setFieldErrors({});

    const goalWeightage = Number(formData.Weightage);
    if (
      !Number.isFinite(goalWeightage) ||
      goalWeightage < MIN_GOAL_WEIGHTAGE ||
      goalWeightage > MAX_GOAL_WEIGHTAGE ||
      Math.abs(goalWeightage * 100 - Math.round(goalWeightage * 100)) > 1e-8
    ) {
      const message = `Each goal must have a weightage from ${MIN_GOAL_WEIGHTAGE}% to ${MAX_GOAL_WEIGHTAGE}%, with no more than two decimal places.`;
      setError(message);
      setFieldErrors({ Weightage: message });
      return;
    }

    if (
      !formData.StartDate ||
      formData.StartDate < quarterRange.min ||
      formData.StartDate > quarterRange.max
    ) {
      const message = `Start Date must be within ${formatQuarterLabel(quarterRange.quarter)} (${quarterRange.min} to ${quarterRange.max}).`;
      setError(message);
      setFieldErrors({ StartDate: message });
      return;
    }

    if (!formData.Timeline || formData.Timeline < formData.StartDate) {
      const message = "End Date must be on or after Start Date.";
      setError(message);
      setFieldErrors({ Timeline: message });
      return;
    }

    const titledSubGoals = subGoals.filter((sub) => sub.SubGoalTitle.trim());
    const subGoalError = canEditSubGoals && getSubGoalError(titledSubGoals, formData.Weightage);
    if (subGoalError) {
      setError(subGoalError);
      setFieldErrors({ SubGoals: subGoalError });
      return;
    }

    if (jointAccountabilityError) {
      setError(jointAccountabilityError);
      setFieldErrors({ JointAccountabilities: jointAccountabilityError });
      return;
    }

    setSubmitting(true);

    try {
      // Duplicates are blocked above, so every line with an employee is
      // sent. The names list (Goals.JointAccountability) holds each person once.
      const selectedJointAccountabilities = jointAccountabilities.filter(
        (item) => item.UserID,
      );
      const jointAccountabilityNames = [
        ...new Set(
          selectedJointAccountabilities.map((item) => String(item.UserID)),
        ),
      ]
        .map(getJointParticipantName)
        .filter(Boolean)
        .join(", ");
      const payload = {
        ...formData,
        JointAccountability:
          jointAccountabilityNames ||
          (hasExistingJointAccountabilities
            ? null
            : formData.JointAccountability || null),
        JointAccountabilities: selectedJointAccountabilities.map((item) => ({
          UserID: Number(item.UserID),
          SubGoalNo: getJointSubGoalNo(item.AppliesTo, subGoals),
          ContributionNote: item.ContributionNote,
        })),
        GoalStatus: status,
        // Sub-goal definitions are only sent while they are editable; the
        // backend ignores them in other statuses anyway. SubGoalID lets the
        // backend keep each existing sub-goal's status.
        ...(canEditSubGoals && {
          SubGoals: titledSubGoals.map((sub) => ({
            SubGoalID: sub.SubGoalID,
            SubGoalNo: sub.SubGoalNo,
            SubGoalTitle: sub.SubGoalTitle,
            Weightage: Number(sub.Weightage),
          })),
        }),
      };

      const res = await api.put(`/goals/${id}`, payload);
      if (res.data.success) {
        navigate("/goals");
      } else {
        setError(res.data.message || "Failed to update goal.");
        if (res.data.errors) {
          setFieldErrors(res.data.errors);
        }
      }
    } catch (err) {
      // SMART validation failures come back as a 400 with this exact
      // shape: { success:false, message, errors: { Field: "message" } }.
      const data = err.response?.data;
      setError(data?.message || "Server error while updating goal.");
      if (data?.errors) {
        setFieldErrors(data.errors);
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex-1 bg-gray-50 min-h-screen flex items-center justify-center text-gray-500">
        Loading goal for editing...
      </div>
    );
  }

  const originalStatus = originalGoal?.GoalStatus || formData.GoalStatus;
  let currentUserId = null;
  let currentRole = "";
  try {
    const token = localStorage.getItem("token");
    if (token) currentUserId = jwtDecode(token).userId;
    const user = JSON.parse(localStorage.getItem("user") || "{}");
    currentRole =
      user.role ||
      user.Role ||
      user.userRole ||
      user.UserRole ||
      user.designation ||
      user.Designation ||
      "";
  } catch (error) {
    console.error("Failed to read the current user's edit permissions", error);
  }
  const isGoalOwner =
    originalGoal &&
    (originalGoal.IsGoalOwner === true ||
      (originalGoal.IsGoalOwner == null &&
        currentUserId != null &&
        Number(originalGoal.UserID) === Number(currentUserId)));
  // Approvers (Manager/HOD, CFO/Business Head; never Admin) may edit a goal
  // only while it is pending approval; once finally approved no one can.
  const isApprover =
    isApproverRole(currentRole) &&
    !isGoalOwner &&
    canEditGoal(originalGoal, true, currentRole);
  const isRejected = originalStatus === "Rejected";
  const isDraft = originalStatus === "Draft";
  const canSubmitForApproval = isDraft || isRejected;
  const lockedStatus = [
    "Approved",
    "Completion Submitted",
    "Completed",
    "Cancelled",
  ].includes(originalStatus);
  // Sub-goal titles/weightages are editable only in Draft or Rejected, for
  // approvers too; their status is ticked from the goal page once Approved.
  const canEditSubGoals = isDraft || isRejected;
  // Owners edit their own Draft/Rejected goals; anyone else only as an approver.
  const canEdit = isGoalOwner ? canEditGoal(originalGoal) : isApprover;
  // Start Date stays within the goal's stored quarter.
  const quarterRange =
    (originalGoal?.QuarterEndDate &&
      getFiscalQuarterDateRange(originalGoal.QuarterEndDate)) ||
    getFiscalQuarterDateRange();

  if (!canEdit) {
    return (
      <div className="flex-1 bg-gray-50 min-h-screen p-8 text-center">
        <div className="bg-amber-50 text-amber-800 p-4 rounded-xl max-w-md mx-auto mb-4 font-medium">
          {lockedStatus
            ? `This goal is ${getGoalStatusLabel(formData.GoalStatus)} and can no longer be edited.`
            : isGoalOwner
              ? `This goal is ${getGoalStatusLabel(originalStatus)}. You can edit it only while it is Draft or Rejected.`
              : `You cannot edit this goal while it is ${getGoalStatusLabel(originalStatus)}.`}
        </div>
        <button
          onClick={() => navigate("/goals")}
          className="text-indigo-600 font-semibold underline"
        >
          &larr; Back to Goals
        </button>
      </div>
    );
  }

  const addSubGoalRow = () => {
    setSubGoals((prev) =>
      prev.length >= MAX_SUB_GOALS
        ? prev
        : [
            ...prev,
            {
              key: createSubGoalKey(),
              SubGoalNo: prev.length + 1,
              SubGoalTitle: "",
              Weightage: "",
            },
          ],
    );
  };

  // Participants on the removed sub-goal must choose again; they never
  // silently move to another sub-goal.
  const removeSubGoalRow = (index) => {
    const removedKey = subGoals[index]?.key;
    setSubGoals((prev) => prev.filter((_, i) => i !== index));
    setJointAccountabilities((prev) =>
      clearRemovedSubGoalTarget(prev, removedKey),
    );
  };

  const appliesToOptions = getAppliesToOptions(subGoals);

  const subGoalWeightage = getSubGoalWeightageSummary(
    subGoals,
    formData.Weightage,
  );

  return (
  <div className="flex-1 bg-white min-h-screen p-4 sm:p-6 md:p-8 text-slate-800">
    <div className="max-w-5xl mx-auto space-y-6">
      
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-slate-200">
        <div>
          <span className="inline-block px-2.5 py-0.5 rounded bg-slate-100 text-slate-600 text-xs font-semibold uppercase tracking-wider mb-1">
            Goal Management
          </span>
          <h1 className="text-2xl font-bold text-slate-900">Edit Goal</h1>
          <p className="text-sm text-slate-500 mt-1">
            {isRejected
              ? "Revise the rejected goal, then submit it again for approval."
              : "Modify goal targets, metrics, and status."}
          </p>
        </div>

        <button
          type="button"
          onClick={() => navigate("/goals")}
          className="inline-flex items-center justify-center px-4 py-2 rounded-lg bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 text-sm font-medium transition shrink-0 shadow-sm"
        >
          &larr; Back to Goals
        </button>
      </div>

      {/* Notice Banners */}
      {error && (
        <div className="flex items-start gap-3 bg-red-50 border border-red-200 text-red-700 p-4 rounded-lg text-sm font-medium">
          <span className="text-red-500 font-bold">✕</span>
          <p>{error}</p>
        </div>
      )}

      <form
        onSubmit={(e) =>
          handleSubmit(e, isDraft ? "Draft" : formData.GoalStatus)
        }
        className="space-y-6"
      >
        
        {/* Section 1: Basic Details */}
        <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm space-y-4">
          <h2 className="text-xs font-bold text-slate-400 uppercase tracking-wider border-b border-slate-100 pb-2">
            Primary Details
          </h2>
          
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Goal No <span className="text-red-500">*</span>
              </label>
              <input
                type="number"
                name="GoalNumber"
                required
                value={formData.GoalNumber}
                onChange={handleChange}
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-800 transition disabled:bg-slate-100 disabled:text-slate-500 text-sm"
              />
            </div>

            <div className="sm:col-span-3">
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Goal Description <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                name="GoalTitle"
                required
                value={formData.GoalTitle}
                onChange={handleChange}
                className={`w-full px-3 py-2 bg-white border rounded-lg text-slate-900 focus:outline-none focus:border-slate-800 transition disabled:bg-slate-100 disabled:text-slate-500 text-sm ${
                  fieldErrors.GoalTitle ? "border-red-500" : "border-slate-300"
                }`}
              />
              {fieldErrors.GoalTitle && (
                <p className="text-red-600 text-xs mt-1 font-medium">
                  {fieldErrors.GoalTitle}
                </p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Priority <span className="text-red-500">*</span>
              </label>
              <select
                name="Priority"
                value={formData.Priority}
                onChange={handleChange}
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-800 transition disabled:bg-slate-100 disabled:text-slate-500 text-sm"
              >
                <option value="Low">Low</option>
                <option value="Medium">Medium</option>
                <option value="High">High</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Weightage (%) <span className="text-red-500">*</span>
              </label>
              <input
                type="number"
                min={MIN_GOAL_WEIGHTAGE}
                max={MAX_GOAL_WEIGHTAGE}
                step="0.01"
                name="Weightage"
                required
                value={formData.Weightage}
                onChange={handleChange}
                className={`w-full px-3 py-2 bg-white border rounded-lg text-slate-900 focus:outline-none focus:border-slate-800 transition disabled:bg-slate-100 disabled:text-slate-500 text-sm ${
                  fieldErrors.Weightage ? "border-red-500" : "border-slate-300"
                }`}
              />
              {fieldErrors.Weightage && (
                <p className="text-red-600 text-xs mt-1 font-medium">
                  {fieldErrors.Weightage}
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Start Date <span className="text-red-500">*</span>
              </label>
              <DateInput
                name="StartDate"
                required
                min={quarterRange.min}
                max={quarterRange.max}
                value={formData.StartDate}
                onChange={handleChange}
                className={`w-full px-3 py-2 bg-white border rounded-lg text-slate-900 focus:outline-none focus:border-slate-800 transition disabled:bg-slate-100 disabled:text-slate-500 text-sm ${
                  fieldErrors.StartDate ? "border-red-500" : "border-slate-300"
                }`}
              />
              {fieldErrors.StartDate ? (
                <p className="text-red-600 text-xs mt-1 font-medium">
                  {fieldErrors.StartDate}
                </p>
              ) : (
                <p className="text-slate-400 text-xs mt-1">
                  Within {formatQuarterLabel(quarterRange.quarter)}
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                End Date <span className="text-red-500">*</span>
              </label>
              <DateInput
                name="Timeline"
                required
                min={formData.StartDate || quarterRange.min}
                value={formData.Timeline}
                onChange={handleChange}
                className={`w-full px-3 py-2 bg-white border rounded-lg text-slate-900 focus:outline-none focus:border-slate-800 transition disabled:bg-slate-100 disabled:text-slate-500 text-sm ${
                  fieldErrors.Timeline ? "border-red-500" : "border-slate-300"
                }`}
              />
              {fieldErrors.Timeline && (
                <p className="text-red-600 text-xs mt-1 font-medium">
                  {fieldErrors.Timeline}
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Goal Status
              </label>
              <select
                name="GoalStatus"
                value={formData.GoalStatus}
                onChange={handleChange}
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-800 transition disabled:bg-slate-100 disabled:text-slate-500 text-sm"
              >
                {isDraft && <option value="Draft">Draft</option>}
                {[
                  "Submitted",
                  "HOD Approved",
                  "Manager Approved",
                  "Approved",
                  "Rejected",
                ].includes(formData.GoalStatus) && (
                  <option value={formData.GoalStatus}>
                    {getGoalStatusLabel(formData.GoalStatus)}
                  </option>
                )}
                <option value="Running">Running</option>
                <option value="Completed">Completed</option>
                <option value="Cancelled">Cancelled</option>
                <option value="Postpone">Postpone</option>
              </select>
            </div>
          </div>
        </div>

        {/* Section 2: Validation & Accountability */}
        <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm space-y-4">
          <h2 className="text-xs font-bold text-slate-400 uppercase tracking-wider border-b border-slate-100 pb-2">
            Validation & Accountability
          </h2>
          
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Validation Source
              </label>
              <input
                type="text"
                name="ValidationSource"
                value={formData.ValidationSource}
                onChange={handleChange}
                placeholder="e.g. System reports, Audit logs"
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-800 transition disabled:bg-slate-100 disabled:text-slate-500 text-sm"
              />
            </div>

            <div className="space-y-4">
              {!hasExistingJointAccountabilities && jointAccountabilities.length === 0 && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Joint Accountability
                  </label>
                  <input
                    type="text"
                    name="JointAccountability"
                    value={formData.JointAccountability}
                    onChange={handleChange}
                    placeholder="Specify joint team / owner"
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-800 transition disabled:bg-slate-100 disabled:text-slate-500 text-sm"
                  />
                </div>
              )}

              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-semibold text-slate-700">
                    Assigned Participants
                  </label>
                  <button
                    type="button"
                    onClick={addJointAccountability}
                    className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-md transition disabled:opacity-50"
                  >
                    + Add Participant
                  </button>
                </div>

                {jointAccountabilities.length === 0 ? (
                  <div className="p-3 rounded-lg border border-dashed border-slate-200 text-center text-xs text-slate-400 bg-slate-50">
                    No assigned joint participants.
                  </div>
                ) : (
                  jointAccountabilities.map((item, index) => (
                    <div key={`${item.UserID || "new"}-${index}`} className="grid grid-cols-1 sm:grid-cols-[1.2fr_1.2fr_1.3fr_auto] gap-2 items-center bg-slate-50 p-2 border border-slate-200 rounded-lg">
                      <select
                        name="UserID"
                        value={item.UserID}
                        disabled={jointAccountabilityUsersLoading}
                        onChange={(event) => handleJointAccountabilityChange(index, event)}
                        className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-slate-800 disabled:bg-slate-100 focus:border-slate-800 focus:outline-none"
                      >
                        <option value="">Select Employee</option>
                        {item.UserID && !jointAccountabilityUsers.some((employee) => String(employee.UserID) === String(item.UserID)) && (
                          <option value={item.UserID}>
                            {[item.FirstName, item.LastName].filter(Boolean).join(" ") || `Employee ${item.UserID}`}
                          </option>
                        )}
                        {jointAccountabilityUsers
                          // The goal owner cannot be their own joint user.
                          .filter((employee) => String(employee.UserID) !== String(originalGoal?.UserID))
                          .map((employee) => (
                          <option key={employee.UserID} value={employee.UserID}>
                            {[employee.FirstName, employee.LastName].filter(Boolean).join(" ")}
                            {employee.Designation ? ` - ${employee.Designation}` : ""}
                          </option>
                        ))}
                      </select>

                      <select
                        name="AppliesTo"
                        aria-label="Applies to"
                        value={item.AppliesTo}
                        onChange={(event) => handleJointAccountabilityChange(index, event)}
                        className={`w-full px-2 py-1.5 border rounded text-xs bg-white focus:border-slate-800 focus:outline-none ${item.AppliesTo === "" ? "border-red-400 text-red-700" : "border-slate-300 text-slate-800"}`}
                      >
                        {item.AppliesTo === "" && (
                          <option value="" disabled>
                            Sub-goal removed - choose again
                          </option>
                        )}
                        {appliesToOptions.map((option) => (
                          <option key={option.value} value={option.value}>
                            Applies to: {option.label}
                          </option>
                        ))}
                      </select>

                      <input
                        type="text"
                        name="ContributionNote"
                        maxLength={500}
                        placeholder="Contribution note"
                        value={item.ContributionNote}
                        onChange={(event) => handleJointAccountabilityChange(index, event)}
                        className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs disabled:bg-slate-100 focus:border-slate-800 focus:outline-none"
                      />

                      <button
                        type="button"
                        onClick={() => removeJointAccountability(index)}
                        className="px-2 py-1 text-xs font-semibold text-red-600 hover:bg-red-50 rounded transition disabled:opacity-50"
                        aria-label={`Remove ${[item.FirstName, item.LastName].filter(Boolean).join(" ") || "joint participant"}`}
                      >
                        Remove
                      </button>
                    </div>
                  ))
                )}
                {(fieldErrors.JointAccountabilities || jointAccountabilityError) && (
                  <p className="text-red-600 text-xs font-medium" role="alert">
                    {fieldErrors.JointAccountabilities || jointAccountabilityError}
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Section 3: Sub-Goals */}
        <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-2">
            <div className="flex items-center gap-3">
              <h2 className="text-xs font-bold text-slate-400 uppercase tracking-wider">Sub-Goals Breakdown</h2>
              <span className="text-xs text-slate-400">Optional</span>
            </div>

            <button
              type="button"
              onClick={addSubGoalRow}
              disabled={!canEditSubGoals || subGoals.length >= MAX_SUB_GOALS}
              className="inline-flex items-center justify-center px-3 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 rounded-lg text-xs font-medium transition disabled:opacity-50 disabled:cursor-not-allowed"
            >
              + Add Sub-Goal ({subGoals.length}/{MAX_SUB_GOALS})
            </button>
          </div>

          <div className="space-y-3">
            {subGoals.length === 0 && (
              <p className="text-xs text-slate-400">No sub-goals added.</p>
            )}
            {!canEditSubGoals && (
              <p className="text-xs text-slate-500">
                Sub-goals can be added, edited or removed only while the goal is Draft or Rejected.
              </p>
            )}
            {subGoals.length > 0 && (
              <div className="rounded-xl border border-indigo-100 bg-indigo-50/60 px-4 py-3 text-sm text-indigo-950">
                <p className="font-semibold">
                  {subGoalWeightage.target === null
                    ? `Allocated ${subGoalWeightage.allocated.toFixed(2)}% · Set the goal weightage first`
                    : `Allocated ${subGoalWeightage.allocated.toFixed(2)}% of ${subGoalWeightage.target.toFixed(2)}% · Remaining ${subGoalWeightage.remaining.toFixed(2)}%`}
                </p>
              </div>
            )}
            {subGoals.map((sub, index) => (
              <div
                key={sub.key || index}
                className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2"
              >
                <div className="flex justify-between items-center">
                  <span className="text-xs font-bold text-slate-500 uppercase tracking-wider block">
                    Sub-Goal #{index + 1}
                  </span>
                  {canEditSubGoals && (
                    <button
                      type="button"
                      onClick={() => removeSubGoalRow(index)}
                      className="text-red-500 hover:text-red-700 text-xs font-semibold"
                    >
                      Remove
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <input
                      type="text"
                      name="SubGoalTitle"
                      placeholder="Sub-Goal Title *"
                      required
                      disabled={!canEditSubGoals}
                      value={sub.SubGoalTitle}
                      onChange={(e) => handleSubGoalChange(index, e)}
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-md text-xs font-medium bg-white focus:border-slate-800 focus:outline-none disabled:bg-slate-100"
                    />
                  </div>
                  <div>
                    <input
                      type="number"
                      name="Weightage"
                      placeholder="Weightage % *"
                      aria-label={`Sub-Goal #${index + 1} weightage (part of this goal's weightage)`}
                      required
                      min="0.01"
                      max={subGoalWeightage.target ?? 100}
                      step="0.01"
                      disabled={!canEditSubGoals}
                      value={sub.Weightage}
                      onChange={(e) => handleSubGoalChange(index, e)}
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-md text-xs bg-white focus:border-slate-800 focus:outline-none disabled:bg-slate-100"
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>

          {fieldErrors.SubGoals && (
            <p className="text-red-600 text-xs font-medium" role="alert">
              {fieldErrors.SubGoals}
            </p>
          )}
        </div>

        {/* Action Bar */}
        <div className="flex flex-col sm:flex-row items-center justify-end gap-3 pt-4 border-t border-slate-200">
          <button
            type="button"
            onClick={() => navigate("/goals")}
            className="w-full sm:w-auto px-5 py-2 border border-slate-300 text-slate-700 hover:bg-slate-100 rounded-lg font-medium text-xs transition uppercase tracking-wide"
          >
            Cancel
          </button>

          <button
            type="submit"
            disabled={submitting}
            className="w-full sm:w-auto px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg font-medium text-xs transition uppercase tracking-wide disabled:opacity-50"
          >
            {submitting
              ? "Saving..."
              : isDraft
                ? "Save as Draft"
                : "Save Goal"}
          </button>

          {canSubmitForApproval && (
            <button
              type="button"
              onClick={(e) => handleSubmit(e, "Submitted")}
              disabled={submitting}
              className="w-full sm:w-auto px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-medium text-xs transition uppercase tracking-wide disabled:opacity-50"
            >
              {submitting
                ? "Submitting..."
                : isRejected
                  ? "Resubmit for Approval"
                  : "Submit Goal"}
            </button>
          )}
        </div>

      </form>
    </div>
  </div>
);
};

export default EditGoal;
