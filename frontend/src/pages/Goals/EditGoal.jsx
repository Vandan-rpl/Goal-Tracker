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

// Edit Goal: one goal in the Add Goal worksheet.
//
// The owner's Draft and Rejected goals are edited on the Add Goal and
// Rejected Goals sheets (this page sends them there). What is left is the
// approver's edit: the owner's Manager/HOD or CFO/Business Head changes a
// goal that is pending approval (never Admin; never once finally approved).
// Sub-goal titles/weightages cannot change while a goal is pending, so they
// are read-only, but each sub-goal line keeps its Joint Accountability cell.
// Saved through PUT /goals/:id with the goal's status unchanged; the server
// repeats every check.

// Every field except the sub-goals themselves.
const APPROVER_EDITABLE_FIELDS = GOAL_SHEET_FIELDS.filter(
  (field) => field !== "SubGoals",
);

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

const EditGoal = () => {
  const { id } = useParams();
  const navigate = useNavigate();

  const [goal, setGoal] = useState(null);
  const [row, setRow] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [jointAccountabilityUsers, setJointAccountabilityUsers] = useState([]);
  const [jointAccountabilityUsersLoading, setJointAccountabilityUsersLoading] =
    useState(true);

  const [error, setError] = useState("");
  const [serverErrors, setServerErrors] = useState({});
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let ignore = false;

    const loadGoal = async () => {
      try {
        setLoading(true);
        const res = await api.get(`/goals/${id}`);
        if (ignore || !res.data.success) return;
        const loaded = res.data.data;
        const { userId } = getCurrentUser();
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

        setGoal({ ...loaded, GoalStatus: status, IsOwner: isOwner });
        setRow(
          createGoalRow({
            ...loaded,
            StartDate: toDateKey(loaded.StartDate),
            Timeline: toDateKey(loaded.Timeline),
            SubGoals: (loaded.SubGoals || []).map((subGoal) => ({
              ...subGoal,
              Weightage:
                subGoal.Weightage == null ? "" : Number(subGoal.Weightage),
            })),
          }),
        );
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

    loadGoal();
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

  // Name of a joint employee: from the list, else from the saved joint row.
  const getJointEmployeeName = (userId) => {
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

  if (loadError || !goal || !row) {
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
    !goal.IsOwner && isApproverRole(role) && canEditGoal(goal, true, role);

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

  // Start Date stays within the goal's stored quarter.
  const quarterRange =
    (goal.QuarterEndDate && getFiscalQuarterDateRange(goal.QuarterEndDate)) ||
    getFiscalQuarterDateRange();

  // Sub-goals cannot be changed here, so their checks are left to the
  // server (which skips them while the goal is pending), as before.
  const rowErrors = getRowErrors(row, quarterRange, getJointEmployeeName);
  delete rowErrors.SubGoals;
  const hasRowErrors = Object.keys(rowErrors).length > 0;

  const visibleErrors = {};
  Object.entries(rowErrors).forEach(([field, message]) => {
    if (attempted || row.touched[field]) visibleErrors[field] = message;
  });
  Object.entries(serverErrors).forEach(([field, message]) => {
    if (message) visibleErrors[field] = message;
  });

  const updateRow = (field, updater) => {
    setRow((current) => ({
      ...updater(current),
      touched: { ...current.touched, [field]: true },
    }));
    setServerErrors((previous) => {
      if (!previous[field]) return previous;
      const next = { ...previous };
      delete next[field];
      return next;
    });
  };

  const ownerName =
    [goal.OwnerFirstName, goal.OwnerLastName].filter(Boolean).join(" ") ||
    "the employee";

  const saveGoal = async () => {
    setError("");
    setAttempted(true);

    if (hasRowErrors) {
      setError("Some cells have errors. Fix the highlighted cells and try again.");
      return;
    }

    const goalPayload = buildGoalPayload(row, getJointEmployeeName);
    // Sub-goals are not editable while pending; the server ignores them.
    delete goalPayload.SubGoals;
    const hadJointRows = (goal.JointAccountabilities || []).length > 0;

    setSaving(true);
    try {
      const res = await api.put(`/goals/${id}`, {
        ...goalPayload,
        GoalNumber: goal.GoalNumber,
        // An older goal with only the free-text names and no joint rows
        // keeps its text when no one is selected.
        JointAccountability:
          goalPayload.JointAccountability ||
          (hadJointRows ? null : goal.JointAccountability || null),
        GoalStatus: goal.GoalStatus,
      });
      if (res.data.success) {
        navigate("/goals");
      } else {
        setError(res.data.message || "Failed to update goal.");
        if (res.data.errors) setServerErrors(res.data.errors);
      }
    } catch (err) {
      // Validation failures come back as a 400:
      // { success:false, message, errors: { Field: "message" } }.
      const data = err.response?.data;
      setError(data?.message || "Server error while updating goal.");
      if (data?.errors) setServerErrors(data.errors);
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
              Edit goal
            </span>
          </div>

          <div className="px-3 pt-5 pb-8 sm:px-8 sm:pt-7">
            <div className="mb-8 flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-center">
              <div>
                <span className="mb-2 inline-flex items-center gap-1.5 border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-semibold tracking-wide text-amber-800">
                  {getGoalStatusLabel(goal.GoalStatus).toUpperCase()}
                </span>
                <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
                  Edit goal
                </h1>
                <p className="text-sm text-slate-500 mt-1">
                  {`Editing ${ownerName}'s ${formatQuarterLabel(quarterRange.quarter)} goal. Its approval status does not change.`}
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
                saveGoal();
              }}
              className="flex flex-col gap-3.5"
            >
              <span className="-mb-2 text-xs text-slate-500">
                Sub-goals cannot be changed while the goal is pending
                approval; their joint accountability can. Scroll horizontally
                to see all columns.
              </span>
              <GoalWorksheet ariaLabel="Edit goal worksheet">
                <GoalSheetRow
                  row={row}
                  rowNumber={1}
                  goalNumber={goal.GoalNumber ?? 1}
                  editableFields={APPROVER_EDITABLE_FIELDS}
                  onChange={updateRow}
                  errors={visibleErrors}
                  startDateRange={quarterRange}
                  jointAccountabilityUsers={jointUserOptions}
                  jointAccountabilityUsersLoading={
                    jointAccountabilityUsersLoading
                  }
                />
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
