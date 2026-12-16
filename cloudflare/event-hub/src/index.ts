import { createWorker, HubObjectBase } from "../hub/worker.ts";
import { config } from "./config.ts";

export class HubObject extends HubObjectBase {
  protected hubConfig() { return config; }
}

export default createWorker(config);
