import React, { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import api from "../../services/api";
import {
  getNextFiscalQuarterDateRange,
  getGoalCreationWindow,
  formatQuarterLabel,
} from "../../utils/fiscalQuarter";
import { getSubGoalError } from "../../utils/subGoals";
import {
  GOAL_PRIORITIES,
  GOAL_SHEET_FIELDS,
  createGoalRow,
  formatDateForDisplay,
  parseDateInput,
  worksheetErrorClass,
} from "../../utils/goalWorksheet";
import GoalSheetRow, {
  GoalWorksheet,
} from "../../components/GoalWorksheet/GoalWorksheet";
import PendingGoalsSection from "./PendingGoalsSection";
import { formatDisplayDate } from "../../utils/dateTime";

const MAX_GOALS_PER_QUARTER = 8;
const MIN_GOAL_WEIGHTAGE = 5;
const MAX_GOAL_WEIGHTAGE = 100;
const FULL_ALLOCATION_HUNDREDTHS = 10000;

const getWeightageHundredths = (weightage) =>
  Math.round(Number(weightage || 0) * 100);

const formatHundredths = (hundredths) => (hundredths / 100).toFixed(2);

const getTitledSubGoals = (row) =>
  row.SubGoals.filter((subGoal) => subGoal.SubGoalTitle.trim());

// Excel upload: the 5 columns of the template / user's own file.
const EXCEL_COLUMNS = [
  "Goal Description",
  "Priority",
  "Weightage (%)",
  "Start Date",
  "End Date",
];
const IMPORTED_FIELDS = ["GoalTitle", "Priority", "Weightage", "StartDate", "Timeline"];

// Duplicate key for Goal Descriptions: trimmed, spaces collapsed, case ignored.
const goalTitleKey = (title) =>
  String(title ?? "").trim().replace(/\s+/g, " ").toLowerCase();

// An unsaved row with nothing entered (the sheet's starting row). An Excel
// upload replaces it instead of leaving an empty row that blocks Save.
const isBlankNewRow = (row) =>
  !row.GoalID &&
  !row.GoalTitle.trim() &&
  row.Weightage === "" &&
  !row.StartDate.trim() &&
  !row.Timeline.trim() &&
  !row.SubGoals.some(
    (subGoal) => subGoal.SubGoalTitle.trim() || subGoal.Weightage !== "",
  ) &&
  !row.JointAccountabilities.some((accountability) => accountability.UserID);

// "Rows 3, 5–7" from [3, 5, 6, 7].
const formatRowNumbers = (numbers) => {
  const ranges = [];
  numbers.forEach((number) => {
    const last = ranges[ranges.length - 1];
    if (last && number === last[1] + 1) last[1] = number;
    else ranges.push([number, number]);
  });
  const text = ranges
    .map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`))
    .join(", ");
  return `${numbers.length === 1 ? "Row" : "Rows"} ${text}`;
};

// Client-side checks for one row; the server repeats them (plus the SMART
// criteria on Submit).
const getRowErrors = (row, quarterRange) => {
  const errors = {};

  if (!row.GoalTitle.trim()) {
    errors.GoalTitle = "Goal Description is required.";
  }
  // Only an Excel row with an unrecognised Priority can be blank.
  if (!row.Priority) {
    errors.Priority = "Priority is required.";
  }

  const weightage = Number(row.Weightage);
  if (row.Weightage === "") {
    errors.Weightage = "Weightage is required.";
  } else if (
    !Number.isFinite(weightage) ||
    weightage < MIN_GOAL_WEIGHTAGE ||
    weightage > MAX_GOAL_WEIGHTAGE ||
    Math.abs(weightage * 100 - Math.round(weightage * 100)) > 1e-8
  ) {
    errors.Weightage = `Weightage must be from ${MIN_GOAL_WEIGHTAGE}% to ${MAX_GOAL_WEIGHTAGE}%, with no more than two decimal places.`;
  }

  const startDate = parseDateInput(row.StartDate);
  const endDate = parseDateInput(row.Timeline);
  if (
    !startDate ||
    startDate < quarterRange.min ||
    startDate > quarterRange.max
  ) {
    errors.StartDate = `Enter a Start Date as DD/MM/YYYY within ${formatQuarterLabel(quarterRange.quarter)} (${formatDateForDisplay(quarterRange.min)} to ${formatDateForDisplay(quarterRange.max)}).`;
  }
  if (!endDate) {
    errors.Timeline = "Enter a valid End Date as DD/MM/YYYY.";
  } else if (startDate && endDate < startDate) {
    errors.Timeline = "End Date must be on or after Start Date.";
  }

  const subGoalError = getSubGoalError(getTitledSubGoals(row), row.Weightage);
  if (subGoalError) errors.SubGoals = subGoalError;

  return errors;
};

const AddGoal = () => {
  const navigate = useNavigate();
  const goalCreationWindow = getGoalCreationWindow();
  // The normal target quarter (the next one) until the sheet loads.
  const currentQuarterRange = getNextFiscalQuarterDateRange();

  const [rows, setRows] = useState([]);
  const [goalNumberStart, setGoalNumberStart] = useState(1);
  const [maxGoals, setMaxGoals] = useState(MAX_GOALS_PER_QUARTER);
  // Weightage already used by this quarter's non-draft goals (hundredths).
  const [allocatedHundredths, setAllocatedHundredths] = useState(0);
  const [sheetLoading, setSheetLoading] = useState(true);
  const [sheetLoadError, setSheetLoadError] = useState("");
  // Quarters open for entry, from GET /goals/sheet (null until loaded): the
  // go-live quarters plus the normal target quarter during its window.
  const [openQuarters, setOpenQuarters] = useState(null);
  // Quarter the user picked; "" lets the server choose the first open one.
  // ?quarter= (e.g. from editing a Draft goal) opens that quarter's sheet.
  const [searchParams] = useSearchParams();
  const [selectedQuarter, setSelectedQuarter] = useState(
    () => searchParams.get("quarter") || "",
  );
  // Quarter the loaded sheet is for, from the server.
  const [sheetQuarter, setSheetQuarter] = useState(null);
  const [dirty, setDirty] = useState(false);

  const entryQuarterRange = sheetQuarter
    ? {
        quarter: sheetQuarter.quarter,
        min: sheetQuarter.startDate,
        max: sheetQuarter.endDate,
      }
    : currentQuarterRange;
  // Until the server answers, fall back to the normal window.
  const entryOpen = openQuarters
    ? openQuarters.length > 0
    : goalCreationWindow.isOpen;

  const [jointAccountabilityUsers, setJointAccountabilityUsers] = useState([]);
  const [jointAccountabilityUsersLoading, setJointAccountabilityUsersLoading] =
    useState(true);

  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  // Field errors from the backend, keyed by row key and then by the exact
  // dbo.Goals field name, so each message renders under its own cell.
  const [serverErrors, setServerErrors] = useState({});
  // Once a save is attempted, show every row's errors, not just the cells
  // the employee has edited.
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(null);
  const [removingKey, setRemovingKey] = useState(null);
  // Excel upload / template download.
  const fileInputRef = useRef(null);
  const [importing, setImporting] = useState(false);
  const [downloadingTemplate, setDownloadingTemplate] = useState(false);
  // { loaded, duplicates: [{ rowNumber, reason }], overLimit: [rowNumber] }
  const [importReport, setImportReport] = useState(null);

  useEffect(() => {
    let ignore = false;

    const loadSheet = async () => {
      try {
        const response = await api.get("/goals/sheet", {
          params: selectedQuarter ? { quarter: selectedQuarter } : {},
        });
        if (ignore) return;
        const data = response.data?.data || {};
        const drafts = data.goals || [];
        setOpenQuarters(data.openQuarters || []);
        setSheetQuarter(
          data.quarter
            ? {
                quarter: data.quarter,
                startDate: data.startDate,
                endDate: data.endDate,
              }
            : null,
        );
        setDirty(false);
        setGoalNumberStart(Number(data.goalNumberStart) || 1);
        if (Number.isFinite(Number(data.maxGoals))) {
          setMaxGoals(Number(data.maxGoals));
        }
        setAllocatedHundredths(getWeightageHundredths(data.allocatedWeightage));
        setRows(
          drafts.length > 0 ? drafts.map(createGoalRow) : [createGoalRow()],
        );
      } catch (err) {
        console.error("Failed to load draft goals", err);
        if (!ignore) {
          setSheetLoadError(
            err.response?.data?.message ||
              "Unable to load your draft goals. Refresh and try again.",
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

  // Each quarter has its own sheet of drafts, so switching reloads it.
  const changeQuarter = (quarter) => {
    if (quarter === entryQuarterRange.quarter) return;
    if (
      dirty &&
      !window.confirm(
        "Switch quarter? Changes not saved as draft on this sheet will be lost.",
      )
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
    setImportReport(null);
    setSelectedQuarter(quarter);
  };

  useEffect(() => {
    const loadJointAccountabilityUsers = async () => {
      try {
        const response = await api.get("/goals/joint-accountability-users");
        setJointAccountabilityUsers(response.data?.data || []);
      } catch (err) {
        console.error("Failed to load department users", err);
      } finally {
        setJointAccountabilityUsersLoading(false);
      }
    };

    loadJointAccountabilityUsers();
  }, []);

  const totalHundredths = rows.reduce(
    (total, row) => total + getWeightageHundredths(row.Weightage),
    allocatedHundredths,
  );
  const isFullyAllocated = totalHundredths === FULL_ALLOCATION_HUNDREDTHS;
  // Goals already submitted for this quarter use the whole 100%, and there
  // are no saved drafts left on the sheet: nothing more can be added.
  const quarterFull =
    !sheetLoading &&
    allocatedHundredths >= FULL_ALLOCATION_HUNDREDTHS &&
    !rows.some((row) => row.GoalID);
  const rowErrors = Object.fromEntries(
    rows.map((row) => [row.key, getRowErrors(row, entryQuarterRange)]),
  );
  const hasRowErrors = rows.some(
    (row) => Object.keys(rowErrors[row.key]).length > 0,
  );
  const revealAllErrors = attempted || isFullyAllocated;
  const canAddRow =
    rows.length < maxGoals &&
    !sheetLoading &&
    allocatedHundredths < FULL_ALLOCATION_HUNDREDTHS;
  const sheetUnavailable = sheetLoading || Boolean(sheetLoadError);
  const canSubmit =
    !saving && !sheetUnavailable && isFullyAllocated && !hasRowErrors;

  // Server errors for a cell win; client errors show once the cell is
  // touched or a save is attempted.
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

  const clearServerError = (key, field) =>
    setServerErrors((previous) => {
      if (!previous[key]?.[field]) return previous;
      const rowServerErrors = { ...previous[key] };
      delete rowServerErrors[field];
      return { ...previous, [key]: rowServerErrors };
    });

  const updateRow = (key, field, updater) => {
    setRows((previous) =>
      previous.map((row) =>
        row.key === key
          ? { ...updater(row), touched: { ...row.touched, [field]: true } }
          : row,
      ),
    );
    clearServerError(key, field);
    setSuccess("");
    setDirty(true);
  };

  const addRow = () => {
    setRows((previous) =>
      previous.length >= maxGoals ? previous : [...previous, createGoalRow()],
    );
    setDirty(true);
  };

  const removeRow = async (row) => {
    if (row.GoalID) {
      if (!window.confirm("Remove this draft goal?")) return;

      setRemovingKey(row.key);
      setError("");
      setSuccess("");
      try {
        await api.delete(`/goals/${row.GoalID}`);
      } catch (err) {
        setError(
          err.response?.data?.message || "Unable to remove this draft goal.",
        );
        return;
      } finally {
        setRemovingKey(null);
      }
    }

    // Goal numbers follow row order, so the remaining rows renumber.
    setRows((previous) => {
      const remaining = previous.filter((current) => current.key !== row.key);
      return remaining.length > 0 ? remaining : [createGoalRow()];
    });
    setServerErrors((previous) => {
      const next = { ...previous };
      delete next[row.key];
      return next;
    });
  };

  const downloadTemplate = async () => {
    setDownloadingTemplate(true);
    try {
      const response = await api.get("/goals/sheet/template", {
        responseType: "blob",
      });
      const url = window.URL.createObjectURL(
        new Blob([response.data], {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.setAttribute("download", "Goal_Upload_Template.xlsx");
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error("Goal template download failed", err);
      setError("Unable to download the goal template. Try again.");
    } finally {
      setDownloadingTemplate(false);
    }
  };

  // Excel rows become new, unsaved grid rows below the existing ones.
  // Nothing is saved; the grid's validation and Save Draft / Submit apply.
  const importExcel = async (file) => {
    setError("");
    setSuccess("");
    setImportReport(null);

    if (!file.name.toLowerCase().endsWith(".xlsx")) {
      setError("Only .xlsx files can be uploaded.");
      return;
    }

    setImporting(true);
    let data;
    try {
      const formData = new FormData();
      formData.append("file", file);
      const response = await api.post("/goals/sheet/import", formData, {
        params: { quarter: entryQuarterRange.quarter },
        headers: { "Content-Type": "multipart/form-data" },
      });
      data = response.data?.data || {};
    } catch (err) {
      setError(
        err.response?.data?.message ||
          "Unable to read the Excel file. No goals were loaded.",
      );
      return;
    } finally {
      setImporting(false);
    }

    // The server already skipped repeats within the file and goals already
    // submitted for the quarter; here, repeats of grid rows and the limit.
    const keptRows = rows.filter((row) => !isBlankNewRow(row));
    const gridTitles = new Set(
      keptRows.map((row) => goalTitleKey(row.GoalTitle)).filter(Boolean),
    );
    const duplicates = (data.skipped || []).map((skip) => ({
      rowNumber: skip.rowNumber,
      reason: skip.reason,
    }));
    const overLimit = [];
    const newRows = [];

    (data.rows || []).forEach((excelRow) => {
      const titleKey = goalTitleKey(excelRow.GoalTitle);
      if (titleKey && gridTitles.has(titleKey)) {
        duplicates.push({
          rowNumber: excelRow.rowNumber,
          reason: "goal already exists in the sheet",
        });
        return;
      }
      if (keptRows.length + newRows.length >= maxGoals) {
        overLimit.push(excelRow.rowNumber);
        return;
      }
      if (titleKey) gridTitles.add(titleKey);
      newRows.push({
        ...createGoalRow(),
        GoalTitle: excelRow.GoalTitle ?? "",
        Priority: excelRow.Priority ?? "",
        Weightage: excelRow.Weightage ?? "",
        StartDate: excelRow.StartDate ?? "",
        Timeline: excelRow.Timeline ?? "",
        // Show any problem cells straight away.
        touched: Object.fromEntries(IMPORTED_FIELDS.map((field) => [field, true])),
      });
    });

    duplicates.sort((a, b) => a.rowNumber - b.rowNumber);

    if (newRows.length > 0) {
      const removedKeys = rows
        .filter((row) => !keptRows.includes(row))
        .map((row) => row.key);
      setRows([...keptRows, ...newRows]);
      setServerErrors((previous) => {
        const next = { ...previous };
        removedKeys.forEach((key) => delete next[key]);
        return next;
      });
      setDirty(true);
    }
    setImportReport({ loaded: newRows.length, duplicates, overLimit });
  };

  const buildGoalPayload = (row) => {
    const selectedJointAccountabilities = [
      ...new Map(
        row.JointAccountabilities.filter(
          (accountability) => accountability.UserID,
        ).map((accountability) => [
          String(accountability.UserID),
          accountability,
        ]),
      ).values(),
    ];
    const jointAccountabilityNames = selectedJointAccountabilities
      .map((accountability) => {
        const employee = jointAccountabilityUsers.find(
          (candidate) =>
            String(candidate.UserID) === String(accountability.UserID),
        );
        return employee
          ? [employee.FirstName, employee.LastName].filter(Boolean).join(" ")
          : null;
      })
      .filter(Boolean)
      .join(", ");

    return {
      GoalID: row.GoalID,
      GoalTitle: row.GoalTitle.trim(),
      Priority: row.Priority,
      Weightage: Number(row.Weightage),
      StartDate: parseDateInput(row.StartDate),
      Timeline: parseDateInput(row.Timeline),
      ValidationSource: row.ValidationSource,
      CrossFunctionalGoal: row.CrossFunctionalGoal,
      JointAccountability: jointAccountabilityNames || null,
      SubGoals: getTitledSubGoals(row).map((subGoal) => ({
        SubGoalID: subGoal.SubGoalID,
        SubGoalTitle: subGoal.SubGoalTitle,
        Weightage: Number(subGoal.Weightage),
      })),
      JointAccountabilities: selectedJointAccountabilities.map(
        (accountability) => ({
          UserID: Number(accountability.UserID),
        }),
      ),
    };
  };

  const saveSheet = async (status) => {
    setError("");
    setSuccess("");
    setAttempted(true);

    if (!entryOpen) {
      setError("The goal-entry window is closed.");
      return;
    }

    if (sheetUnavailable) {
      setError(sheetLoadError || "Your draft goals are still loading.");
      return;
    }

    if (hasRowErrors) {
      setError(
        "Some goals have errors. Fix the highlighted cells and try again.",
      );
      return;
    }

    if (status === "Submitted" && !isFullyAllocated) {
      setError(
        `Goals can be submitted only when they total exactly 100.00% (currently ${formatHundredths(totalHundredths)}%).`,
      );
      return;
    }

    const rowKeys = rows.map((row) => row.key);
    setSaving(status);

    try {
      const response = await api.put("/goals/sheet", {
        GoalStatus: status,
        Quarter: entryQuarterRange.quarter,
        Goals: rows.map(buildGoalPayload),
      });

      if (status === "Submitted") {
        navigate("/goals");
        return;
      }

      // New rows are now saved drafts; keep their GoalIDs so the next save
      // updates them instead of inserting again.
      const savedGoals = response.data?.data?.goals || [];
      setRows((previous) =>
        previous.map((row) => {
          const savedGoal = savedGoals[rowKeys.indexOf(row.key)];
          return savedGoal ? { ...row, GoalID: savedGoal.GoalID } : row;
        }),
      );
      setServerErrors({});
      setAttempted(false);
      setDirty(false);
      setImportReport(null);
      setSuccess(response.data?.message || "Goals saved as draft.");
    } catch (err) {
      // Row errors come back as { errors: { rows: [ { Field: msg } | null ] } },
      // aligned with the Goals array that was sent.
      const data = err.response?.data;
      setError(
        data?.message ||
          "Server error while saving goals. No goals were saved.",
      );
      const serverRowErrors = data?.errors?.rows;
      if (Array.isArray(serverRowErrors)) {
        const errorsByKey = {};
        serverRowErrors.forEach((rowError, index) => {
          if (rowError && rowKeys[index])
            errorsByKey[rowKeys[index]] = rowError;
        });
        setServerErrors(errorsByKey);
      }
    } finally {
      setSaving(null);
    }
  };

  // Upload only while goals can be added to this sheet; the template is
  // available at any time.
  const uploadDisabled =
    !entryOpen ||
    quarterFull ||
    sheetUnavailable ||
    Boolean(saving) ||
    importing;

  const submitHint = sheetUnavailable
    ? ""
    : !isFullyAllocated
      ? `Submit is available when the goals total exactly 100.00% (currently ${formatHundredths(totalHundredths)}%).`
      : hasRowErrors
        ? "Fix the highlighted cells to submit."
        : "";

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
              Quarterly goal entry
            </span>
          </div>

          <div className="px-3 pt-5 sm:px-8 sm:pt-7">
            <div className="mb-8 flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-center">
              <div>
                <span className="mb-2 inline-flex items-center gap-1.5 border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-semibold tracking-wide text-[#2c3e82]">
                  NEW WORKSHEET
                </span>
                <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
                  Create goals
                </h1>
                <p className="text-sm text-slate-500 mt-1">
                  Enter your {formatQuarterLabel(entryQuarterRange.quarter)} goals in the
                  worksheet below, one row per goal.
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

            {/* A. Add Goal sheet */}
            <h2 className="mb-4 text-lg font-bold text-slate-900">Add Goal</h2>

            {error && (
              <div
                className="mb-6 flex items-start gap-3 border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-700"
                role="alert"
              >
                <svg
                  className="w-5 h-5 shrink-0 mt-0.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  strokeWidth={2}
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M12 9v3.75m9-.75a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 3.75h.008v.008H12v-.008Z"
                  />
                </svg>
                <span>{error}</span>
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

            {entryOpen && !goalCreationWindow.isOpen && openQuarters ? (
              <div
                className="mb-6 border border-blue-200 bg-blue-50 p-4 text-sm font-medium text-[#2c3e82]"
                role="status"
              >
                Goal entry is open for{" "}
                {openQuarters.map((quarter) => formatQuarterLabel(quarter.quarter)).join(", ")}.
              </div>
            ) : (
              <div
                className={`mb-6 border p-4 text-sm font-medium ${
                  goalCreationWindow.isOpen
                    ? "border-blue-200 bg-blue-50 text-[#2c3e82]"
                    : "border-amber-200 bg-amber-50 text-amber-900"
                }`}
                role="status"
              >
                {goalCreationWindow.isOpen
                  ? "The goal-entry window is open from "
                  : "The goal-entry window is closed. It is open only on days 1-7 of the last month of each quarter. This quarter's window is "}
                {formatDisplayDate(goalCreationWindow.startDate)} through{" "}
                {formatDisplayDate(goalCreationWindow.endDate)}.
              </div>
            )}

            {openQuarters?.length > 1 && entryOpen && (
              <div className="mb-6 flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                <label
                  htmlFor="goal-entry-quarter"
                  className="text-sm font-semibold text-slate-700"
                >
                  Adding goals for
                </label>
                <select
                  id="goal-entry-quarter"
                  value={entryQuarterRange.quarter}
                  onChange={(e) => changeQuarter(e.target.value)}
                  disabled={sheetLoading || Boolean(saving)}
                  className="border border-[#c6cedc] bg-white px-3 py-2 text-sm text-slate-900 focus:border-[#2c3e82] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {openQuarters.map((quarter) => (
                    <option key={quarter.quarter} value={quarter.quarter}>
                      {formatQuarterLabel(quarter.quarter)} ({formatDateForDisplay(quarter.startDate)}{" "}
                      to {formatDateForDisplay(quarter.endDate)})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {entryOpen && quarterFull && (
              <div
                className="mb-6 border border-green-200 bg-green-50 p-4 text-sm font-medium text-green-800"
                role="status"
              >
                Your {formatQuarterLabel(entryQuarterRange.quarter)} goals are
                already submitted and total{" "}
                {formatHundredths(allocatedHundredths)}%. No more goals can be
                added for this quarter.
              </div>
            )}

            {/* Excel: template any time; upload fills the grid below. */}
            <div className="mb-6 border border-[#cbd4e2] bg-[#f8fafc] p-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="text-sm font-semibold text-slate-800">
                    Prepared your goals in Excel?
                  </p>
                  <p className="text-xs text-slate-500">
                    Upload the file to fill the worksheet below. Nothing is
                    saved until you click Save as Draft or Submit Goals.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={downloadTemplate}
                    disabled={downloadingTemplate}
                    className="inline-flex cursor-pointer items-center gap-1.5 border border-blue-200 bg-white px-3.5 py-2 text-sm font-semibold text-[#2c3e82] transition hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {downloadingTemplate ? "Downloading..." : "Download Template"}
                  </button>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploadDisabled}
                    title={
                      entryOpen
                        ? undefined
                        : "Excel upload is available only while the goal-entry window is open."
                    }
                    className="inline-flex cursor-pointer items-center gap-1.5 bg-[#2c3e82] px-3.5 py-2 text-sm font-semibold text-white transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {importing ? "Reading file..." : "Upload Excel"}
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    hidden
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) importExcel(file);
                    }}
                  />
                </div>
              </div>

              <details className="mt-3 text-xs text-slate-600">
                <summary className="cursor-pointer font-semibold text-[#2c3e82]">
                  Excel format
                </summary>
                <ul className="mt-2 list-disc space-y-1 pl-5">
                  <li>
                    .xlsx file. Only the first sheet is read, and the first row
                    must be the header row.
                  </li>
                  <li>
                    Columns (all required, any order; other columns are
                    ignored):{" "}
                    {EXCEL_COLUMNS.map((column, index) => (
                      <span key={column}>
                        {index > 0 && ", "}
                        <strong>{column}</strong>
                      </span>
                    ))}
                    .
                  </li>
                  <li>Priority: {GOAL_PRIORITIES.join(", ")}.</li>
                  <li>
                    Weightage: a number, e.g. 20 for 20%. The header can be
                    just "Weightage"; symbols in headers are ignored.
                  </li>
                  <li>Start Date and End Date: DD-MM-YYYY.</li>
                  <li>
                    One goal per row. Sub-goals and joint accountability are
                    added in the worksheet after upload.
                  </li>
                  <li>
                    Tip: use <strong>Download Template</strong> to start with
                    the right columns.
                  </li>
                </ul>
              </details>

              {importReport && (
                <div
                  className={`mt-3 border p-3 text-sm ${
                    importReport.loaded > 0
                      ? "border-green-200 bg-green-50 text-green-800"
                      : "border-amber-200 bg-amber-50 text-amber-900"
                  }`}
                  role="status"
                >
                  <p className="font-semibold">
                    {importReport.loaded} {importReport.loaded === 1 ? "row" : "rows"} loaded
                    · {importReport.duplicates.length} skipped as duplicates
                    · {importReport.overLimit.length} skipped (goal limit)
                  </p>
                  <p className="mt-1 text-xs">
                    {importReport.loaded > 0
                      ? "Review the new rows and fix any highlighted cells, add sub-goals or joint accountability if needed, then Save as Draft or Submit Goals."
                      : "No rows were added to the worksheet."}
                    {(importReport.duplicates.length > 0 ||
                      importReport.overLimit.length > 0) &&
                      " Skipped rows are listed below the worksheet."}
                  </p>
                </div>
              )}
            </div>

            <form
              hidden={!entryOpen || quarterFull}
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                saveSheet("Draft");
              }}
              className="flex flex-col gap-3.5"
            >
              <div className="-mb-2 flex flex-col justify-between gap-2 sm:flex-row sm:items-end">
                <span className="text-xs text-slate-500">
                  Enter each goal in its own row. Scroll horizontally to see all
                  columns.
                </span>
                <button
                  type="button"
                  onClick={addRow}
                  disabled={!canAddRow}
                  className="inline-flex cursor-pointer items-center gap-1.5 self-start border border-blue-200 bg-white px-3.5 py-2 text-sm font-semibold text-[#2c3e82] transition hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50 sm:self-auto"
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
                      d="M12 4.5v15m7.5-7.5h-15"
                    />
                  </svg>
                  Add row
                </button>
              </div>
              <GoalWorksheet ariaLabel="Goal entry worksheet">
                {sheetLoading && (
                  <tr>
                    <td colSpan={15} className="px-3 py-4 text-slate-500">
                      Loading your draft goals...
                    </td>
                  </tr>
                )}
                {rows.map((row, index) => (
                  <GoalSheetRow
                    key={row.key}
                    row={row}
                    rowNumber={index + 1}
                    goalNumber={goalNumberStart + index}
                    editableFields={GOAL_SHEET_FIELDS}
                    onChange={(field, updater) =>
                      updateRow(row.key, field, updater)
                    }
                    errors={getVisibleErrors(row)}
                    startDateRange={entryQuarterRange}
                    jointAccountabilityUsers={jointAccountabilityUsers}
                    jointAccountabilityUsersLoading={
                      jointAccountabilityUsersLoading
                    }
                    onRemove={() => removeRow(row)}
                    removing={removingKey === row.key}
                    removeDisabled={Boolean(saving)}
                  />
                ))}
              </GoalWorksheet>

              {importReport &&
                (importReport.duplicates.length > 0 ||
                  importReport.overLimit.length > 0) && (
                  <div
                    className="border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-900"
                    role="status"
                  >
                    <p className="font-semibold">Excel rows not loaded</p>
                    <ul className="mt-1 list-disc pl-5">
                      {importReport.duplicates.map((skip) => (
                        <li key={`dup-${skip.rowNumber}`}>
                          Row {skip.rowNumber} skipped: {skip.reason}.
                        </li>
                      ))}
                      {importReport.overLimit.length > 0 && (
                        <li>
                          Only {MAX_GOALS_PER_QUARTER} goals allowed per
                          quarter. {formatRowNumbers(importReport.overLimit)}{" "}
                          {importReport.overLimit.length === 1 ? "was" : "were"}{" "}
                          not loaded.
                        </li>
                      )}
                    </ul>
                  </div>
                )}

              <div
                className="border border-[#cbd4e2] bg-blue-50/50 px-3 py-2.5 text-xs leading-relaxed text-[#2c3e82]"
                aria-live="polite"
              >
                {sheetLoadError ? (
                  <p className={worksheetErrorClass}>{sheetLoadError}</p>
                ) : (
                  <>
                    <strong>
                      Allocated {formatHundredths(totalHundredths)}% · Remaining{" "}
                      {formatHundredths(
                        FULL_ALLOCATION_HUNDREDTHS - totalHundredths,
                      )}
                      % · {rows.length}/{maxGoals} goals
                    </strong>
                    {allocatedHundredths > 0 && (
                      <span className="mt-1 block text-[11px] text-slate-600">
                        Includes {formatHundredths(allocatedHundredths)}% from
                        goals already submitted for this quarter.
                      </span>
                    )}
                    <span className="mt-1 block text-[11px] text-slate-600">
                      Drafts can be saved at any total. Goals are submitted
                      together once they total exactly 100.00%.
                    </span>
                  </>
                )}
              </div>

              {/* Action Buttons */}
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
                    {saving === "Draft" ? "Saving..." : "Save as Draft"}
                  </button>
                  <button
                    type="button"
                    disabled={!canSubmit}
                    onClick={() => saveSheet("Submitted")}
                    className="w-full cursor-pointer bg-[#2c3e82] px-6 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
                  >
                    {saving === "Submitted" ? "Submitting..." : "Submit Goals"}
                  </button>
                </div>
                {submitHint && (
                  <p className="text-right text-xs text-slate-500">
                    {submitHint}
                  </p>
                )}
              </div>
            </form>

            {/* B. Goals that need action (overdue), then C. goals that will be
                brought forward. Shown once the sheet's target quarter is
                known; never blocks adding or submitting goals. */}
            {!sheetLoading && (
              <PendingGoalsSection targetQuarter={entryQuarterRange.quarter} />
            )}

            <div
              className="-mx-3 mt-4.5 flex min-h-10.5 items-stretch gap-4.5 border-t border-[#d5dce5] bg-[#f4f6fa] px-3 sm:-mx-8 sm:px-6"
              aria-hidden="true"
            >
              {/* <span className="flex items-center border-t-[3px] border-[#2c3e82] bg-white px-4.5 text-xs font-bold text-[#2c3e82]">
                Goal Entry
              </span> */}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AddGoal;
