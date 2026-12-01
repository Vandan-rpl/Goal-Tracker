// Late-completion deduction (time factor) for the Final Evaluation only
// (Manager/HOD/CFO Final Evaluation and Team Reports, which reuse the same
// calculation). Employee dashboards do not use it.
//
//   Days late  = completion mark date - End Date (Goals.Timeline), calendar
//                days, dates only, in IST. 0 when completed on/before the
//                End Date.
//   Multiplier = 100% - RATE x days late, never below FLOOR.
//   Credit     = goal % x multiplier.
//
// Change the deduction here; everything else reads these two constants.

// Percent of the goal's weightage deducted per day late (exactly 100/365).
const LATE_COMPLETION_DEDUCTION_PERCENT_PER_DAY = 100 / 365;
// Lowest multiplier, in percent.
const LATE_COMPLETION_MIN_MULTIPLIER_PERCENT = 0;

const { completionMarkedDate } = require("./goalQuarterRules");

// Fractions as FLOAT literals so SQL Server does not round them as DECIMAL.
const RATE_SQL = `CAST(${LATE_COMPLETION_DEDUCTION_PERCENT_PER_DAY / 100} AS FLOAT)`;
const FLOOR_SQL = `CAST(${LATE_COMPLETION_MIN_MULTIPLIER_PERCENT / 100} AS FLOAT)`;

// The completion mark date is stored with GETDATE() (SQL Server local time).
// Shift it to IST before taking the date so the server's time zone cannot
// move a completion to another day.
const completionDateIst = (alias = "g") => `CAST(SWITCHOFFSET(
  TODATETIMEOFFSET(${completionMarkedDate(alias)}, DATEPART(TZOFFSET, SYSDATETIMEOFFSET())),
  '+05:30'
) AS DATE)`;

// Whole calendar days after the End Date; 0 if on time or not completed.
const daysLateSql = (alias = "g") => `(CASE
  WHEN ${completionMarkedDate(alias)} IS NULL THEN 0
  WHEN DATEDIFF(DAY, ${alias}.Timeline, ${completionDateIst(alias)}) > 0
    THEN DATEDIFF(DAY, ${alias}.Timeline, ${completionDateIst(alias)})
  ELSE 0
END)`;

// Multiplier as a fraction (1 = full credit).
const lateMultiplierSql = (alias = "g") => `(CASE
  WHEN CAST(1 AS FLOAT) - ${daysLateSql(alias)} * ${RATE_SQL} < ${FLOOR_SQL} THEN ${FLOOR_SQL}
  ELSE CAST(1 AS FLOAT) - ${daysLateSql(alias)} * ${RATE_SQL}
END)`;

// Full goal % a completed goal would earn (unchanged from before).
const fullCreditSql = (alias = "g") =>
  `COALESCE(${alias}.AchievedWeightage, ${alias}.Weightage, 0)`;

// Credit after the deduction (FLOAT, unrounded).
const lateAdjustedCreditSql = (alias = "g") =>
  `(CAST(${fullCreditSql(alias)} AS FLOAT) * ${lateMultiplierSql(alias)})`;

// Sent to the Final Evaluation page for its explanatory note.
const LATE_COMPLETION_RULE = {
  deductionPercentPerDay: LATE_COMPLETION_DEDUCTION_PERCENT_PER_DAY,
  minMultiplierPercent: LATE_COMPLETION_MIN_MULTIPLIER_PERCENT,
};

module.exports = {
  LATE_COMPLETION_DEDUCTION_PERCENT_PER_DAY,
  LATE_COMPLETION_MIN_MULTIPLIER_PERCENT,
  LATE_COMPLETION_RULE,
  daysLateSql,
  fullCreditSql,
  lateAdjustedCreditSql,
};
