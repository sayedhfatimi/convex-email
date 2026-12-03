import workpool from "@convex-dev/workpool/convex.config";
import { defineComponent } from "convex/server";

const component = defineComponent("email");
component.use(workpool, { name: "transactional" });
component.use(workpool, { name: "bulk" });
component.use(workpool, { name: "callbacks" });

export default component;
