import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { jwtDecode } from "jwt-decode";
import api from "../../services/api";
import { canEditGoal, isApproverRole } from "../../utils/goalEditability";
import {
  formatQuarterLabel,
  getFiscalQuarterDateRange,
} from "../../utils/fiscalQuarter";
import { getGoalStatusLabel } from "../../utils/goalStatus";
import {
  GOAL_SHEET_FIELDS,
  createGoalRow,
  worksheetErrorClass,
} from "../../utils/goalWorksheet";
import { buildGoalPayload, getRowErrors } from "../../utils/goalSheetRow";
import GoalSheetRow, {
  GoalWorksheet,
} from "../../components/GoalWorksheet/GoalWorksheet";

// Edit Goal (approver): the owner's Manager/HOD or CFO/Business Head edits
// goals pending approval (never Admin; never once finally approved).
//
// Every pending goal of the owner's quarter is shown in the worksheet, so a
// weightage change can be balanced against the other goals and their
// sub-goals: the quarter's active goals must total exactly 100% and each
// goal's sub-goals exactly its weightage. Goals the approver cannot edit
// (finally approved, or already approved by this Reporting Manager / HOD)
// count towards the total but cannot change. Sub-goal titles cannot change while pending;
// their weightages and joint accountability can.
//
// The owner's Draft and Rejected goals are edited on the Add Goal and
// Rejected Goals sheets (this page sends them there).
//
// Saving: changed weightages first, together (PUT /goals/weightages), then
// each goal with other changed fields (PUT /goals/:id, status unchanged).
// The server repeats every check.

const APPROVER_EDITABLE_FIELDS = [
  ...GOAL_SHEET_FIELDS.filter((field) => field !== "SubGoals"),
  "SubGoalWeightage",
];

// Statuses that do not count towards the quarter's 100% (as on the server).
const NON_ACTIVE_STATUSES = ["Draft", "Rejected", "Cancelled"];

// An approver edits a goal only at their own stage: a CFO/Business Head
// skips Submitted goals that are still with the employee's RM/HOD (the
// CFO reaches Submitted goals only when the employee has neither).
const isCfoRole = (role) =>
  ["cfo", "businesshead", "business head"].includes(
    String(role || "").toLowerCase().trim().replace(/_/g, " "),
  );
const canApproverEdit = (goal, role) =>
  canEditGoal(goal, true, role) &&
  !(
    isCfoRole(role) &&
    goal.GoalStatus === "Submitted" &&
    goal.OwnerHasFirstStageApprover === true
  );
const FULL_HUNDREDTHS = 10000;
const toHundredths = (value) => Math.round(Number(value || 0) * 100);
const formatHundredths = (hundredths) => (hundredths / 100).toFixed(2);

const toDateKey = (value) => (value ? String(value).slice(0, 10) : "");

const getCurrentUser = () => {
  try {
    const token = localStorage.getItem("token");
    const user = JSON.parse(localStorage.getItem("user") || "{}");
    return {
      userId: token ? jwtDecode(token).userId : null,
      role:
        user.role ||
        user.Role ||
        user.userRole ||
        user.UserRole ||
        user.designation ||
        user.Designation ||
        "",
    };
  } catch (error) {
    console.error("Failed to read the current user's edit permissions", error);
    return { userId: null, role: "" };
  }
};

const toRow = (goal) =>
  createGoalRow({
    ...goal,
    StartDate: toDateKey(goal.StartDate),
    Timeline: toDateKey(goal.Timeline),
    SubGoals: (goal.SubGoals || []).map((subGoal) => ({
      ...subGoal,
      Weightage: subGoal.Weightage == null ? "" : Number(subGoal.Weightage),
    })),
  });

// Weightage of the goal or any of its sub-goals differs from the saved one.
const isWeightageChanged = (entry) =>
  toHundredths(entry.row.Weightage) !== toHundredths(entry.goal.Weightage) ||
  entry.row.SubGoals.some((subGoal) => {
    const saved = (entry.goal.SubGoals || []).find(
      (item) => String(item.SubGoalID) === String(subGoal.SubGoalID),
    );
    return toHundredths(subGoal.Weightage) !== toHundredths(saved?.Weightage);
  });

// A field other than the weightages was changed.
const isOtherFieldChanged = (entry) =>
  Object.keys(entry.row.touched).some(
    (field) => field !== "Weightage" && field !== "SubGoals",
  );

const EditGoal = () => {
  const { id } = useParams();
  const navigate = useNavigate();

  // The goal that was opened, and every pending goal of its quarter (that
  // one included) as { goal, row }, by goal number.
  const [goal, setGoal] = useState(null);
  const [entries, setEntries] = useState([]);
  // The quarter's active goals that cannot change (e.g. approved).
  const [lockedGoals, setLockedGoals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [jointAccountabilityUsers, setJointAccountabilityUsers] = useState([]);
  const [jointAccountabilityUsersLoading, setJointAccountabilityUsersLoading] =
    useState(true);

  const [error, setError] = useState("");
  // Server field errors by GoalID.
  const [serverErrors, setServerErrors] = useState({});
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let ignore = false;

    const loadGoals = async () => {
      try {
        setLoading(true);
        const res = await api.get(`/goals/${id}`);
        if (ignore || !res.data.success) return;
        const loaded = res.data.data;
        const { userId, role } = getCurrentUser();
        const isOwner =
          loaded.IsGoalOwner != null
            ? loaded.IsGoalOwner === true
            : userId != null && Number(userId) === Number(loaded.UserID);
        const status = loaded.GoalStatus || "Draft";

        // The owner's Draft goals are edited and submitted on the Add Goal
        // sheet, next to the quarter's other drafts.
        if (status === "Draft" && isOwner) {
          navigate(
            loaded.Quarter
              ? `/goals/add?quarter=${encodeURIComponent(loaded.Quarter)}`
              : "/goals/add",
            { replace: true },
          );
          return;
        }
        // The owner's Rejected goals are revised and resubmitted on the
        // Rejected Goals sheet, next to the quarter's other rejected goals.
        if (status === "Rejected" && isOwner) {
          navigate(
            loaded.Quarter
              ? `/goals/rejected?quarter=${encodeURIComponent(loaded.Quarter)}`
              : "/goals/rejected",
            { replace: true },
          );
          return;
        }

        const opened = { ...loaded, GoalStatus: status, IsOwner: isOwner };
        let quarterEntries = [{ goal: opened, row: toRow(opened) }];
        let locked = [];

        const canEditOpened =
          !isOwner && isApproverRole(role) && canApproverEdit(opened, role);
        if (canEditOpened && loaded.Quarter) {
          const listRes = await api.get(`/teams/user-goals/${loaded.UserID}`);
          if (ignore) return;
          const others = (listRes.data?.data || []).filter(
            (other) =>
              other.Quarter === loaded.Quarter &&
              String(other.GoalID) !== String(loaded.GoalID) &&
              !NON_ACTIVE_STATUSES.includes(other.GoalStatus),
          );
          const pendingOthers = others.filter((other) =>
            canApproverEdit(other, role),
          );
          locked = others.filter((other) => !canApproverEdit(other, role));
          const details = await Promise.all(
            pendingOthers.map((other) => api.get(`/goals/${other.GoalID}`)),
          );
          if (ignore) return;
          quarterEntries = [
            ...quarterEntries,
            ...details
              .map((detail) => detail.data?.data)
              .filter(Boolean)
              .map((other) => ({
                goal: { ...other, IsOwner: false },
                row: toRow(other),
              })),
          ].sort((a, b) => Number(a.goal.GoalNumber) - Number(b.goal.GoalNumber));
        }

        setGoal(opened);
        setEntries(quarterEntries);
        setLockedGoals(locked);
      } catch (err) {
        console.error("Failed to load goal", err);
        if (!ignore) {
          setLoadError(
            err.response?.data?.message || "Failed to load goal details.",
          );
        }
      } finally {
        if (!ignore) setLoading(false);
      }
    };

    loadGoals();
    return () => {
      ignore = true;
    };
  }, [id, navigate]);

  useEffect(() => {
    const loadJointAccountabilityUsers = async () => {
      try {
        const response = await api.get("/goals/joint-accountability-users");
        setJointAccountabilityUsers(response.data?.data || []);
      } catch (err) {
        console.error("Failed to load joint accountability users", err);
      } finally {
        setJointAccountabilityUsersLoading(false);
      }
    };

    loadJointAccountabilityUsers();
  }, []);

  // The list leaves out the signed-in user, not the goal's owner, so the
  // owner is taken out here: an owner cannot be their own joint user.
  const jointUserOptions = goal
    ? jointAccountabilityUsers.filter(
        (employee) => String(employee.UserID) !== String(goal.UserID),
      )
    : [];

  // Name of a joint employee: from the list, else from the row's saved
  // joint lines.
  const getJointEmployeeName = (row) => (userId) => {
    const employee = jointAccountabilityUsers.find(
      (candidate) => String(candidate.UserID) === String(userId),
    );
    if (employee) {
      return [employee.FirstName, employee.LastName].filter(Boolean).join(" ");
    }
    return (
      row?.JointAccountabilities.find(
        (line) => String(line.UserID) === String(userId) && line.EmployeeName,
      )?.EmployeeName || ""
    );
  };

  if (loading) {
    return (
      <div className="flex-1 bg-[#edf1f7] min-h-screen flex items-center justify-center text-slate-500">
        Loading goal for editing...
      </div>
    );
  }

  if (loadError || !goal || entries.length === 0) {
    return (
      <div className="flex-1 bg-[#edf1f7] min-h-screen p-8 text-center">
        <p className={`mb-4 ${worksheetErrorClass}`}>
          {loadError || "Failed to load goal details."}
        </p>
        <button
          onClick={() => navigate(-1)}
          className="cursor-pointer text-[#2c3e82] font-semibold underline"
        >
          &larr; Back
        </button>
      </div>
    );
  }

  const { role } = getCurrentUser();
  // Approvers (Manager/HOD, CFO/Business Head; never Admin) may edit a goal
  // only while it is pending approval; once finally approved no one can.
  const canEdit =
    !goal.IsOwner && isApproverRole(role) && canApproverEdit(goal, role);

  if (!canEdit) {
    const lockedStatus = [
      "Approved",
      "Completion Submitted",
      "Completed",
      "Cancelled",
    ].includes(goal.GoalStatus);
    return (
      <div className="flex-1 bg-[#edf1f7] min-h-screen p-8 text-center">
        <div className="bg-amber-50 text-amber-800 p-4 max-w-md mx-auto mb-4 font-medium border border-amber-200">
          {lockedStatus
            ? `This goal is ${getGoalStatusLabel(goal.GoalStatus)} and can no longer be edited.`
            : goal.IsOwner
              ? `This goal is ${getGoalStatusLabel(goal.GoalStatus)}. You can edit it only while it is Draft or Rejected.`
              : `You cannot edit this goal while it is ${getGoalStatusLabel(goal.GoalStatus)}.`}
        </div>
        <button
          onClick={() => navigate(-1)}
          className="cursor-pointer text-[#2c3e82] font-semibold underline"
        >
          &larr; Back
        </button>
      </div>
    );
  }

  // Start Date stays within the goals' stored quarter.
  const quarterRange =
    (goal.QuarterEndDate && getFiscalQuarterDateRange(goal.QuarterEndDate)) ||
    getFiscalQuarterDateRange();

  const rowErrorsById = Object.fromEntries(
    entries.map((entry) => [
      entry.goal.GoalID,
      getRowErrors(entry.row, quarterRange, getJointEmployeeName(entry.row)),
    ]),
  );
  const hasRowErrors = Object.values(rowErrorsById).some(
    (errors) => Object.keys(errors).length > 0,
  );

  // Quarter balance: the pending goals as typed plus the locked ones.
  const lockedHundredths = lockedGoals.reduce(
    (total, other) => total + toHundredths(other.Weightage),
    0,
  );
  const totalHundredths =
    lockedHundredths +
    entries.reduce((total, entry) => total + toHundredths(entry.row.Weightage), 0);
  const weightageEntries = entries.filter(isWeightageChanged);
  const totalError =
    weightageEntries.length > 0 && totalHundredths !== FULL_HUNDREDTHS
      ? `The ${formatQuarterLabel(quarterRange.quarter)} goals total ${formatHundredths(totalHundredths)}%; adjust the weightages so they total exactly 100%.`
      : "";

  const updateRow = (goalId) => (field, updater) => {
    setEntries((current) =>
      current.map((entry) =>
        String(entry.goal.GoalID) === String(goalId)
          ? {
              ...entry,
              row: {
                ...updater(entry.row),
                touched: { ...entry.row.touched, [field]: true },
              },
            }
          : entry,
      ),
    );
    setServerErrors((previous) => {
      if (!previous[goalId]?.[field]) return previous;
      const next = { ...previous, [goalId]: { ...previous[goalId] } };
      delete next[goalId][field];
      return next;
    });
  };

  const visibleErrorsFor = (entry) => {
    const visible = {};
    Object.entries(rowErrorsById[entry.goal.GoalID] || {}).forEach(
      ([field, message]) => {
        if (attempted || entry.row.touched[field]) visible[field] = message;
      },
    );
    Object.entries(serverErrors[entry.goal.GoalID] || {}).forEach(
      ([field, message]) => {
        if (message) visible[field] = message;
      },
    );
    return visible;
  };

  const ownerName =
    [goal.OwnerFirstName, goal.OwnerLastName].filter(Boolean).join(" ") ||
    "the employee";

  const saveGoals = async () => {
    setError("");
    setAttempted(true);

    if (hasRowErrors) {
      setError("Some cells have errors. Fix the highlighted cells and try again.");
      return;
    }
    if (totalError) {
      setError(totalError);
      return;
    }

    const fieldEntries = entries.filter(isOtherFieldChanged);

    setSaving(true);
    try {
      // 1. Weightages of every changed goal and sub-goal, together.
      if (weightageEntries.length > 0) {
        await api.put("/goals/weightages", {
          UserID: goal.UserID,
          Quarter: goal.Quarter,
          Goals: weightageEntries.map((entry) => ({
            GoalID: entry.goal.GoalID,
            Weightage: Number(entry.row.Weightage),
            SubGoals: entry.row.SubGoals.map((subGoal) => ({
              SubGoalID: subGoal.SubGoalID,
              Weightage: Number(subGoal.Weightage),
            })),
          })),
        });
      }

      // 2. The other fields, goal by goal (weightage now matches the saved one).
      for (const entry of fieldEntries) {
        const goalPayload = buildGoalPayload(
          entry.row,
          getJointEmployeeName(entry.row),
        );
        // Sub-goal titles are not editable while pending; the server ignores them.
        delete goalPayload.SubGoals;
        const hadJointRows = (entry.goal.JointAccountabilities || []).length > 0;
        try {
          await api.put(`/goals/${entry.goal.GoalID}`, {
            ...goalPayload,
            GoalNumber: entry.goal.GoalNumber,
            // An older goal with only the free-text names and no joint rows
            // keeps its text when no one is selected.
            JointAccountability:
              goalPayload.JointAccountability ||
              (hadJointRows ? null : entry.goal.JointAccountability || null),
            GoalStatus: entry.goal.GoalStatus,
          });
        } catch (err) {
          const data = err.response?.data;
          if (data?.errors) {
            setServerErrors((previous) => ({
              ...previous,
              [entry.goal.GoalID]: data.errors,
            }));
          }
          throw new Error(
            `Goal #${entry.goal.GoalNumber}: ${data?.message || "failed to save."}${weightageEntries.length > 0 ? " The weightages were saved." : ""}`,
            { cause: err },
          );
        }
      }

      navigate(-1);
    } catch (err) {
      // Validation failures come back as a 400: { success:false, message }.
      setError(
        err.response?.data?.message ||
          err.message ||
          "Server error while updating goals.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex-1 min-h-screen overflow-y-auto bg-[#edf1f7] p-4 text-[#202522] font-[Segoe_UI,Arial,sans-serif] sm:p-8">
      <div className="max-w-[1600px] mx-auto">
        <div className="overflow-hidden border border-[#c6cedc] bg-white shadow-[0_4px_18px_rgba(37,55,80,0.1)]">
          <div className="flex min-h-12 items-center gap-3 bg-[#2c3e82] px-3 py-2 text-xs font-bold tracking-[0.08em] text-white sm:px-5.5">
            <div
              className="grid size-7 place-items-center border border-white/45"
              aria-hidden="true"
            >
              <svg
                className="size-4.5 stroke-current stroke-[1.5]"
                viewBox="0 0 24 24"
                fill="none"
              >
                <path d="M4 3.5h16v17H4z" />
                <path d="M4 8.5h16M4 14h16M10 3.5v17M15 3.5v17" />
              </svg>
            </div>
            <span>GOAL WORKBOOK</span>
            <span className="h-5 w-px bg-white/40" aria-hidden="true" />
            <span className="text-[13px] font-normal tracking-normal">
              Edit goals
            </span>
          </div>

          <div className="px-3 pt-5 pb-8 sm:px-8 sm:pt-7">
            <div className="mb-8 flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-center">
              <div>
                <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
                  Edit goals
                </h1>
                <p className="text-sm text-slate-500 mt-1">
                  {`Editing ${ownerName}'s ${formatQuarterLabel(quarterRange.quarter)} goals pending approval. Their approval status does not change.`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => navigate(-1)}
                className="inline-flex cursor-pointer items-center gap-1.5 self-start text-sm font-medium text-slate-600 transition-colors hover:text-[#2c3e82] sm:self-auto"
              >
                <svg
                  className="w-4 h-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  strokeWidth={2}
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M10.5 19.5 3 12m0 0 7.5-7.5M3 12h18"
                  />
                </svg>
                Back
              </button>
            </div>

            {error && (
              <div
                className="mb-6 border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-700"
                role="alert"
              >
                {error}
              </div>
            )}

            <form
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                saveGoals();
              }}
              className="flex flex-col gap-3.5"
            >
              <div
                className={`border px-3 py-2 text-sm ${
                  totalHundredths === FULL_HUNDREDTHS
                    ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                    : "border-red-200 bg-red-50 text-red-700"
                }`}
                role="status"
              >
                <span className="font-semibold">
                  {`Allocated ${formatHundredths(totalHundredths)}% · Remaining ${formatHundredths(FULL_HUNDREDTHS - totalHundredths)}%`}
                </span>
                {lockedGoals.length > 0 && (
                  <span className="mt-1 block text-[11px]">
                    {`Includes ${formatHundredths(
                      lockedGoals.reduce(
                        (sum, other) => sum + toHundredths(other.Weightage),
                        0,
                      ),
                    )}% from other goals of this quarter.`}
                  </span>
                )}
              </div>
              <span className="-mb-2 text-xs text-slate-500">
                Scroll horizontally to see all columns.
              </span>
              <GoalWorksheet ariaLabel="Edit goals worksheet">
                {entries.map((entry, index) => (
                  <GoalSheetRow
                    key={entry.goal.GoalID}
                    row={entry.row}
                    rowNumber={index + 1}
                    goalNumber={entry.goal.GoalNumber ?? index + 1}
                    editableFields={APPROVER_EDITABLE_FIELDS}
                    onChange={updateRow(entry.goal.GoalID)}
                    errors={visibleErrorsFor(entry)}
                    startDateRange={quarterRange}
                    jointAccountabilityUsers={jointUserOptions}
                    jointAccountabilityUsersLoading={
                      jointAccountabilityUsersLoading
                    }
                  />
                ))}
              </GoalWorksheet>

              <div className="flex flex-col gap-2 border-t border-slate-200 pt-6">
                <div className="flex flex-col-reverse items-center justify-end gap-3 sm:flex-row">
                  <button
                    type="button"
                    onClick={() => navigate(-1)}
                    className="w-full cursor-pointer border border-slate-300 px-5 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 sm:w-auto"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="w-full cursor-pointer bg-[#2c3e82] px-6 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
                  >
                    {saving ? "Saving..." : "Save Changes"}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};

export default EditGoal;
