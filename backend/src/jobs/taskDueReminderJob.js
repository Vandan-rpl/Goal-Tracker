const cron = require("node-cron");
const { sql, poolPromise } = require("../config/db");
const { notifyUser } = require("../services/notifyService");
const { sendTaskMail } = require("../services/taskMailService");
const logger = require("../utils/logger");
const { TaskMailEvent, TaskDueReminderStages, TaskStatus } = require("../constants/taskConstants");

/**
 * ============================================================
 * Task Due Reminder Job
 * Emails each task's owner before its Due Date, on the same timeline as
 * the Goal Tracker (jobs/goalDueReminderJob): once 5 days before and once
 * 2 days before (TaskDueReminderStages). Every open task counts: added by
 * the user, assigned by the CFO or a Reporting Manager, and project tasks.
 * Completed and deleted tasks get no reminder.
 *
 * Runs once a day on a cron schedule, and once at server start. A stage is
 * sent only on its exact day: the 5-day reminder when exactly 5 days are
 * left, the 2-day reminder when exactly 2 days are left. There is no
 * catch-up: a task created inside a stage's day after it ran, or a day the
 * server was down, gets no reminder for that stage.
 *
 * Each reminder also creates an in-app notification. That row is how a
 * reminder is sent only once (e.g. the 9 AM run and a restart on the same
 * day): a task is skipped when it already has one of that type created on
 * or after the stage's day for the current Due Date. If the Due Date is later
 * moved, the old row no longer counts and the reminder is sent again on the
 * new date's stage day.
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
 * Tasks that are due the reminder of `stage` today: exactly
 * stage.daysBefore days left, not Completed or deleted, owner active, and
 * no reminder of this type yet for the current Due Date.
 */
const getTasksDueForStage = async (pool, stage) => {
  const result = await pool.request()
    .input("Days", sql.Int, stage.daysBefore)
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
        AND DATEDIFF(DAY, CAST(GETDATE() AS DATE), t.DueDate) = @Days
        AND NOT EXISTS (
          SELECT 1
          FROM dbo.Notifications n
          WHERE n.UserId = t.UserID
            AND n.ReferenceType = 'Task'
            AND n.ReferenceId = t.TaskID
            AND n.NotificationType = @NotificationType
            AND n.CreatedAt >= DATEADD(DAY, -@Days, CAST(t.DueDate AS DATETIME2))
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
    for (const stage of TaskDueReminderStages) {
      const tasks = await getTasksDueForStage(pool, stage);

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
