import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import api from "../../services/api";
import { formatQuarterLabel } from "../../utils/fiscalQuarter";
import {
  GOAL_SHEET_FIELDS,
  createGoalRow,
  worksheetErrorClass,
} from "../../utils/goalWorksheet";
import {
  FULL_ALLOCATION_HUNDREDTHS,
  buildGoalPayload,
  formatHundredths,
  getRowErrors,
  getWeightageHundredths,
} from "../../utils/goalSheetRow";
import GoalSheetRow, {
  GoalWorksheet,
} from "../../components/GoalWorksheet/GoalWorksheet";

// Rejected Goals sheet: a quarter's rejected goals in the Add Goal worksheet,
// revised together and resubmitted in one go. The quarter's other active
// goals (submitted / under approval / approved) plus the rejected goals must
// total exactly 100%. Open at any time, not only in the goal-entry window.
const RejectedGoals = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [selectedQuarter, setSelectedQuarter] = useState(
    () => searchParams.get("quarter") || "",
  );

  const [rows, setRows] = useState([]);
  // [{ quarter, count }] of quarters that have rejected goals.
  const [rejectedQuarters, setRejectedQuarters] = useState([]);
  // { quarter, min, max } of the loaded sheet; null when there is none.
  const [quarterRange, setQuarterRange] = useState(null);
  // Weightage used by the quarter's other active goals (hundredths).
  const [allocatedHundredths, setAllocatedHundredths] = useState(0);
  const [sheetLoading, setSheetLoading] = useState(true);
  const [sheetLoadError, setSheetLoadError] = useState("");
  const [dirty, setDirty] = useState(false);

  const [jointAccountabilityUsers, setJointAccountabilityUsers] = useState([]);
  const [jointAccountabilityUsersLoading, setJointAccountabilityUsersLoading] =
    useState(true);

  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [serverErrors, setServerErrors] = useState({});
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(null);

  useEffect(() => {
    let ignore = false;

    const loadSheet = async () => {
      try {
        const response = await api.get("/goals/rejected-sheet", {
          params: selectedQuarter ? { quarter: selectedQuarter } : {},
        });
        if (ignore) return;
        const data = response.data?.data || {};
        setRejectedQuarters(data.rejectedQuarters || []);
        setQuarterRange(
          data.quarter
            ? { quarter: data.quarter, min: data.startDate, max: data.endDate }
            : null,
        );
        setAllocatedHundredths(getWeightageHundredths(data.allocatedWeightage));
        setRows(
          (data.goals || []).map((goal) => ({
            ...createGoalRow(goal),
            GoalNumber: goal.GoalNumber,
          })),
        );
        setDirty(false);
      } catch (err) {
        console.error("Failed to load rejected goals", err);
        if (!ignore) {
          setSheetLoadError(
            err.response?.data?.message ||
              "Unable to load your rejected goals. Refresh and try again.",
          );
        }
      } finally {
        if (!ignore) setSheetLoading(false);
      }
    };

    loadSheet();
    return () => {
      ignore = true;
    };
  }, [selectedQuarter]);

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

  const getJointEmployeeName = (userId) => {
    const employee = jointAccountabilityUsers.find(
      (candidate) => String(candidate.UserID) === String(userId),
    );
    return employee
      ? [employee.FirstName, employee.LastName].filter(Boolean).join(" ")
      : "";
  };

  const changeQuarter = (quarter) => {
    if (quarter === quarterRange?.quarter) return;
    if (
      dirty &&
      !window.confirm("Switch quarter? Changes not saved on this sheet will be lost.")
    ) {
      return;
    }
    setRows([]);
    setSheetLoading(true);
    setSheetLoadError("");
    setServerErrors({});
    setAttempted(false);
    setError("");
    setSuccess("");
    setSelectedQuarter(quarter);
  };

  const rejectedHundredths = rows.reduce(
    (total, row) => total + getWeightageHundredths(row.Weightage),
    0,
  );
  const totalHundredths = allocatedHundredths + rejectedHundredths;
  const isFullyAllocated = totalHundredths === FULL_ALLOCATION_HUNDREDTHS;
  const rowErrors = Object.fromEntries(
    rows.map((row) => [
      row.key,
      quarterRange ? getRowErrors(row, quarterRange, getJointEmployeeName) : {},
    ]),
  );
  const hasRowErrors = rows.some(
    (row) => Object.keys(rowErrors[row.key]).length > 0,
  );
  const revealAllErrors = attempted || isFullyAllocated;
  const sheetUnavailable =
    sheetLoading || Boolean(sheetLoadError) || rows.length === 0;
  const canResubmit =
    !saving && !sheetUnavailable && isFullyAllocated && !hasRowErrors;

  const getVisibleErrors = (row) => {
    const visible = {};
    Object.entries(rowErrors[row.key]).forEach(([field, message]) => {
      if (revealAllErrors || row.touched[field]) visible[field] = message;
    });
    Object.entries(serverErrors[row.key] || {}).forEach(([field, message]) => {
      if (message) visible[field] = message;
    });
    return visible;
  };

  const updateRow = (key, field, updater) => {
    setRows((previous) =>
      previous.map((row) =>
        row.key === key
          ? { ...updater(row), touched: { ...row.touched, [field]: true } }
          : row,
      ),
    );
    setServerErrors((previous) => {
      if (!previous[key]?.[field]) return previous;
      const rowServerErrors = { ...previous[key] };
      delete rowServerErrors[field];
      return { ...previous, [key]: rowServerErrors };
    });
    setSuccess("");
    setDirty(true);
  };

  // status: "Rejected" saves the changes; "Submitted" resubmits all.
  const saveSheet = async (status) => {
    setError("");
    setSuccess("");
    setAttempted(true);

    if (sheetUnavailable) {
      setError(sheetLoadError || "Your rejected goals are still loading.");
      return;
    }
    if (hasRowErrors) {
      setError("Some goals have errors. Fix the highlighted cells and try again.");
      return;
    }
    if (status === "Submitted" && !isFullyAllocated) {
      setError(
        `Goals can be resubmitted only when the quarter totals exactly 100.00% (currently ${formatHundredths(totalHundredths)}%).`,
      );
      return;
    }

    const rowKeys = rows.map((row) => row.key);
    setSaving(status);

    try {
      const response = await api.put("/goals/rejected-sheet", {
        GoalStatus: status,
        Quarter: quarterRange.quarter,
        Goals: rows.map((row) => buildGoalPayload(row, getJointEmployeeName)),
      });

      if (status === "Submitted") {
        navigate("/goals");
        return;
      }

      // Keep the new SubGoalIDs so the next save updates them.
      const savedGoals = response.data?.data?.goals || [];
      setRows((previous) =>
        previous.map((row) => {
          const savedGoal = savedGoals[rowKeys.indexOf(row.key)];
          if (!savedGoal) return row;
          const subGoalIds = savedGoal.SubGoalIDs || [];
          let titledIndex = 0;
          return {
            ...row,
            SubGoals: row.SubGoals.map((subGoal) =>
              subGoal.SubGoalTitle.trim() && subGoalIds[titledIndex] !== undefined
                ? { ...subGoal, SubGoalID: subGoalIds[titledIndex++] }
                : subGoal,
            ),
          };
        }),
      );
      setServerErrors({});
      setAttempted(false);
      setDirty(false);
      setSuccess(response.data?.message || "Changes saved.");
    } catch (err) {
      const data = err.response?.data;
      setError(
        data?.message || "Server error while saving goals. No goals were saved.",
      );
      const serverRowErrors = data?.errors?.rows;
      if (Array.isArray(serverRowErrors)) {
        const errorsByKey = {};
        serverRowErrors.forEach((rowError, index) => {
          if (rowError && rowKeys[index]) errorsByKey[rowKeys[index]] = rowError;
        });
        setServerErrors(errorsByKey);
      }
    } finally {
      setSaving(null);
    }
  };

  const resubmitHint = sheetUnavailable
    ? ""
    : !isFullyAllocated
      ? `Resubmit is available when the quarter totals exactly 100.00% (currently ${formatHundredths(totalHundredths)}%).`
      : hasRowErrors
        ? "Fix the highlighted cells to resubmit."
        : "";

  const noRejectedGoals =
    !sheetLoading && !sheetLoadError && rows.length === 0;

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
              Rejected goals
            </span>
          </div>

          <div className="px-3 pt-5 pb-8 sm:px-8 sm:pt-7">
            <div className="mb-8 flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-center">
              <div>
                <span className="mb-2 inline-flex items-center gap-1.5 border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-semibold tracking-wide text-red-700">
                  REJECTED
                </span>
                <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
                  Revise rejected goals
                </h1>
                <p className="text-sm text-slate-500 mt-1">
                  {quarterRange
                    ? `Revise your rejected ${formatQuarterLabel(quarterRange.quarter)} goals and resubmit them together.`
                    : "Revise your rejected goals and resubmit them together."}
                </p>
              </div>
              <button
                type="button"
                onClick={() => navigate("/goals")}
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
                Back to Goals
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

            {success && (
              <div
                className="mb-6 border border-green-200 bg-green-50 p-4 text-sm font-medium text-green-800"
                role="status"
              >
                {success}
              </div>
            )}

            {sheetLoadError && (
              <p className={`mb-6 ${worksheetErrorClass}`}>{sheetLoadError}</p>
            )}

            {noRejectedGoals && (
              <div
                className="mb-6 border border-green-200 bg-green-50 p-4 text-sm font-medium text-green-800"
                role="status"
              >
                You have no rejected goals
                {quarterRange ? ` for ${formatQuarterLabel(quarterRange.quarter)}` : ""}.
              </div>
            )}

            {rejectedQuarters.length > 1 && (
              <div className="mb-6 flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                <label
                  htmlFor="rejected-goal-quarter"
                  className="text-sm font-semibold text-slate-700"
                >
                  Rejected goals for
                </label>
                <select
                  id="rejected-goal-quarter"
                  value={quarterRange?.quarter || ""}
                  onChange={(e) => changeQuarter(e.target.value)}
                  disabled={sheetLoading || Boolean(saving)}
                  className="border border-[#c6cedc] bg-white px-3 py-2 text-sm text-slate-900 focus:border-[#2c3e82] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {rejectedQuarters.map((item) => (
                    <option key={item.quarter} value={item.quarter}>
                      {formatQuarterLabel(item.quarter)} ({item.count} rejected)
                    </option>
                  ))}
                </select>
              </div>
            )}

            {(sheetLoading || rows.length > 0) && (
              <form
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  saveSheet("Rejected");
                }}
                className="flex flex-col gap-3.5"
              >
                <span className="-mb-2 text-xs text-slate-500">
                  Each rejected goal is shown in its own row. Change weightages
                  so that all your goals for the quarter total 100%. Scroll
                  horizontally to see all columns.
                </span>
                <GoalWorksheet ariaLabel="Rejected goals worksheet">
                  {sheetLoading && (
                    <tr>
                      <td colSpan={15} className="px-3 py-4 text-slate-500">
                        Loading your rejected goals...
                      </td>
                    </tr>
                  )}
                  {quarterRange &&
                    rows.map((row, index) => (
                      <GoalSheetRow
                        key={row.key}
                        row={row}
                        rowNumber={index + 1}
                        goalNumber={row.GoalNumber ?? index + 1}
                        editableFields={GOAL_SHEET_FIELDS}
                        onChange={(field, updater) =>
                          updateRow(row.key, field, updater)
                        }
                        errors={getVisibleErrors(row)}
                        startDateRange={quarterRange}
                        jointAccountabilityUsers={jointAccountabilityUsers}
                        jointAccountabilityUsersLoading={
                          jointAccountabilityUsersLoading
                        }
                      />
                    ))}
                </GoalWorksheet>

                <div
                  className="border border-[#cbd4e2] bg-blue-50/50 px-3 py-2.5 text-xs leading-relaxed text-[#2c3e82]"
                  aria-live="polite"
                >
                  <strong>
                    Total {formatHundredths(totalHundredths)}% · Remaining{" "}
                    {formatHundredths(FULL_ALLOCATION_HUNDREDTHS - totalHundredths)}%
                  </strong>
                  <span className="mt-1 block text-[11px] text-slate-600">
                    Approved and other active goals:{" "}
                    {formatHundredths(allocatedHundredths)}% · Rejected goals:{" "}
                    {formatHundredths(rejectedHundredths)}%
                  </span>
                  <span className="mt-1 block text-[11px] text-slate-600">
                    Changes can be saved at any total; the goals stay rejected
                    until resubmitted. They are resubmitted together once the
                    quarter totals exactly 100.00%.
                  </span>
                </div>

                <div className="flex flex-col gap-2 border-t border-slate-200 pt-6">
                  <div className="flex flex-col-reverse items-center justify-end gap-3 sm:flex-row">
                    <button
                      type="button"
                      onClick={() => navigate("/goals")}
                      className="w-full cursor-pointer border border-slate-300 px-5 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 sm:w-auto"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={Boolean(saving) || sheetUnavailable}
                      className="w-full cursor-pointer border border-blue-200 bg-white px-6 py-2.5 text-sm font-semibold text-[#2c3e82] transition hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
                    >
                      {saving === "Rejected" ? "Saving..." : "Save Changes"}
                    </button>
                    <button
                      type="button"
                      disabled={!canResubmit}
                      onClick={() => saveSheet("Submitted")}
                      className="w-full cursor-pointer bg-[#2c3e82] px-6 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
                    >
                      {saving === "Submitted" ? "Resubmitting..." : "Resubmit All"}
                    </button>
                  </div>
                  {resubmitHint && (
                    <p className="text-right text-xs text-slate-500">
                      {resubmitHint}
                    </p>
                  )}
                </div>
              </form>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default RejectedGoals;
