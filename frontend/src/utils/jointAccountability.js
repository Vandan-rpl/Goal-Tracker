// Joint accountability "Applies to": the main goal or one of its sub-goals.
// The backend enforces the same rules (goalController
// getJointAccountabilityError).
//
// In a form, each joint line keeps `AppliesTo`: MAIN_GOAL, the `key` of one
// of the form's sub-goal lines, or "" when its sub-goal was removed. On save
// it is sent as SubGoalNo: the sub-goal's position among the titled
// sub-goals being saved (null = main goal), because new sub-goals have no
// SubGoalID yet.

export const MAIN_GOAL = "main";

const hasTitle = (subGoal) => String(subGoal?.SubGoalTitle ?? "").trim() !== "";

// "Main Goal" or "Sub-goal 2 – Title".
export const formatJointTarget = (subGoalNo, subGoalTitle) =>
  subGoalNo
    ? `Sub-goal ${subGoalNo} – ${String(subGoalTitle ?? "").trim() || "(no title yet)"}`
    : "Main Goal";

// Dropdown options for a form's current sub-goal lines ({ key, SubGoalTitle }).
export const getAppliesToOptions = (subGoals) => [
  { value: MAIN_GOAL, label: "Main Goal" },
  ...subGoals.map((subGoal, index) => ({
    value: subGoal.key,
    label: formatJointTarget(index + 1, subGoal.SubGoalTitle),
  })),
];

// AppliesTo for a saved joint row, from its SubGoalID and the form's
// sub-goal lines (which carry SubGoalID).
export const getAppliesToForSaved = (subGoalId, subGoals) => {
  if (subGoalId === null || subGoalId === undefined || subGoalId === "") {
    return MAIN_GOAL;
  }
  const subGoal = subGoals.find(
    (candidate) => String(candidate.SubGoalID) === String(subGoalId),
  );
  return subGoal ? subGoal.key : "";
};

// SubGoalNo to send for a joint line (null = main goal).
export const getJointSubGoalNo = (appliesTo, subGoals) => {
  if (appliesTo === MAIN_GOAL) return null;
  const index = subGoals.filter(hasTitle).findIndex((s) => s.key === appliesTo);
  return index === -1 ? null : index + 1;
};

// After a sub-goal line is removed, joint lines that pointed at it have no
// target any more and must be set again.
export const clearRemovedSubGoalTarget = (accountabilities, removedKey) =>
  accountabilities.map((accountability) =>
    accountability.AppliesTo === removedKey
      ? { ...accountability, AppliesTo: "" }
      : accountability,
  );

// First problem with a form's joint lines, or null.
// - accountabilities: [{ UserID, AppliesTo }]; lines without UserID are ignored
// - subGoals: the form's sub-goal lines, in order
// - getName(userId): the employee's display name
export const getJointAccountabilityError = (accountabilities, subGoals, getName) => {
  const lines = accountabilities.filter((line) => line.UserID);
  const nameOf = (userId) => getName(userId) || "This employee";
  const seen = new Set();
  const mainUsers = new Set();
  const subGoalUsers = new Set();

  for (const line of lines) {
    const userId = String(line.UserID);
    if (line.AppliesTo !== MAIN_GOAL) {
      const index = subGoals.findIndex((s) => s.key === line.AppliesTo);
      if (index === -1) {
        return `Choose what ${nameOf(userId)} applies to: Main Goal or a sub-goal.`;
      }
      if (!hasTitle(subGoals[index])) {
        return `Sub-goal ${index + 1} has no title yet. Add a title or choose another option for ${nameOf(userId)}.`;
      }
    }
    const key = `${userId}:${line.AppliesTo}`;
    if (seen.has(key)) {
      const target =
        line.AppliesTo === MAIN_GOAL
          ? "the main goal"
          : `sub-goal ${subGoals.findIndex((s) => s.key === line.AppliesTo) + 1}`;
      return `${nameOf(userId)} is added more than once to ${target}.`;
    }
    seen.add(key);
    (line.AppliesTo === MAIN_GOAL ? mainUsers : subGoalUsers).add(userId);
  }

  for (const userId of mainUsers) {
    if (subGoalUsers.has(userId)) {
      return `${nameOf(userId)} cannot be a joint user on both the main goal and a sub-goal.`;
    }
  }
  return null;
};
