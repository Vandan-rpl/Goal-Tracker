/**
 * One-off: email + in-app notify everyone in a goal window's audience that
 * the window's dates changed, with the window's current dates (from
 * utils/fiscalQuarter.js) and its extension note, if any.
 *
 * Dec 2026: every window now opens on 1 Dec (Manager/HOD 1-20 Dec, CFO
 * 1-31 Dec). Pass the window: "hod" (default) or "cfo".
 *   cd backend
 *   node src/scripts/resendGoalWindowReminder.js hod
 *   node src/scripts/resendGoalWindowReminder.js cfo
 *
 * Each user gets it once per window start date (notification type
 * GOAL_WINDOW_<WINDOW>_REVISED), so running it again only reaches users it
 * missed. Follows
 * GOAL_MAIL_ENABLED / GOAL_MAIL_REDIRECT_TO like every goal mail.
 */
require("dotenv").config();
const { sendRevisedWindowReminder } = require("../jobs/goalWindowReminderJob");
const { GoalWindow } = require("../constants/goalConstants");

const WINDOW_ARGS = {
  hod: GoalWindow.MANAGER_HOD_APPROVAL,
  cfo: GoalWindow.CFO_APPROVAL,
};
const windowArg = String(process.argv[2] || "hod").trim().toLowerCase();
if (!WINDOW_ARGS[windowArg]) {
  console.error(`Unknown window "${windowArg}". Use "hod" or "cfo".`);
  process.exit(1);
}

sendRevisedWindowReminder(WINDOW_ARGS[windowArg])
  .then((summary) => {
    console.log(`Done: ${summary.reminders} reminder(s), ${summary.emailsSent} email(s) sent.`);
    process.exit(0);
  })
  .catch((error) => {
    console.error(`Failed: ${error?.message || error}`);
    process.exit(1);
  });
