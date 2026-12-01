export * from "./index.mts";
import { startRegistry } from "./index.mts";

if (import.meta.main) startRegistry();
