/**
 * One-off: email + in-app notify everyone in a goal window's audience that
 * the window's dates changed, with the window's current dates (from
 * utils/fiscalQuarter.js) and its extension note, if any.
 *
 * Default (Dec 2026): Manager/HOD approval moved to 13-20 Dec.
 *   cd backend
 *   node src/scripts/resendGoalWindowReminder.js
 *
 * Each user gets it once (notification type GOAL_WINDOW_MANAGER_HOD_REVISED),
 * so running it again only reaches users it missed. Follows
 * GOAL_MAIL_ENABLED / GOAL_MAIL_REDIRECT_TO like every goal mail.
 */
require("dotenv").config();
const { sendRevisedWindowReminder } = require("../jobs/goalWindowReminderJob");
const { GoalWindow } = require("../constants/goalConstants");

sendRevisedWindowReminder(GoalWindow.MANAGER_HOD_APPROVAL)
  .then((summary) => {
    console.log(`Done: ${summary.reminders} reminder(s), ${summary.emailsSent} email(s) sent.`);
    process.exit(0);
  })
  .catch((error) => {
    console.error(`Failed: ${error?.message || error}`);
    process.exit(1);
  });
