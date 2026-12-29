// src/utils/cron.ts
import cron from "node-cron";
import { managedTask, registerStop } from "../operations/infrastructure";

export interface CronJobOptions {
  name: string;
  schedule: string;      // format cron (ex: "0 * * * *")
  handler: () => Promise<void>;
}

export function registerCronJob(options: CronJobOptions) {
  const { name, schedule, handler } = options;

  const task = managedTask(async () => {
    const startedAt = new Date();
    console.log(`⏰ [${name}] Démarrage à ${startedAt.toISOString()}`);

    try {
      await handler();
      const finishedAt = new Date();
      const duration = finishedAt.getTime() - startedAt.getTime();
      console.log(`✅ [${name}] Terminé en ${duration}ms`);
    } catch {
      console.error(`❌ [${name}] Exécution indisponible.`);
    }
  });
  const scheduled = cron.schedule(schedule, () => task.run());
  registerStop(async () => { scheduled.stop(); scheduled.destroy(); await task.stop(); });

  console.log(`📅 Job enregistré : ${name} (${schedule})`);
}
