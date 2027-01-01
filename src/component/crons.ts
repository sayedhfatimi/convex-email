import { cronJobs } from "convex/server";
import { internal } from "./_generated/api.js";

/** Convex runs them in the component itself: the app has nothing to set up. */
const crons = cronJobs();

crons.interval(
  "look for received mail whose run was lost",
  { hours: 1 },
  internal.inbound.lookForLost,
  {},
);

export default crons;
