export { createHaritoraX, HaritoraX } from "./HaritoraX.js";
export type { HaritoraXOptions } from "./HaritoraX.js";

export { HaritoraXError, SettingsWriteError, isHaritoraXError } from "./lib/errors.js";
export type { ErrorCode, ErrorContext } from "./lib/errors.js";
export { Logger } from "./lib/logging.js";
export type { LogSink } from "./lib/logging.js";

export type { Connection, Frame, ListOptions } from "./connections/contract.js";

export type * from "./types.js";

// runtime helpers consumers would otherwise hard-code
export { displayModelName, MODEL_DISPLAY_NAME } from "./types.js";
export { DONGLE_SLOTS, isDongleSlot } from "./protocol/endpoint/dongle.js";
export type { DongleSlot } from "./protocol/endpoint/dongle.js";
