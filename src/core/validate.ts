import { HaritoraXError } from "../lib/errors.js";
import type { SensorAutoCorrection, TrackerSettings } from "../types.js";

const SENSOR_MODES = Object.freeze([1, 2]);
const FPS_MODES = Object.freeze([50, 100]);
const CORRECTIONS = Object.freeze(["accel", "gyro", "mag"]);

export function validateTrackerSettings(settings: TrackerSettings): TrackerSettings {
    if (!SENSOR_MODES.includes(settings.sensorMode)) {
        throw new HaritoraXError("NOT_SUPPORTED", `sensorMode must be 1 or 2, got ${String(settings.sensorMode)}`);
    }

    if (!FPS_MODES.includes(settings.fpsMode)) {
        throw new HaritoraXError("NOT_SUPPORTED", `fpsMode must be 50 or 100, got ${String(settings.fpsMode)}`);
    }

    if (!Array.isArray(settings.sensorAutoCorrection)) {
        throw new HaritoraXError("NOT_SUPPORTED", "sensorAutoCorrection must be an array");
    }

    for (const correction of settings.sensorAutoCorrection) {
        if (!CORRECTIONS.includes(correction)) {
            throw new HaritoraXError(
                "NOT_SUPPORTED",
                `sensorAutoCorrection entries must be "accel", "gyro" or "mag", got "${String(correction)}"`,
            );
        }
    }

    if (typeof settings.ankleMotionDetection !== "boolean") {
        throw new HaritoraXError(
            "NOT_SUPPORTED",
            `ankleMotionDetection must be a boolean, got ${String(settings.ankleMotionDetection)}`,
        );
    }

    return {
        sensorMode: settings.sensorMode,
        fpsMode: settings.fpsMode,
        sensorAutoCorrection: [...settings.sensorAutoCorrection] as SensorAutoCorrection[],
        ankleMotionDetection: settings.ankleMotionDetection,
    };
}
