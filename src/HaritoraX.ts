import { HaritoraXError } from "./lib/errors.js";
import { Logger, type LogSink } from "./lib/logging.js";
import { Emitter } from "./lib/emitter.js";
import { copyDeviceSnapshot, copyTrackerSnapshot, DeviceRegistry } from "./core/device-registry.js";
import { validateTrackerSettings } from "./core/validate.js";
import { DongleController } from "./core/controller/dongle-controller.js";
import { WiredController } from "./core/controller/wired-controller.js";
import { BleController } from "./core/controller/ble-controller.js";
import type { ProtocolHandler } from "./core/protocol-handler.js";
import { asciiEncode, parseIdentifier, parseLine } from "./protocol/codec/framing.js";
import type { BleCharacteristic } from "./protocol/endpoint/ble.js";
import { bodyPartBaseLocked, baseLockRemovedIn } from "./protocol/firmware.js";
import type { Connection, Frame, ListOptions } from "./connections/contract.js";
import type {
    BodyPart,
    ConnectionKind,
    EndpointDescriptor,
    DisconnectReason,
    EventHandler,
    Events,
    LogLevel,
    DeviceSnapshot,
    RefreshOptions,
    TrackerSnapshot,
    TrackerSettings,
    SettingsApplyResult,
    Unsubscribe,
    HaritoraXErrorEvent,
} from "./types.js";
import { DongleSlot } from "./index.js";

export class HaritoraX {
    readonly #emitter = new Emitter();
    readonly #log: Logger;
    readonly #connections: Connection[];
    readonly #registry: DeviceRegistry;
    readonly #dongle: DongleController;
    readonly #wired: WiredController;
    readonly #ble: BleController;
    readonly #handlers = new Map<string, ProtocolHandler>();

    #endpoints: EndpointDescriptor[] = [];
    #endpointsViewCache: readonly Readonly<EndpointDescriptor>[] | undefined;
    readonly #endpointOwners = new Map<string, Connection>();
    readonly #open = new Set<string>();
    readonly #openingEndpoints = new Set<string>();
    readonly #lostWhileOpening = new Set<string>();
    readonly #subscriptions: Unsubscribe[] = [];
    readonly #endpointOperations = new Map<string, Promise<unknown>>();

    #scanController: AbortController | undefined;
    #scanning: Promise<EndpointDescriptor[]> | undefined;
    #scanGeneration = 0;
    #disposed = false;
    #disposal: Promise<void> | undefined;

    constructor(options: HaritoraXOptions = {}) {
        this.#connections = options.connections ?? [];
        this.#log = options.logger ?? new Logger(options.logLevel ?? "info");
        this.#subscriptions.push(
            this.#log.onEntry((entry) => {
                let sinkError: Error | undefined;
                try {
                    if (options.onLog) {
                        const result: unknown = options.onLog(entry);
                        void Promise.resolve(result).catch((error: unknown) => {
                            if (!this.#disposed) this.#emitter.emit("error", { error: toError(error), operation: "log" });
                        });
                    } else if (!options.logger) console.log(`[${entry.level}] ${entry.message}`);
                } catch (error) {
                    sinkError = toError(error);
                }

                this.#emitter.emit("log", entry);
                if (sinkError) this.#emitter.emit("error", { error: sinkError });
            }),
        );
        this.#emitter.setErrorHandler((event, error) => {
            if (event === "error" || this.#disposed) return;
            this.#emitter.emit("error", { error: toError(error), operation: `listener:${event}` });
        });

        const connectionKind = (endpointId: string): ConnectionKind => this.#endpointOwners.get(endpointId)?.kind ?? "serial";

        this.#registry = new DeviceRegistry({
            emitter: this.#emitter,
            log: this.#log,
            bleTrackerTimeoutMs: options.bleTrackerTimeoutMs,
            devicesEventPayload: options.devicesEventPayload,
        });
        this.#dongle = new DongleController({
            emitter: this.#emitter,
            log: this.#log,
            registry: this.#registry,
            isOpen: (endpointId) => !this.#disposed && this.#open.has(endpointId),
            connectionKind,
            hasBlePeer: (deviceId) =>
                this.#endpoints.some(
                    (endpoint) =>
                        endpoint.connection === "ble" &&
                        this.#openingEndpoints.has(endpoint.id) &&
                        endpointNameHasSerial(endpoint.displayName, deviceId),
                ),
            write: (endpointId, command) => this.#writeCommand(endpointId, command),
            onChannel: (endpointId, channel) => this.#applyChannel(endpointId, channel),
            buttonDebounceMs: options.buttonDebounceMs,
            pairingTimeoutMs: options.pairingTimeoutMs,
        });
        this.#wired = new WiredController({
            emitter: this.#emitter,
            log: this.#log,
            registry: this.#registry,
            connectionKind,
            write: (endpointId, command) => this.#writeCommand(endpointId, command),
        });
        this.#ble = new BleController({
            emitter: this.#emitter,
            log: this.#log,
            registry: this.#registry,
            connectionKind,
            write: (endpointId, characteristic, data) => this.#writeBleCommand(endpointId, characteristic, data),
            read: (endpointId, characteristic) => this.#readBleCommand(endpointId, characteristic),
            buttonDebounceMs: options.buttonDebounceMs,
        });

        for (const connection of this.#connections) {
            this.#subscriptions.push(connection.onData((frame) => this.#onFrame(frame)));
            if (connection.onError) {
                this.#subscriptions.push(
                    connection.onError((event) => {
                        if (!this.#disposed) this.#emitter.emit("error", { ...event, connection: connection.kind });
                    }),
                );
            }
            this.#subscriptions.push(connection.onLost((endpointId, reason) => this.#onLost(endpointId, reason)));
            if (connection.kind === "ble" && connection.onRssi) {
                this.#subscriptions.push(
                    connection.onRssi((endpointId, rssi) => {
                        this.#onBleRssi(endpointId, rssi);
                    }),
                );
            }
        }
    }

    /*
     * device discovery and connection
     */

    // check what endpoints every connection can see, serial ports and BLE peripherals
    discover(options?: ListOptions): Promise<EndpointDescriptor[]> {
        if (this.#disposed || options?.signal?.aborted) return Promise.resolve(this.getEndpoints());
        if (this.#scanning) return this.#scanning.then(() => this.getEndpoints());

        const controller = new AbortController();
        const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
        const generation = ++this.#scanGeneration;
        this.#scanController = controller;

        const done = this.#scan(signal, generation, options).finally(() => {
            if (this.#scanning === done) {
                this.#scanning = undefined;
                if (this.#scanController === controller) this.#scanController = undefined;
            }
        });

        this.#scanning = done;
        return done.then(() => this.getEndpoints());
    }

    async #scan(signal: AbortSignal, generation: number, options?: ListOptions): Promise<EndpointDescriptor[]> {
        const failures: Error[] = [];
        const scanning = Promise.all(
            this.#connections.map(async (connection) => {
                try {
                    return { connection, found: await connection.list({ ...options, signal }) };
                } catch (error) {
                    if (signal.aborted) return { connection, found: [] as EndpointDescriptor[] };
                    const failure = toError(error);
                    failures.push(failure);
                    this.#log.error(`Discovery failed for "${connection.kind}"`, { error: String(error) });
                    this.#emitter.emit("error", {
                        ...(failure instanceof HaritoraXError ? failure.context : {}),
                        error: failure,
                        connection: connection.kind,
                        operation: "discover",
                    });
                    return { connection, found: [] as EndpointDescriptor[] };
                }
            }),
        );
        const results = await raceWithAbort(scanning, signal);
        if (!results || signal.aborted || this.#disposed || generation !== this.#scanGeneration) return this.getEndpoints();
        if (this.#connections.length > 0 && failures.length === this.#connections.length) {
            throw new HaritoraXError("CONNECTION_FAILED", "Discovery failed for every configured connection", {
                cause: new AggregateError(failures),
            });
        }

        const merged = new Map<string, EndpointDescriptor>();

        // allow previous endpoints to show in list if still open, else they can't be disconected with disconnect() and will never show up in discover() again
        const previousOwners = new Map(this.#endpointOwners);
        const previousHandlers = new Map(this.#handlers);
        this.#endpointOwners.clear();
        this.#handlers.clear();

        for (const endpointId of new Set([...this.#open, ...this.#openingEndpoints])) {
            const previous = this.#endpoints.find((descriptor) => descriptor.id === endpointId);
            if (previous) merged.set(endpointId, previous);

            const owner = previousOwners.get(endpointId);
            const handler = previousHandlers.get(endpointId);

            if (owner) this.#endpointOwners.set(endpointId, owner);
            if (handler) this.#handlers.set(endpointId, handler);
        }

        if (options?.targetEndpointId) {
            for (const previous of this.#endpoints) {
                if (previous.id === options.targetEndpointId || merged.has(previous.id)) continue;

                merged.set(previous.id, previous);
                const owner = previousOwners.get(previous.id);
                const handler = previousHandlers.get(previous.id);

                if (owner) this.#endpointOwners.set(previous.id, owner);
                if (handler) this.#handlers.set(previous.id, handler);
            }
        }

        for (const { connection, found } of results) {
            for (const descriptor of found) {
                merged.set(descriptor.id, descriptor);
                this.#endpointOwners.set(descriptor.id, connection);

                const handler =
                    descriptor.connection === "ble" ? this.#ble : descriptor.model === "wired" ? this.#wired : this.#dongle;

                this.#handlers.set(descriptor.id, handler);
            }
        }

        for (const endpointId of merged.keys()) {
            const owner = this.#endpointOwners.get(endpointId) ?? previousOwners.get(endpointId);
            const handler = this.#handlers.get(endpointId) ?? previousHandlers.get(endpointId);
            if (owner) this.#endpointOwners.set(endpointId, owner);
            if (handler) this.#handlers.set(endpointId, handler);
        }

        this.#endpoints = [...merged.values()];
        this.#endpointsViewCache = undefined;

        this.#log.info(`Discovered ${this.#endpoints.length} endpoint(s)`, {
            ids: this.#endpoints.map((descriptor) => descriptor.id).join(","),
        });

        return this.getEndpoints();
    }

    stopDiscovery(): Promise<void> {
        this.#scanGeneration++;
        this.#scanController?.abort();
        this.#scanController = undefined;
        const scanning = this.#scanning;
        this.#scanning = undefined;
        return scanning?.then(() => undefined) ?? Promise.resolve();
    }

    getEndpoints(): EndpointDescriptor[] {
        return this.#endpoints.map((endpoint) => ({ ...endpoint }));
    }

    getEndpointsView(): readonly Readonly<EndpointDescriptor>[] {
        this.#endpointsViewCache ??= Object.freeze(this.#endpoints.map((endpoint) => Object.freeze({ ...endpoint })));
        return this.#endpointsViewCache;
    }

    getDevices(): DeviceSnapshot[] {
        return this.#registry.listDevices().map(copyDeviceSnapshot);
    }

    getDevice(deviceId: string): DeviceSnapshot | undefined {
        const device = this.#registry.getDevice(deviceId);
        return device ? copyDeviceSnapshot(device) : undefined;
    }

    getDevicesView(): readonly DeviceSnapshot[] {
        return this.#registry.listDevices();
    }

    getDeviceView(deviceId: string): DeviceSnapshot | undefined {
        return this.#registry.getDevice(deviceId);
    }

    getTrackers(): TrackerSnapshot[] {
        return this.#registry.listTrackers().map(copyTrackerSnapshot);
    }

    getTracker(trackerId: string): TrackerSnapshot | undefined {
        const tracker = this.#registry.getTracker(trackerId);
        return tracker ? copyTrackerSnapshot(tracker) : undefined;
    }

    getBodyPart(trackerId: string): BodyPart | undefined {
        return this.#registry.getBodyPart(trackerId);
    }

    /*
     * device control
     */

    setSettings(deviceId: string, settings: TrackerSettings): Promise<SettingsApplyResult> {
        const device = this.#registry.getDevice(deviceId);
        if (!device) return Promise.reject(new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${deviceId}"`));
        return this.#withEndpointOperation(device.endpointId, async () => {
            const current = this.#registry.getDevice(deviceId);
            if (!current) throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${deviceId}"`);
            if (!this.#open.has(current.endpointId))
                throw new HaritoraXError("NOT_CONNECTED", `${current.endpointId} is not connected`);

            const validated = validateTrackerSettings(settings);

            if (current.connection === "ble") return this.#ble.setSettings(current.endpointId, validated);
            if (current.model === "wired") {
                await this.#wired.setSettings([current.endpointId], validated);
                return { applied: [], unsupported: [] };
            }
            await this.#dongle.setSettings(current.endpointId, current.slot, validated);
            return { applied: [], unsupported: [] };
        });
    }

    /*
     * dongle control
     */

    getChannel(endpointId: string): number | undefined {
        return this.#dongle.getChannel(endpointId);
    }

    #isWiredEndpoint(endpointId: string): boolean {
        const descriptor = this.#endpoints.find((endpoint) => endpoint.id === endpointId);
        if (descriptor?.model === "wired") return true;
        return this.#registry.deviceAt(endpointId, "0")?.model === "wired";
    }

    setChannel(endpointId: string, channel: number): Promise<void> {
        return this.#withEndpointOperation(endpointId, () => this.#dongle.setChannel(endpointId, channel));
    }

    pair(endpointId: string, slot: DongleSlot | number): Promise<void> {
        return this.#withEndpointOperation(endpointId, () => this.#dongle.pair(endpointId, slot));
    }

    unpair(endpointId: string, slot: DongleSlot | number): Promise<void> {
        return this.#withEndpointOperation(endpointId, () => this.#dongle.unpair(endpointId, slot));
    }

    getDongleVersion(endpointId: string): string | undefined {
        return this.#dongle.getDongleVersion(endpointId);
    }

    /*
     * device control
     */

    getLatency(endpointId: string): number | undefined;
    getLatency(endpointId: string, options: RefreshOptions): Promise<number>;
    getLatency(endpointId: string, options?: RefreshOptions): number | undefined | Promise<number> {
        if (options?.force) {
            if (this.#endpointOwners.get(endpointId)?.kind === "ble")
                return this.#withEndpointOperation(endpointId, () => this.#ble.refreshLatency(endpointId));
            if (this.#isWiredEndpoint(endpointId))
                return this.#withEndpointOperation(endpointId, () => this.#wired.refreshLatency(endpointId));
            return this.#withEndpointOperation(endpointId, () => this.#dongle.refreshLatency(endpointId));
        }

        if (this.#endpointOwners.get(endpointId)?.kind === "ble") return this.#ble.getLatency(endpointId);
        if (this.#isWiredEndpoint(endpointId)) return this.#wired.getLatency(endpointId);
        return this.#dongle.getLatency(endpointId);
    }

    refreshTracker(trackerId: string): Promise<DeviceSnapshot> {
        const tracker = this.#registry.getTracker(trackerId);
        if (!tracker) return Promise.reject(new HaritoraXError("DEVICE_NOT_FOUND", `Unknown tracker "${trackerId}"`));
        return this.#withEndpointOperation(tracker.endpointId, async () => {
            const current = this.#registry.getTracker(trackerId);
            if (!current) throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown tracker "${trackerId}"`);

            const device = this.#registry.getDevice(current.deviceId);
            if (!device) throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${current.deviceId}"`);

            if (!this.#open.has(device.endpointId))
                throw new HaritoraXError("NOT_CONNECTED", `${device.endpointId} is not connected`);

            if (device.connection === "ble") {
                const connection = this.#endpointOwners.get(device.endpointId);
                const readRssi = connection?.readRssi ? () => connection.readRssi!(device.endpointId) : undefined;
                await this.#ble.refreshTracker(device.endpointId, readRssi, (rssi) => this.#onBleRssi(device.endpointId, rssi));
            } else if (device.model === "wired" && device.connection === "serial") {
                await this.#wired.refreshTracker(device.endpointId);
            } else {
                await this.#dongle.refreshTracker(device.endpointId, device.slot);
            }

            const refreshed = this.#registry.getDevice(current.deviceId);
            if (!refreshed) throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${current.deviceId}"`);
            return copyDeviceSnapshot(refreshed);
        });
    }

    setBodyPart(deviceId: string, bodyPart: BodyPart): Promise<void> {
        const device = this.#registry.getDevice(deviceId);
        if (!device) return Promise.reject(new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${deviceId}"`));
        return this.#withEndpointOperation(device.endpointId, async () => {
            const current = this.#registry.getDevice(deviceId);
            if (!current) throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${deviceId}"`);

            if (current.model === "wired")
                throw new HaritoraXError("NOT_SUPPORTED", "Wired trackers get their body parts from the order of their sensors");
            if (!this.#open.has(current.endpointId))
                throw new HaritoraXError("NOT_CONNECTED", `${current.endpointId} is not connected`);

            if (bodyPartBaseLocked(current.model, current.version, current.deviceId) === true) {
                throw new HaritoraXError(
                    "NOT_SUPPORTED",
                    `${current.deviceId} is a base tracker and keeps its body part on firmware ${current.version}. Update the tracker firmware to ${baseLockRemovedIn(current.model)} or newer to reassign it`,
                );
            }

            if (current.connection === "ble") await this.#ble.setBodyPart(current.endpointId, bodyPart);
            else await this.#dongle.setBodyPart(current.endpointId, current.slot, bodyPart);
        });
    }

    powerOff(deviceId: string): Promise<void> {
        const device = this.#registry.getDevice(deviceId);
        if (!device) return Promise.reject(new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${deviceId}"`));
        return this.#withEndpointOperation(device.endpointId, async () => {
            const current = this.#registry.getDevice(deviceId);
            if (!current) throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${deviceId}"`);

            if (current.model === "wired")
                throw new HaritoraXError("NOT_SUPPORTED", "Power-off is not supported for wired devices");
            if (!this.#open.has(current.endpointId))
                throw new HaritoraXError("NOT_CONNECTED", `${current.endpointId} is not connected`);

            if (current.connection === "ble") await this.#ble.powerOff(current.endpointId);
            else await this.#dongle.powerOff(current.endpointId, current.slot);
            this.#log.info(`Sent power-off command to ${deviceId}`);
        });
    }

    switchCommunication(deviceId: string, mode: "ble" | "serial"): Promise<void> {
        const device = this.#registry.getDevice(deviceId);
        if (!device) return Promise.reject(new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${deviceId}"`));
        return this.#withEndpointOperation(device.endpointId, async () => {
            const current = this.#registry.getDevice(deviceId);
            if (!current) throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown device "${deviceId}"`);

            if (current.model === "wired")
                throw new HaritoraXError("NOT_SUPPORTED", "Switching communication is not supported for wired devices");
            if (!this.#open.has(current.endpointId))
                throw new HaritoraXError("NOT_CONNECTED", `${current.endpointId} is not connected`);

            if (current.connection === "ble") {
                if (mode === "ble") throw new HaritoraXError("NOT_SUPPORTED", "This tracker is already on BLE communication");
                await this.#ble.switchCommunication(current.endpointId);
            } else {
                if (mode === "serial")
                    throw new HaritoraXError("NOT_SUPPORTED", "This tracker is already on serial communication");
                await this.#dongle.switchCommunication(current.endpointId, current.slot);
            }

            this.#log.info(`Switching ${deviceId} to ${mode}`);
        });
    }

    async connect(endpointId: string): Promise<void> {
        return this.#withEndpointOperation(endpointId, async () => {
            if (this.#disposed) throw new HaritoraXError("NOT_CONNECTED", "HaritoraX has been disposed");
            const connection = this.#endpointOwners.get(endpointId);
            if (!connection) {
                throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown endpoint "${endpointId}", call discover() first`);
            }

            if (this.#open.has(endpointId)) return;

            this.#openingEndpoints.add(endpointId);
            try {
                await connection.open(endpointId);
            } catch (error) {
                await connection.close(endpointId).catch((closeError: unknown) => {
                    this.#reportEndpointError(endpointId, "close", closeError);
                });
                this.#forgetEndpointState(endpointId, "error");
                this.#lostWhileOpening.delete(endpointId);
                throw error;
            } finally {
                this.#openingEndpoints.delete(endpointId);
            }

            if (this.#lostWhileOpening.delete(endpointId)) {
                await connection.close(endpointId).catch((error: unknown) => {
                    this.#reportEndpointError(endpointId, "close", error);
                });
                this.#forgetEndpointState(endpointId, "remote");
                throw new HaritoraXError("CONNECTION_FAILED", `Lost ${endpointId} while the connection was starting`);
            }
            if (this.#disposed) {
                await connection.close(endpointId);
                return;
            }
            this.#open.add(endpointId);

            const descriptor = this.#endpoints.find((endpoint) => endpoint.id === endpointId);
            if (descriptor?.connection === "ble") {
                try {
                    await this.#ble.start(endpointId);
                } catch (error) {
                    await connection.close(endpointId).catch((closeError: unknown) => {
                        this.#reportEndpointError(endpointId, "close", closeError);
                    });
                    if (this.#open.delete(endpointId)) this.#dropEndpoint(endpointId, "error");
                    throw error;
                }
            }

            this.#emitter.emit("endpoint:connected", {
                endpointId,
                connection: connection.kind,
                displayName: descriptor?.displayName ?? endpointId,
            });
            this.#log.info(`Connected ${endpointId}`);
        });
    }

    async disconnect(endpointId: string): Promise<void> {
        this.#cancelPendingWork(endpointId);
        return this.#withEndpointOperation(endpointId, async () => {
            if (!this.#open.has(endpointId)) return;

            try {
                await this.#endpointOwners.get(endpointId)?.close(endpointId);
            } finally {
                if (this.#open.delete(endpointId)) this.#dropEndpoint(endpointId, "requested");
            }
            this.#log.info(`Disconnected ${endpointId}`);
        });
    }

    /*
     * listeners and disposal
     */

    dispose(): Promise<void> {
        if (this.#disposal) return this.#disposal;
        this.#disposed = true;
        this.#disposal = this.#disposeInternal();
        return this.#disposal;
    }

    async #disposeInternal(): Promise<void> {
        this.#scanGeneration++;
        this.#scanController?.abort();
        this.#scanController = undefined;
        const scanning = this.#scanning;
        this.#scanning = undefined;
        this.#dongle.dispose();
        this.#wired.dispose();
        await Promise.all([
            ...(scanning ? [scanning.catch(() => this.#endpoints)] : []),
            ...[...this.#endpointOperations.values()].map((operation) => operation.catch(() => undefined)),
        ]);
        this.#ble.dispose();

        for (const unsubscribe of this.#subscriptions) unsubscribe();
        this.#subscriptions.length = 0;

        const results = await Promise.allSettled(this.#connections.map((connection) => connection.dispose()));

        this.#emitter.removeAllListeners();
        this.#open.clear();
        this.#openingEndpoints.clear();
        this.#lostWhileOpening.clear();
        this.#endpoints = [];
        this.#endpointsViewCache = undefined;
        this.#endpointOwners.clear();
        this.#handlers.clear();
        this.#registry.dispose();
        this.#log.info("Disposed");
        const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
        if (failures.length) throw new AggregateError(failures, "Failed to dispose connections");
    }

    on<E extends keyof Events>(event: E, handler: EventHandler<E>): Unsubscribe {
        return this.#emitter.on(event, handler);
    }

    /*
     * internal stuff
     */

    #onFrame(frame: Frame): void {
        if (this.#disposed) return;
        let identifier = "";

        try {
            if (frame.characteristic !== undefined) {
                if (this.#log.enabled("trace")) {
                    this.#log.trace(`Frame ${frame.characteristic} from ${frame.endpointId}`, {
                        bytes: frame.data.length,
                    });
                }

                const handler = this.#handlers.get(frame.endpointId) ?? this.#ble;
                handler.handleBinaryFrame?.(frame.endpointId, frame.characteristic, frame.data);
                return;
            }

            const line = parseLine(frame.data);
            identifier = line.identifier;
            const { payload, rawIdentifier } = line;

            if (this.#log.enabled("trace")) {
                this.#log.trace(`Frame ${identifier || "(none)"} from ${frame.endpointId}`, {
                    bytes: frame.data.length,
                    payload: payload.length > 120 ? `${payload.slice(0, 120)}…` : payload,
                });
            }

            const parsed = parseIdentifier(identifier);
            if (!parsed) return;

            const handler = this.#handlers.get(frame.endpointId) ?? this.#dongle;
            handler.handleFrame(frame.endpointId, parsed.name, parsed.slot, payload, rawIdentifier.slice(0, parsed.name.length));
        } catch (error) {
            this.#reportEndpointError(
                frame.endpointId,
                "decode",
                new HaritoraXError("DECODE_FAILED", `Failed to decode frame from ${frame.endpointId}`, { cause: error }),
                {
                    ...(identifier ? { identifier } : {}),
                    ...(frame.characteristic ? { characteristic: frame.characteristic } : {}),
                },
            );
        }
    }

    #reportEndpointError(
        endpointId: string,
        operation: string,
        error: unknown,
        context: Partial<HaritoraXErrorEvent> = {},
    ): void {
        if (this.#disposed) return;
        this.#emitter.emit("error", {
            ...context,
            error: toError(error),
            endpointId,
            operation,
            connection: this.#endpointOwners.get(endpointId)?.kind,
        });
    }

    #applyChannel(endpointId: string, channel: number): void {
        const index = this.#endpoints.findIndex((endpoint) => endpoint.id === endpointId);
        const descriptor = this.#endpoints[index];
        if (descriptor && descriptor.channel !== channel) {
            this.#endpoints[index] = { ...descriptor, channel };
            this.#endpointsViewCache = undefined;
        }

        this.#log.info(`Channel of ${endpointId} is ${channel}`);
        this.#emitter.emit("channel", { endpointId, channel });
    }

    async #writeCommand(endpointId: string, command: string): Promise<void> {
        const connection = this.#endpointOwners.get(endpointId);
        if (!connection) throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown endpoint "${endpointId}"`);

        return connection.write(endpointId, asciiEncode(command));
    }

    async #writeBleCommand(endpointId: string, characteristic: BleCharacteristic, data: Uint8Array): Promise<void> {
        const connection = this.#endpointOwners.get(endpointId);
        if (!connection) throw new HaritoraXError("DEVICE_NOT_FOUND", `Unknown endpoint "${endpointId}"`);

        return connection.write(endpointId, data, { characteristic });
    }

    async #readBleCommand(endpointId: string, characteristic: BleCharacteristic): Promise<Uint8Array | undefined> {
        const connection = this.#endpointOwners.get(endpointId);
        if (!connection || connection.kind !== "ble" || !connection.read) {
            throw new HaritoraXError("NOT_SUPPORTED", `BLE readback for "${characteristic}" is unavailable`);
        }
        return connection.read(endpointId, characteristic);
    }

    #dropEndpoint(endpointId: string, reason: DisconnectReason): void {
        this.#forgetEndpointState(endpointId, reason);
        this.#emitter.emit("endpoint:disconnected", { endpointId, reason });
    }

    #onLost(endpointId: string, reason: DisconnectReason): void {
        if (!this.#open.delete(endpointId)) {
            if (!this.#openingEndpoints.has(endpointId)) return;
            this.#lostWhileOpening.add(endpointId);
            this.#forgetEndpointState(endpointId, reason);
            this.#log.debug(`Lost ${endpointId} while the connection was starting`, { reason });
            return;
        }
        this.#dropEndpoint(endpointId, reason);
    }

    #forgetEndpointState(endpointId: string, reason: DisconnectReason): void {
        this.#registry.removeDevicesAtEndpoint(endpointId, reason);
        const handler = this.#handlers.get(endpointId) ?? this.#dongle;
        handler.forgetEndpoint(endpointId);
    }

    #cancelPendingWork(endpointId: string): void {
        const handler = this.#handlers.get(endpointId) ?? this.#dongle;
        handler.cancelPending(endpointId);
    }

    #onBleRssi(endpointId: string, rssi: number): void {
        const device = this.#open.has(endpointId) ? this.#registry.deviceAt(endpointId, "0") : undefined;
        if (!device) return;

        for (const tracker of device.trackers) this.#registry.setRssi(tracker.trackerId, rssi, tracker.sensorRssi);

        this.#log.debug(`BLE RSSI update for ${device.deviceId}: ${rssi} dBm`);
    }

    #withEndpointOperation<T>(endpointId: string, operation: () => Promise<T>): Promise<T> {
        if (this.#disposed) return Promise.reject(new HaritoraXError("NOT_CONNECTED", "HaritoraX has been disposed"));
        const previous = this.#endpointOperations.get(endpointId) ?? Promise.resolve();
        const current = previous
            .catch(() => undefined)
            .then(() => {
                if (this.#disposed) throw new HaritoraXError("NOT_CONNECTED", "HaritoraX has been disposed");
                return operation();
            });
        const tracked = current.finally(() => {
            if (this.#endpointOperations.get(endpointId) === tracked) this.#endpointOperations.delete(endpointId);
        });
        this.#endpointOperations.set(endpointId, tracked);
        return tracked;
    }
}

export function createHaritoraX(options?: HaritoraXOptions): HaritoraX {
    return new HaritoraX(options);
}

function toError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}

function endpointNameHasSerial(displayName: string, deviceId: string): boolean {
    const separator = displayName.lastIndexOf("-");
    return (
        separator >= 0 &&
        displayName
            .slice(separator + 1)
            .trim()
            .toLowerCase() === deviceId.toLowerCase()
    );
}

function raceWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);

    return new Promise((resolve, reject) => {
        const onAbort = (): void => {
            signal.removeEventListener("abort", onAbort);
            resolve(undefined);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        operation.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort);
                reject(error instanceof Error ? error : new Error(String(error)));
            },
        );
    });
}

/*
 * types
 */

export interface HaritoraXOptions {
    connections?: Connection[];
    logLevel?: LogLevel;
    onLog?: LogSink;
    logger?: Logger;
    // debounce time for button presses, default 100ms
    buttonDebounceMs?: number;
    // how long pairing waits for the dongle to report the slot as paired, default 30 s
    pairingTimeoutMs?: number;
    // how long BLE trackers may be silent before emitting tracker:disconnected, default 3 s
    bleTrackerTimeoutMs?: number;
    // emit legacy `devices` snapshot payloads (default true), so you can listen to `devices` events instead of `devices:changed` and calling the getters
    devicesEventPayload?: boolean;
}
