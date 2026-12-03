import { registerAdapter } from "./registry.js";
import { resendAdapter } from "./resend/index.js";
import { sesAdapter } from "./ses/index.js";

registerAdapter(resendAdapter);
registerAdapter(sesAdapter);

export { getAdapter } from "./registry.js";
