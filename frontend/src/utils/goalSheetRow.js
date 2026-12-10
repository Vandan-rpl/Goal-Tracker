// Checks and save payload for one goal worksheet row, shared by the Add Goal
// sheet and the Rejected Goals sheet. The server repeats the checks (plus
// the SMART criteria on submit).

import { formatQuarterLabel } from "./fiscalQuarter";
import { getSubGoalError } from "./subGoals";
import { formatDateForDisplay, parseDateInput } from "./goalWorksheet";
import {
  getJointAccountabilityError,
  getJointSubGoalNo,
} from "./jointAccountability";

export const MIN_GOAL_WEIGHTAGE = 5;
export const MAX_GOAL_WEIGHTAGE = 100;
export const FULL_ALLOCATION_HUNDREDTHS = 10000;

export const getWeightageHundredths = (weightage) =>
  Math.round(Number(weightage || 0) * 100);

export const formatHundredths = (hundredths) => (hundredths / 100).toFixed(2);

export const getTitledSubGoals = (row) =>
  row.SubGoals.filter((subGoal) => subGoal.SubGoalTitle.trim());

// Field errors for one row. quarterRange is { quarter, min, max } that the
// Start Date must fall in; getEmployeeName(userId) names a joint employee.
export const getRowErrors = (row, quarterRange, getEmployeeName) => {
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

  const jointError = getJointAccountabilityError(
    row.JointAccountabilities,
    row.SubGoals,
    (userId) => {
      const line = row.JointAccountabilities.find(
        (accountability) =>
          String(accountability.UserID) === userId && accountability.EmployeeName,
      );
      return line?.EmployeeName || getEmployeeName(userId);
    },
  );
  if (jointError) errors.JointAccountabilities = jointError;

  return errors;
};

// The Goals[] entry sent to PUT /goals/sheet or /goals/rejected-sheet.
export const buildGoalPayload = (row, getEmployeeName) => {
  // Duplicates are reported by the row validation, so every line with an
  // employee is sent. The names list (Goals.JointAccountability) holds each
  // person once.
  const selectedJointAccountabilities = row.JointAccountabilities.filter(
    (accountability) => accountability.UserID,
  );
  const jointAccountabilityNames = [
    ...new Set(
      selectedJointAccountabilities.map((accountability) =>
        String(accountability.UserID),
      ),
    ),
  ]
    .map(getEmployeeName)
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
        SubGoalNo: getJointSubGoalNo(accountability.AppliesTo, row.SubGoals),
      }),
    ),
  };
};
