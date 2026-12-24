import cron from "node-cron";
import { CourierSyncService } from "../modules/courier/courier.sync.service";

export const startCourierCron = () => {
  // For local runs against the live database: the live server already syncs.
  if (process.env.DISABLE_COURIER_CRON === "true") {
    console.log("Courier sync cron is off (DISABLE_COURIER_CRON)");
    return;
  }

  cron.schedule(
    "*/5 * * * *",
    async () => {
      console.log("🔄 Running courier sync cron...");

      try {
        await CourierSyncService.syncActiveCouriers();
      } catch (err) {
        console.error("❌ Courier cron failed:", err);
      }
    },
    {
      timezone: "Asia/Dhaka",
    },
  );
};