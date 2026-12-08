import { toByteArray as decodeBase64 } from "base64-js";
import { HaritoraXError } from "../../lib/errors.js";
import type { Emitter } from "../../lib/emitter.js";
import type { Logger } from "../../lib/logging.js";
import type { DeviceRegistry } from "../device-registry.js";
import type { ProtocolHandler } from "../protocol-handler.js";
import { decodeImuBytes, decodeRange } from "../../protocol/codec/imu.js";
import { modelFromFirmware, parseBattery, parseInfo, type ParsedInfo } from "../../protocol/codec/messages.js";
import {
    parseWiredButton,
    parseWiredState,
    splitWiredFloatImuBytes,
    splitWiredImuBytes,
    wiredSettingsCommands,
    type WiredImuBytes,
    type WiredState,
} from "../../protocol/endpoint/wired.js";
import type { ConnectionKind, DeviceSnapshot, SensorAutoCorrection, TrackerSettings } from "../../types.js";

const WIRED_SLOT = "0";

export interface WiredControllerOptions {
    emitter: Emitter;
    log: Logger;
    registry: DeviceRegistry;
    connectionKind: (endpointId: string) => ConnectionKind;
    write: (endpointId: string, command: string) => Promise<void>;
}

export class WiredController implements ProtocolHandler {
    readonly #emitter: Emitter;
    readonly #log: Logger;
    readonly #registry: DeviceRegistry;
    readonly #connectionKind: (endpointId: string) => ConnectionKind;
    readonly #write: (endpointId: string, command: string) => Promise<void>;
    readonly #states = new Map<string, WiredState>();
    readonly #infos = new Map<string, ParsedInfo>();
    readonly #batteryWaiters = new Map<
        string,
        { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();
    readonly #infoWaiters = new Map<
        string,
        { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();
    readonly #latencies = new Map<string, number>();
    readonly #pingWaiters = new Map<string, { settle: () => void; reject: (error: Error) => void }>();

    constructor(options: WiredControllerOptions) {
        this.#emitter = options.emitter;
        this.#log = options.log;
        this.#registry = options.registry;
        this.#connectionKind = options.connectionKind;
        this.#write = options.write;
    }

    handleFrame(endpointId: string, name: string, slot: string | undefined, payload: string, rawName?: string): void {
        if (slot) return;
        // `X:` is regular IMU frame, `x:` is float IMU frame (report_type 1)
        if (rawName === "x") {
            this.#onFloatImu(endpointId, payload);
            return;
        }

        // i still hate how IMU data used so many different identifiers, that made me go crazy back then i remember
        switch (name) {
            case "i":
                this.#onInfo(endpointId, payload);
                break;
            case "s":
                this.#onState(endpointId, payload);
                break;
            case "v":
                this.#onBattery(endpointId, payload);
                break;
            case "t":
                this.#onButton(endpointId, payload);
                break;
            case "x":
            case "p":
            case "r":
            case "e":
            case "f":
            case "h":
            case "g":
                this.#onImu(endpointId, payload);
                break;
        }
    }

    forgetEndpoint(endpointId: string): void {
        this.#states.delete(endpointId);
        this.#infos.delete(endpointId);
        this.#latencies.delete(endpointId);
        this.#rejectRefresh(this.#batteryWaiters, endpointId);
        this.#rejectRefresh(this.#infoWaiters, endpointId);
    }

    cancelPending(endpointId: string): void {
        this.#rejectRefresh(this.#batteryWaiters, endpointId);
        this.#rejectRefresh(this.#infoWaiters, endpointId);
        this.#rejectPing(endpointId);
    }

    dispose(): void {
        for (const endpointId of this.#batteryWaiters.keys()) this.#rejectRefresh(this.#batteryWaiters, endpointId);
        for (const endpointId of this.#infoWaiters.keys()) this.#rejectRefresh(this.#infoWaiters, endpointId);
        for (const endpointId of [...this.#pingWaiters.keys()]) this.#rejectPing(endpointId);
        this.#states.clear();
        this.#infos.clear();
        this.#latencies.clear();
    }

    async refreshTracker(endpointId: string): Promise<void> {
        await this.#requestRefresh(endpointId, "v", this.#batteryWaiters);
        await this.#requestRefresh(endpointId, "i", this.#infoWaiters);
    }

    // unconfirmed if this is correct, this is purely from firmware findings and not a live capture (i don't have wired trackers)
    refreshLatency(endpointId: string): Promise<number> {
        if (this.#pingWaiters.has(endpointId))
            throw new HaritoraXError("BUSY", `A latency refresh is already in progress for ${endpointId}`);

        return new Promise<number>((resolve, reject) => {
            const startedAt = performance.now();
            const timer = setTimeout(() => {
                if (this.#pingWaiters.get(endpointId)?.settle !== settle) return;
                this.#pingWaiters.delete(endpointId);
                reject(new HaritoraXError("TIMEOUT", `Latency refresh timed out for ${endpointId}`));
            }, 3_000);

            const settle = (): void => {
                clearTimeout(timer);
                this.#pingWaiters.delete(endpointId);
                const latency = performance.now() - startedAt;
                this.#latencies.set(endpointId, latency);
                resolve(latency);
            };

            this.#pingWaiters.set(endpointId, { settle, reject });
            this.#write(endpointId, "report send status\n").catch((error: unknown) => {
                clearTimeout(timer);
                this.#pingWaiters.delete(endpointId);
                reject(toError(error));
            });
        });
    }

    getLatency(endpointId: string): number | undefined {
        return this.#latencies.get(endpointId);
    }

    async setSettings(endpointIds: readonly string[], settings: TrackerSettings): Promise<void> {
        const commands = wiredSettingsCommands(settings);

        for (const endpointId of endpointIds) {
            for (const command of commands) await this.#write(endpointId, command);
        }

        for (const device of this.#registry.listDevices()) {
            if (device.model === "wired" && endpointIds.includes(device.endpointId)) {
                this.#registry.setSettings(device.deviceId, settings);
            }
        }

        this.#log.info(`Applied wired settings to ${endpointIds.length} endpoint(s)`);
    }

    #onInfo(endpointId: string, payload: string): void {
        const info = parseInfo(payload);
        if (!info || !info.serialNumber) throw new HaritoraXError("DECODE_FAILED", "Invalid wired info frame");

        this.#infos.set(endpointId, info);

        const state = this.#states.get(endpointId);
        if (state) this.#register(endpointId, info, state);
        this.#resolveRefresh(this.#infoWaiters, endpointId);
        this.#pingWaiters.get(endpointId)?.settle();
    }

    #onState(endpointId: string, payload: string): void {
        const state = parseWiredState(payload);
        if (!state) throw new HaritoraXError("DECODE_FAILED", "Invalid wired state frame");

        this.#states.set(endpointId, state);

        this.#pingWaiters.get(endpointId)?.settle();

        const device = this.#registry.deviceAt(endpointId, WIRED_SLOT);
        if (device) {
            this.#registry.setTrackers(device.deviceId, state.parts);
            this.#applyMag(device.deviceId, state);
            this.#applyState(device, state);
            return;
        }

        const info = this.#infos.get(endpointId);
        if (info) this.#register(endpointId, info, state);
    }

    #register(endpointId: string, info: ParsedInfo, state: WiredState): void {
        const device = this.#registry.register(
            {
                deviceId: info.serialNumber,
                endpointId,
                slot: WIRED_SLOT,
                model: modelFromFirmware(info.model),
                firmwareModel: info.model,
                version: info.version,
                reportedImuCount: info.imuCount,
                connection: this.#connectionKind(endpointId),
                parts: state.parts,
                comm: info.comm,
                commNext: info.commNext,
            },
            false,
        );
        if (device.endpointId !== endpointId) return;

        this.#applyMag(device.deviceId, state);
        this.#applyState(device, state);
    }

    #onBattery(endpointId: string, payload: string): void {
        const parsed = parseBattery(payload);
        if (!parsed) throw new HaritoraXError("DECODE_FAILED", "Invalid wired battery frame");

        const device = this.#registry.deviceAt(endpointId, WIRED_SLOT);
        if (!device) return;

        this.#registry.setBattery(device.deviceId, {
            deviceId: device.deviceId,
            level: parsed.level,
            voltage: parsed.voltage,
            chargeStatus: parsed.chargeStatus,
            timestamp: Date.now(),
        });
        this.#resolveRefresh(this.#batteryWaiters, endpointId);
    }

    #requestRefresh(
        endpointId: string,
        identifier: "v" | "a" | "i",
        waiters: Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>,
    ): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                waiters.delete(endpointId);
                reject(new HaritoraXError("TIMEOUT", `Timed out refreshing wired ${identifier} data from ${endpointId}`));
            }, 3_000);

            waiters.set(endpointId, { resolve, reject, timer });
            this.#write(endpointId, `${identifier}:`).catch((error: unknown) => {
                clearTimeout(timer);
                waiters.delete(endpointId);
                reject(toError(error));
            });
        });
    }

    #rejectPing(endpointId: string): void {
        const waiter = this.#pingWaiters.get(endpointId);
        if (!waiter) return;
        this.#pingWaiters.delete(endpointId);
        waiter.reject(new HaritoraXError("NOT_CONNECTED", `${endpointId} disconnected`));
    }

    #resolveRefresh(
        waiters: Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>,
        endpointId: string,
    ): void {
        const waiter = waiters.get(endpointId);
        if (!waiter) return;

        clearTimeout(waiter.timer);
        waiters.delete(endpointId);
        waiter.resolve();
    }

    #rejectRefresh(
        waiters: Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>,
        endpointId: string,
    ): void {
        const waiter = waiters.get(endpointId);
        if (!waiter) return;

        clearTimeout(waiter.timer);
        waiters.delete(endpointId);
        waiter.reject(new HaritoraXError("NOT_CONNECTED", `${endpointId} disconnected`));
    }

    #onButton(endpointId: string, payload: string): void {
        const button = parseWiredButton(payload);
        if (!button) return;

        const device = this.#registry.deviceAt(endpointId, WIRED_SLOT);
        if (!device) return;

        this.#emitter.emit("button", { deviceId: device.deviceId, button });
    }

    #onImu(endpointId: string, payload: string): void {
        const input = this.#registry.registrationAt(endpointId, WIRED_SLOT);
        if (!input) return;

        const parts = this.#states.get(endpointId)?.parts ?? input.parts;
        const slices = splitWiredImuBytes(decodeBase64(payload), parts.length);
        if (slices.length === 0) throw new HaritoraXError("DECODE_FAILED", "Invalid wired IMU frame");

        const device = this.#registry.deviceAt(endpointId, WIRED_SLOT) ?? this.#registry.register({ ...input, parts });
        this.#emitImu(device, slices);
    }

    #onFloatImu(endpointId: string, payload: string): void {
        const input = this.#registry.registrationAt(endpointId, WIRED_SLOT);
        if (!input) return;

        const parts = this.#states.get(endpointId)?.parts ?? input.parts;
        const slices = splitWiredFloatImuBytes(decodeBase64(payload), parts.length);
        if (slices.length === 0) throw new HaritoraXError("DECODE_FAILED", "Invalid wired IMU frame");

        const device = this.#registry.deviceAt(endpointId, WIRED_SLOT) ?? this.#registry.register({ ...input, parts });
        this.#emitImu(device, slices);
    }

    #emitImu(device: DeviceSnapshot, slices: readonly WiredImuBytes[]): void {
        for (const slice of slices) {
            const tracker = device.trackers[slice.index];
            if (!tracker) continue;

            const decoded = decodeImuBytes(slice.payload, device.model);
            if (!decoded || !this.#registry.trackerSeen(tracker.trackerId)) continue;

            const range = decodeRange(device.model, slice.range);

            this.#emitter.emit("imu", {
                trackerId: tracker.trackerId,
                deviceId: device.deviceId,
                bodyPart: tracker.bodyPart,
                role: "single",
                rotation: decoded.rotation,
                acceleration: decoded.acceleration,
                ...(range === undefined ? {} : { range }),
                timestamp: Date.now(),
            });
        }
    }

    #applyState(device: DeviceSnapshot, state: WiredState): void {
        const current = device.settings;
        const correction = state.dcalFlags;
        const sensorAutoCorrection: SensorAutoCorrection[] =
            correction === undefined
                ? (current?.sensorAutoCorrection ?? [])
                : (["accel", "gyro", "mag"] as const).filter((_, i) => correction & (1 << i));

        const settings: TrackerSettings = {
            sensorMode: state.imuMode === undefined ? (current?.sensorMode ?? 1) : state.imuMode === 2 ? 1 : 2,
            fpsMode: state.speedMode === undefined ? (current?.fpsMode ?? 100) : state.speedMode === 1 ? 50 : 100,
            sensorAutoCorrection,
            ankleMotionDetection: current?.ankleMotionDetection ?? false,
        };

        this.#registry.setSettings(device.deviceId, settings);
    }

    #applyMag(deviceId: string, state: WiredState): void {
        for (const [i, status] of state.magStatuses.entries()) {
            if (status === undefined) continue;
            this.#registry.setMag(`${deviceId}:${i}`, status);
        }
    }
}

function toError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}
