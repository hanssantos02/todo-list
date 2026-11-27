import "./styles.css";
import { mountApp } from "./app.js";
import { syncConfig } from "./config.js";
import { createAuthController } from "./auth.js";

const config = syncConfig();
if (config) {
  mountApp({ sync: true, auth: createAuthController({ config }) });
} else {
  mountApp();
}
