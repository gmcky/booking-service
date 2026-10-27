import dotenv from "dotenv";
import { cleanEnv } from "envalid";
import { envSpecs } from "./env.schema.js";

dotenv.config({ quiet: process.env.DOTENV_LOGS !== "true" });

// envalid treats a missing NODE_ENV as production when applying devDefault,
// but the app's own default is development.
export const env = cleanEnv(
  { ...process.env, NODE_ENV: process.env.NODE_ENV ?? "development" },
  envSpecs,
);
