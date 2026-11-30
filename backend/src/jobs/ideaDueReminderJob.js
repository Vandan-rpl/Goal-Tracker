const cron = require("node-cron");
const { poolPromise } = require("../config/db");
const ideaModel = require("../models/ideaModel");
const { notifyUser } = require("../services/notifyService");
const { sendIdeaMail } = require("../services/ideaMailService");
const logger = require("../utils/logger");
const { formatDate } = require("../utils/ideaFormat");
const { IdeaMailEvent, IdeaDueReminderStages } = require("../constants/ideaConstants");

/**
 * ============================================================
 * Idea Due Reminder Job
 * Emails the submitter of each idea being implemented (Active / In
 * Implementation) before its Target Date, on the same timeline as the Goal
 * Tracker and Task Tracker: once 5 days before and once 2 days before
 * (IdeaDueReminderStages). Ideas with a closure request waiting get none.
 *
 * Runs once a day on a cron schedule, and once at server start so a missed
 * day is caught up. A stage is due while the days left are inside its
 * window: the 5-day reminder for 3-5 days left, the 2-day reminder for 1-2
 * days left.
 *
 * Each reminder also creates an in-app notification. That row is how a
 * reminder is sent only once (ideaModel.listIdeasDueForReminder skips an
 * idea that already has one of that type inside the current window). If an
 * extension moves the target date, the reminders are sent again for it.
 *
 * Config (backend .env):
 *   IDEA_DUE_REMINDER_ENABLED  "false" turns the job off (default on)
 *   IDEA_DUE_REMINDER_CRON     cron expression (default "0 9 * * *", 9:00 AM)
 *   IDEA_DUE_REMINDER_TZ       time zone for the schedule (default Asia/Kolkata)
 * Emails also follow IDEA_MAIL_ENABLED / IDEA_MAIL_REDIRECT_TO.
 * ============================================================
 */

const DEFAULT_CRON = "0 9 * * *";
const DEFAULT_TZ = "Asia/Kolkata";

let running = false;

const sendReminder = async (pool, stage, idea) => {
  const daysLeft = Number(idea.DaysLeft);
  const dayText = `${daysLeft} day${daysLeft === 1 ? "" : "s"}`;

  // The notification row is the "already sent" record, so it goes first;
  // if it can't be saved, skip the email rather than resend it every day.
  const { notified } = await notifyUser(pool, {
    userId: idea.UserID,
    title: "Idea target date approaching",
    message: `Your idea ${idea.IdeaNumber} "${idea.Title}" reaches its target date in ${dayText} (${formatDate(idea.TargetDate)}).`,
    type: stage.notificationType,
    referenceId: idea.IdeaID,
    referenceType: "Idea",
  });

  if (!notified) {
    logger.error(`[IDEA DUE REMINDER FAILED] idea=${idea.IdeaNumber} stage=${stage.daysBefore}: notification not saved, email skipped.`);
    return false;
  }

  const { sent } = await sendIdeaMail(IdeaMailEvent.DUE_REMINDER, { ideaId: idea.IdeaID, daysLeft });
  return sent;
};

/**
 * One pass over every stage. Never throws. Returns counts for logging.
 */
const runIdeaDueReminders = async () => {
  if (running) {
    logger.warn("[IDEA DUE REMINDER] Previous run still in progress, skipping this one.");
    return { skipped: true };
  }

  running = true;
  const summary = { reminders: 0, emailsSent: 0 };

  try {
    const pool = await poolPromise;
    const stages = [...IdeaDueReminderStages].sort((a, b) => b.daysBefore - a.daysBefore);

    for (let i = 0; i < stages.length; i += 1) {
      const stage = stages[i];
      const ideas = await ideaModel.listIdeasDueForReminder(pool, {
        maxDaysLeft: stage.daysBefore,
        minDaysLeft: stages[i + 1] ? stages[i + 1].daysBefore : 0,
        notificationType: stage.notificationType,
      });

      // One at a time so a large batch doesn't flood the mail server.
      for (const idea of ideas) {
        try {
          summary.reminders += 1;
          if (await sendReminder(pool, stage, idea)) summary.emailsSent += 1;
        } catch (error) {
          logger.error(`[IDEA DUE REMINDER FAILED] idea=${idea.IdeaNumber} stage=${stage.daysBefore}: ${error?.message || error}`);
        }
      }
    }

    logger.info(`[IDEA DUE REMINDER] Run finished: ${summary.reminders} reminder(s), ${summary.emailsSent} email(s) sent.`);
  } catch (error) {
    logger.error(`[IDEA DUE REMINDER FAILED] Run aborted: ${error?.message || error}`);
  } finally {
    running = false;
  }

  return summary;
};

/**
 * Schedule the daily run and do one run now. Call once from server.js.
 */
const startIdeaDueReminderJob = () => {
  if (String(process.env.IDEA_DUE_REMINDER_ENABLED || "").trim().toLowerCase() === "false") {
    logger.info("[IDEA DUE REMINDER] Job is turned off (IDEA_DUE_REMINDER_ENABLED=false).");
    return null;
  }

  const expression = String(process.env.IDEA_DUE_REMINDER_CRON || "").trim() || DEFAULT_CRON;
  const timezone = String(process.env.IDEA_DUE_REMINDER_TZ || "").trim() || DEFAULT_TZ;

  if (!cron.validate(expression)) {
    logger.error(`[IDEA DUE REMINDER] Invalid IDEA_DUE_REMINDER_CRON "${expression}"; job not scheduled.`);
    return null;
  }

  const task = cron.schedule(expression, runIdeaDueReminders, { timezone });
  logger.info(`[IDEA DUE REMINDER] Scheduled "${expression}" (${timezone}).`);

  runIdeaDueReminders();
  return task;
};

module.exports = {
  runIdeaDueReminders,
  startIdeaDueReminderJob,
};
