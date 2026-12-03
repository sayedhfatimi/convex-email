import { defineApp } from "convex/server";
import email from "../../src/component/convex.config.js";

const app = defineApp();
app.use(email);

export default app;
