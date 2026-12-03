import cron from 'node-cron';
import { autoPostService } from '../services/autoPostService';

const scheduleExpression = process.env.AUTOPOST_CRON ?? '0 */4 * * *';
const pollMinutes = Math.max(Number(process.env.AUTOPOST_POLL_MINUTES ?? 10), 1);

/**
 * Runs autopost queue on a cron so any due jobs (per-user intervals) fire regularly.
 */
export function scheduleAutoPostJob() {
  let running = false;
  const runDueJobs = async (label: string) => {
    if (running) return;
    running = true;
    try {
      const result = await autoPostService.runDueJobs();
      console.info(`[autopost] runDueJobs complete (${label})`, result);
    } catch (error) {
      console.error(`[autopost] runDueJobs failed (${label})`, error);
    } finally {
      running = false;
    }
  };

  cron.schedule(scheduleExpression, async () => {
    await runDueJobs('cron');
  });
  console.info(`[autopost] job scheduled (${scheduleExpression}).`);
  console.info(`[autopost] poll interval set (${pollMinutes}m).`);

  if (process.env.AUTOPOST_RUN_ON_STARTUP === 'true') {
    void runDueJobs('startup');
  }

  setInterval(() => {
    void runDueJobs('poll');
  }, pollMinutes * 60 * 1000);
}

function scheduleCarmarketReels() {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const result = await autoPostService.runDueCarmarketReel();
      if (result) console.info('[autopost] Car Market Place Reel run complete', result);
    } catch (error) {
      console.error('[autopost] Car Market Place Reel run failed', error instanceof Error ? error.message : 'Unknown error');
    } finally {
      running = false;
    }
  }
  setInterval(() => void tick(), 60_000).unref();
  void tick();
}

scheduleAutoPostJob();
scheduleCarmarketReels();
