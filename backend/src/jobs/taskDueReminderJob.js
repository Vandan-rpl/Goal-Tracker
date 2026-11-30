const cron = require("node-cron");
const { sql, poolPromise } = require("../config/db");
const { notifyUser } = require("../services/notifyService");
const { sendTaskMail } = require("../services/taskMailService");
const logger = require("../utils/logger");
const { TaskMailEvent, TaskDueReminderStages, TaskStatus } = require("../constants/taskConstants");
const { goalAccessSql } = require("../utils/goalAccess");

/**
 * ============================================================
 * Task Due Reminder Job
 * Emails each task's owner before its Due Date, on the same timeline as
 * the Goal Tracker (jobs/goalDueReminderJob): once 5 days before and once
 * 2 days before (TaskDueReminderStages). Every open task counts: added by
 * the user, assigned by the CFO or a Reporting Manager, and project tasks.
 * Completed and deleted tasks get no reminder.
 *
 * Runs once a day on a cron schedule, and once at server start so a missed
 * day is caught up. A stage is due while the days left are inside its
 * window: the 5-day reminder for 3-5 days left, the 2-day reminder for 1-2
 * days left.
 *
 * Each reminder also creates an in-app notification. That row is how a
 * reminder is sent only once: a task is skipped when it already has one of
 * that type created inside the current window. If the Due Date is later
 * moved, the old row falls outside the new window and the reminder is sent
 * again for the new date.
 *
 * Config (backend .env):
 *   TASK_DUE_REMINDER_ENABLED  "false" turns the job off (default on)
 *   TASK_DUE_REMINDER_CRON     cron expression (default "0 9 * * *", 9:00 AM)
 *   TASK_DUE_REMINDER_TZ       time zone for the schedule (default Asia/Kolkata)
 * Emails also follow TASK_MAIL_REDIRECT_TO.
 * ============================================================
 */

const DEFAULT_CRON = "0 9 * * *";
const DEFAULT_TZ = "Asia/Kolkata";

let running = false;

const formatDate = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
};

/**
 * Tasks that are due the reminder of `stage` today: days left in
 * (minDaysLeft, stage.daysBefore], not Completed or deleted, owner active
 * with Task Tracker access, and no reminder of this type yet for the
 * current Due Date.
 */
const getTasksDueForStage = async (pool, stage, minDaysLeft) => {
  const result = await pool.request()
    .input("MaxDays", sql.Int, stage.daysBefore)
    .input("MinDays", sql.Int, minDaysLeft)
    .input("NotificationType", sql.NVarChar(50), stage.notificationType)
    .input("Completed", sql.NVarChar(20), TaskStatus.COMPLETED)
    .query(`
      SELECT t.TaskID, t.UserID, t.TaskName, t.DueDate,
             DATEDIFF(DAY, CAST(GETDATE() AS DATE), t.DueDate) AS DaysLeft
      FROM dbo.Tasks t
      INNER JOIN dbo.Users u ON u.UserID = t.UserID
      WHERE t.IsDeleted = 0
        AND t.Status <> @Completed
        AND u.IsActive = 1
        AND ${goalAccessSql("u")} -- Task Tracker users only (grade 303 and above)
        AND DATEDIFF(DAY, CAST(GETDATE() AS DATE), t.DueDate) > @MinDays
        AND DATEDIFF(DAY, CAST(GETDATE() AS DATE), t.DueDate) <= @MaxDays
        AND NOT EXISTS (
          SELECT 1
          FROM dbo.Notifications n
          WHERE n.UserId = t.UserID
            AND n.ReferenceType = 'Task'
            AND n.ReferenceId = t.TaskID
            AND n.NotificationType = @NotificationType
            AND n.CreatedAt >= DATEADD(DAY, -@MaxDays, CAST(t.DueDate AS DATETIME2))
        )
      ORDER BY t.DueDate, t.TaskID
    `);

  return result.recordset;
};

const sendReminder = async (pool, stage, task) => {
  const daysLeft = Number(task.DaysLeft);
  const dueDate = formatDate(task.DueDate);
  const dayText = `${daysLeft} day${daysLeft === 1 ? "" : "s"}`;

  // The notification row is the "already sent" record, so it goes first;
  // if it can't be saved, skip the email rather than resend it every day.
  const { notified } = await notifyUser(pool, {
    userId: task.UserID,
    title: "Task due date approaching",
    message: `Your task "${task.TaskName}" is due in ${dayText} (${dueDate}).`,
    type: stage.notificationType,
    referenceId: task.TaskID,
    referenceType: "Task",
  });

  if (!notified) {
    logger.error(`[TASK DUE REMINDER FAILED] task=${task.TaskID} stage=${stage.daysBefore}: notification not saved, email skipped.`);
    return false;
  }

  const { sent } = await sendTaskMail(TaskMailEvent.DUE_REMINDER, task.TaskID, { daysLeft });
  return sent;
};

/**
 * One pass over every stage. Never throws. Returns counts for logging.
 */
const runTaskDueReminders = async () => {
  if (running) {
    logger.warn("[TASK DUE REMINDER] Previous run still in progress, skipping this one.");
    return { skipped: true };
  }

  running = true;
  const summary = { reminders: 0, emailsSent: 0 };

  try {
    const pool = await poolPromise;
    const stages = [...TaskDueReminderStages].sort((a, b) => b.daysBefore - a.daysBefore);

    for (let i = 0; i < stages.length; i += 1) {
      const stage = stages[i];
      const minDaysLeft = stages[i + 1] ? stages[i + 1].daysBefore : 0;
      const tasks = await getTasksDueForStage(pool, stage, minDaysLeft);

      // One at a time so a large batch doesn't flood the mail server.
      for (const task of tasks) {
        try {
          summary.reminders += 1;
          if (await sendReminder(pool, stage, task)) summary.emailsSent += 1;
        } catch (error) {
          logger.error(`[TASK DUE REMINDER FAILED] task=${task.TaskID} stage=${stage.daysBefore}: ${error?.message || error}`);
        }
      }
    }

    logger.info(`[TASK DUE REMINDER] Run finished: ${summary.reminders} reminder(s), ${summary.emailsSent} email(s) sent.`);
  } catch (error) {
    logger.error(`[TASK DUE REMINDER FAILED] Run aborted: ${error?.message || error}`);
  } finally {
    running = false;
  }

  return summary;
};

/**
 * Schedule the daily run and do one run now. Call once from server.js.
 */
const startTaskDueReminderJob = () => {
  if (String(process.env.TASK_DUE_REMINDER_ENABLED || "").trim().toLowerCase() === "false") {
    logger.info("[TASK DUE REMINDER] Job is turned off (TASK_DUE_REMINDER_ENABLED=false).");
    return null;
  }

  const expression = String(process.env.TASK_DUE_REMINDER_CRON || "").trim() || DEFAULT_CRON;
  const timezone = String(process.env.TASK_DUE_REMINDER_TZ || "").trim() || DEFAULT_TZ;

  if (!cron.validate(expression)) {
    logger.error(`[TASK DUE REMINDER] Invalid TASK_DUE_REMINDER_CRON "${expression}"; job not scheduled.`);
    return null;
  }

  const task = cron.schedule(expression, runTaskDueReminders, { timezone });
  logger.info(`[TASK DUE REMINDER] Scheduled "${expression}" (${timezone}).`);

  runTaskDueReminders();
  return task;
};

module.exports = {
  runTaskDueReminders,
  startTaskDueReminderJob,
};
