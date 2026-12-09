import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { describe, it } from "node:test";
import { createHaritoraX } from "../dist/index.js";
import type { Connection, Frame, ListOptions } from "../dist/connections/contract.js";
import { fromByteArray as encodeBase64, toByteArray as decodeBase64 } from "base64-js";
import type { BatteryInfo, EndpointDescriptor, DisconnectReason, Unsubscribe } from "../dist/types.js";

/** In-memory connection: the reference implementation of the contract. */
function memoryConnection(endpoints: string[] = ["COM4"]) {
    const dataHandlers = new Set<(frame: Frame) => void>();
    const lostHandlers = new Set<(endpointId: string, reason: DisconnectReason) => void>();
    const opened = new Set<string>();

    const connection = {
        kind: "serial" as const,
        opened,

        list(_options?: ListOptions): Promise<EndpointDescriptor[]> {
            return Promise.resolve(
                endpoints.map((id) => ({ id, connection: "serial" as const, displayName: id, dongle: "GX6" as const })),
            );
        },

        open(endpointId: string): Promise<void> {
            if (!endpoints.includes(endpointId)) return Promise.reject(new Error("DEVICE_NOT_FOUND"));
            opened.add(endpointId);
            return Promise.resolve();
        },

        close(endpointId: string): Promise<void> {
            opened.delete(endpointId);
            return Promise.resolve();
        },

        write(_endpointId: string, _data: Uint8Array): Promise<void> {
            return Promise.resolve();
        },

        onData(handler: (frame: Frame) => void): Unsubscribe {
            dataHandlers.add(handler);
            return () => dataHandlers.delete(handler);
        },

        onLost(handler: (endpointId: string, reason: DisconnectReason) => void): Unsubscribe {
            lostHandlers.add(handler);
            return () => lostHandlers.delete(handler);
        },

        dispose(): Promise<void> {
            dataHandlers.clear();
            lostHandlers.clear();
            opened.clear();
            return Promise.resolve();
        },

        /** Test helpers. */
        emitFrame(endpointId: string, text: string): void {
            const data = new Uint8Array([...text].map((character) => character.charCodeAt(0)));
            for (const handler of dataHandlers) handler({ endpointId, data });
        },

        emitLost(endpointId: string, reason: DisconnectReason): void {
            for (const handler of lostHandlers) handler(endpointId, reason);
        },
    };

    return connection;
}

describe("connection contract", () => {
    it("accepts injected connection instances", () => {
        const connection = memoryConnection();
        const app = createHaritoraX({ connections: [connection], logLevel: "silent" });

        assert.deepEqual(app.getDevices(), []);
        assert.equal(connection.kind, "serial");
    });

    it("gives concurrent discover() callers their own endpoint array", async () => {
        const app = createHaritoraX({ connections: [memoryConnection(["COM4", "COM5"])], logLevel: "silent" });

        const [first, second] = await Promise.all([app.discover(), app.discover()]);

        assert.notEqual(first, second, "callers must not share the result array");
        assert.equal(first.length, 2);
        assert.equal(second.length, 2);

        // one caller clearing its result must not corrupt the other's
        first.length = 0;
        assert.equal(second.length, 2);
        assert.equal(app.getEndpoints().length, 2);
    });

    it("caches the immutable endpoint view but keeps getEndpoints defensive", async () => {
        const endpointIds = ["COM4"];
        const connection = memoryConnection(endpointIds);
        const app = createHaritoraX({ connections: [connection], logLevel: "silent" });

        await app.discover();
        const first = app.getEndpoints();
        const second = app.getEndpoints();
        const view = app.getEndpointsView();

        assert.notEqual(first, second, "callers receive independent arrays");
        assert.notEqual(first[0], second[0], "the existing getter keeps returning independent descriptors");
        first[0]!.displayName = "mutated";
        assert.equal(second[0]?.displayName, "COM4");
        assert.equal(app.getEndpointsView(), view, "the immutable view is cached");
        assert.ok(Object.isFrozen(view));
        assert.ok(Object.isFrozen(view[0]));
        first.length = 0;
        assert.equal(app.getEndpoints().length, 1, "mutating a returned array cannot alter internal state");

        await app.connect("COM4");
        connection.emitFrame("COM4", "o:3040");

        const afterChannelUpdate = app.getEndpointsView();
        assert.notEqual(afterChannelUpdate, view, "channel updates invalidate the cached view");
        assert.equal(afterChannelUpdate[0]?.channel, 4);
        assert.equal(view[0]?.channel, undefined, "previous views remain unchanged");

        endpointIds.push("COM5");
        await app.discover();
        assert.equal(app.getEndpointsView().length, 2, "a new scan refreshes the cached view");
    });

    it("can disable legacy device snapshots and use the coalesced change event", async () => {
        const connection = memoryConnection();
        const app = createHaritoraX({
            connections: [connection],
            logLevel: "silent",
            devicesEventPayload: false,
        });
        await app.discover();
        await app.connect("COM4");

        let legacyEvents = 0;
        let changedEvents = 0;
        app.on("devices", () => legacyEvents++);
        app.on("devices:changed", () => changedEvents++);

        connection.emitFrame("COM4", 'i0:{"version":"1.0.22","model":"mc3s","serial no":"AAAAA7"}');

        assert.equal(legacyEvents, 0);
        assert.equal(changedEvents, 0, "the change event is deferred to a microtask");
        assert.ok(app.getDevice("AAAAA7"));

        await setImmediate();
        assert.equal(legacyEvents, 0);
        assert.equal(changedEvents, 1);
    });

    it("returns live device views that skip the copy but must not be retained", async () => {
        const connection = memoryConnection();
        const app = createHaritoraX({ connections: [connection], logLevel: "silent" });
        await app.discover();
        await app.connect("COM4");
        connection.emitFrame("COM4", 'i0:{"version":"1.0.22","model":"mc3s","serial no":"AAAAA7"}');

        const view = app.getDeviceView("AAAAA7");
        assert.ok(view);
        // the view is the internal object, so it updates in place
        assert.equal(app.getDevicesView()[0], view);
        connection.emitFrame("COM4", 'v0:{"battery voltage":4100,"battery remaining":55,"charge status":"Discharging"}');
        assert.equal(app.getDeviceView("AAAAA7")?.battery?.level, 55);

        // the copy-returning getters stay defensive
        const copy = app.getDevice("AAAAA7");
        assert.ok(copy);
        assert.notEqual(copy, view);
        copy.trackers[0]!.bodyPart = "chest";
        assert.notEqual(app.getDeviceView("AAAAA7")?.trackers[0]?.bodyPart, "chest");

        assert.equal(app.getDeviceView("missing"), undefined);
    });

    it("accepts no connections at all", () => {
        const app = createHaritoraX({ logLevel: "silent" });
        assert.deepEqual(app.getDevices(), []);
    });

    it("emits log events alongside the onLog sink", async () => {
        const logs: string[] = [];
        const app = createHaritoraX({ connections: [memoryConnection()], logLevel: "info", onLog: () => {} });
        app.on("log", (entry) => logs.push(entry.message));

        await app.discover();
        await app.dispose();

        assert.ok(logs.some((message) => message.startsWith("Discovered")));
    });

    it("reports throwing onLog callbacks without losing log events or interrupting discovery", async () => {
        const app = createHaritoraX({
            connections: [memoryConnection()],
            logLevel: "info",
            onLog: () => {
                throw new Error("log callback failed");
            },
        });
        const logs: string[] = [];
        const errors: string[] = [];
        app.on("log", ({ message }) => logs.push(message));
        app.on("error", ({ error }) => errors.push(error.message));

        await app.discover();

        assert.ok(logs.some((message) => message.startsWith("Discovered")));
        assert.ok(errors.some((message) => message === "log callback failed"));
        await app.dispose();
    });
});

describe("container discovery and connection", () => {
    it("returns endpoints from every injected connection", async () => {
        const a = memoryConnection(["COM4"]);
        const b = memoryConnection(["COM5"]);
        const app = createHaritoraX({ connections: [a, b], logLevel: "silent" });

        const found = await app.discover();

        assert.deepEqual(
            found.map((descriptor) => descriptor.id),
            ["COM4", "COM5"],
        );
        assert.deepEqual(
            app.getEndpoints().map((descriptor) => descriptor.id),
            ["COM4", "COM5"],
        );
    });

    it("does not fail discovery when one connection throws", async () => {
        const broken: Connection = {
            kind: "ble",
            list: () => Promise.reject(new Error("no adapter")),
            open: () => Promise.resolve(),
            close: () => Promise.resolve(),
            write: () => Promise.resolve(),
            onData: () => () => {},
            onLost: () => () => {},
            onRssi: () => () => {},
            dispose: () => Promise.resolve(),
        };

        const working = memoryConnection(["COM4"]);
        const app = createHaritoraX({ connections: [broken, working], logLevel: "silent" });

        const errors: string[] = [];
        app.on("error", ({ error }) => errors.push(error.message));

        const found = await app.discover();

        assert.deepEqual(
            found.map((descriptor) => descriptor.id),
            ["COM4"],
        );
        assert.deepEqual(errors, ["no adapter"]);
    });

    it("connects through the connection that discovered the endpoint", async () => {
        const serial = memoryConnection(["COM4"]);
        const app = createHaritoraX({ connections: [serial], logLevel: "silent" });

        const connected: string[] = [];
        app.on("endpoint:connected", ({ endpointId }) => connected.push(endpointId));

        await app.discover();
        await app.connect("COM4");

        assert.deepEqual([...serial.opened], ["COM4"]);
        assert.deepEqual(connected, ["COM4"]);
    });

    it("refuses to connect an endpoint it has not discovered", async () => {
        const app = createHaritoraX({ connections: [memoryConnection()], logLevel: "silent" });

        const error = await app.connect("COM9").catch((err: unknown) => err);

        assert.equal((error as { code?: string }).code, "DEVICE_NOT_FOUND");
        assert.match((error as Error).message, /call discover\(\) first/);
    });

    it("disconnects with a requested reason", async () => {
        const serial = memoryConnection(["COM4"]);
        const app = createHaritoraX({ connections: [serial], logLevel: "silent" });

        const disconnects: Array<{ endpointId: string; reason: string }> = [];
        app.on("endpoint:disconnected", (event) => disconnects.push(event));

        await app.discover();
        await app.connect("COM4");
        await app.disconnect("COM4");

        assert.deepEqual(disconnects, [{ endpointId: "COM4", reason: "requested" }]);
        assert.equal(serial.opened.size, 0);
    });

    it("keeps an open endpoint that a later scan does not see", async () => {
        // a connected BLE tracker stopped advertising, so the scan finds nothing,
        // but the endpoint must stay owned and disconnectable
        const found: EndpointDescriptor[] = [{ id: "ble-1", connection: "ble", displayName: "HaritoraX2-BBBBB0" }];
        const opened = new Set<string>();

        const ble: Connection = {
            kind: "ble",
            list: () => Promise.resolve(found),
            open: (endpointId) => {
                opened.add(endpointId);
                return Promise.resolve();
            },
            close: (endpointId) => {
                opened.delete(endpointId);
                return Promise.resolve();
            },
            write: () => Promise.resolve(),
            onData: () => () => {},
            onLost: () => () => {},
            onRssi: () => () => {},
            dispose: () => Promise.resolve(),
        };

        const app = createHaritoraX({ connections: [ble], logLevel: "silent" });
        const disconnects: Array<{ endpointId: string; reason: string }> = [];
        app.on("endpoint:disconnected", (event) => disconnects.push(event));

        await app.discover();
        await app.connect("ble-1");

        found.length = 0;
        const again = await app.discover();

        assert.deepEqual(
            app.getEndpoints().map((descriptor) => descriptor.id),
            ["ble-1"],
        );
        assert.deepEqual(
            again.map((descriptor) => descriptor.id),
            ["ble-1"],
        );

        await app.disconnect("ble-1");

        assert.deepEqual(disconnects, [{ endpointId: "ble-1", reason: "requested" }]);
        assert.equal(opened.size, 0);
    });

    it("surfaces a connection loss as device:disconnected", async () => {
        const serial = memoryConnection(["COM4"]);
        const app = createHaritoraX({ connections: [serial], logLevel: "silent" });

        const disconnects: Array<{ endpointId: string; reason: string }> = [];
        app.on("endpoint:disconnected", (event) => disconnects.push(event));

        await app.discover();
        await app.connect("COM4");
        serial.emitLost("COM4", "remote");

        assert.deepEqual(disconnects, [{ endpointId: "COM4", reason: "remote" }]);
    });

    it("cancels discovery through stopDiscovery()", async () => {
        let receivedSignal: AbortSignal | undefined;

        const slow: Connection = {
            kind: "ble",
            list: (options) => {
                receivedSignal = options?.signal;
                return new Promise((resolve) => {
                    options?.signal?.addEventListener("abort", () => resolve([]));
                });
            },
            open: () => Promise.resolve(),
            close: () => Promise.resolve(),
            write: () => Promise.resolve(),
            onData: () => () => {},
            onLost: () => () => {},
            onRssi: () => () => {},
            dispose: () => Promise.resolve(),
        };

        const app = createHaritoraX({ connections: [slow], logLevel: "silent" });
        const pending = app.discover();

        await new Promise((resolve) => setTimeout(resolve, 5));
        await app.stopDiscovery();

        assert.deepEqual(await pending, []);
        assert.equal(receivedSignal?.aborted, true);
    });

    it("joins an in-flight scan instead of starting a second one", async () => {
        let listCalls = 0;
        let finish: (() => void) | undefined;

        const scanning: Connection = {
            kind: "ble",
            list: () => {
                listCalls++;
                return new Promise<EndpointDescriptor[]>((resolve) => {
                    finish = () => resolve([{ id: "ble-1", connection: "ble", displayName: "HaritoraX2-BBBBB0" }]);
                });
            },
            open: () => Promise.resolve(),
            close: () => Promise.resolve(),
            write: () => Promise.resolve(),
            onData: () => () => {},
            onLost: () => () => {},
            onRssi: () => () => {},
            dispose: () => Promise.resolve(),
        };

        const app = createHaritoraX({ connections: [scanning], logLevel: "silent" });

        // three callers hit the same scan window, as the pairing page, the
        // connection settings, and startInterpreting() can
        const first = app.discover();
        const second = app.discover();
        const third = app.discover();

        assert.equal(listCalls, 1, "the scan starts once, not once per caller");

        finish!();
        const [a, b, c] = await Promise.all([first, second, third]);

        assert.deepEqual(
            a.map((descriptor) => descriptor.id),
            ["ble-1"],
        );
        // the scan is shared, the result is not: each caller owns its array
        assert.notEqual(a, b, "a concurrent call joins the scan but gets its own array");
        assert.notEqual(a, c);
        assert.deepEqual(b, a);
        assert.deepEqual(c, a);

        // once the scan settles, a fresh call starts a new scan
        listCalls = 0;
        const again = app.discover();
        assert.equal(listCalls, 1);
        finish!();
        await again;
    });

    it("stops dispatching frames after dispose()", async () => {
        const serial = memoryConnection(["COM4"]);
        const app = createHaritoraX({ connections: [serial], logLevel: "silent" });

        const frames: string[] = [];
        app.on("imu", () => frames.push("imu"));

        await app.discover();
        await app.connect("COM4");
        await app.dispose();

        // The connection is disposed, so its handlers are cleared.
        serial.emitFrame("COM4", "X0:QQV1");
        assert.deepEqual(frames, []);
    });

    it("keeps ownership of an endpoint while it is opening across a scan", async () => {
        const serial = memoryConnection(["COM4"]);
        let finishOpen: (() => void) | undefined;
        let closed = 0;
        serial.open = () => new Promise<void>((resolve) => (finishOpen = resolve));
        serial.close = () => {
            closed++;
            return Promise.resolve();
        };
        const app = createHaritoraX({ connections: [serial], logLevel: "silent" });

        await app.discover();
        const connecting = app.connect("COM4");
        await setImmediate();
        await app.discover();
        finishOpen?.();
        await connecting;
        await app.disconnect("COM4");

        assert.equal(closed, 1, "disconnect closes the connection that completed opening");
        await app.dispose();
    });

    it("makes concurrent dispose callers await the same cleanup", async () => {
        const serial = memoryConnection(["COM4"]);
        let finishDispose: (() => void) | undefined;
        serial.dispose = () => new Promise<void>((resolve) => (finishDispose = resolve));
        const app = createHaritoraX({ connections: [serial], logLevel: "silent" });
        let secondFinished = false;

        const first = app.dispose();
        const second = app.dispose().then(() => {
            secondFinished = true;
        });
        await setImmediate();
        assert.equal(secondFinished, false);
        await assert.rejects(app.connect("COM4"), /disposed/);
        finishDispose?.();
        await Promise.all([first, second]);
        assert.equal(secondFinished, true);
    });
});

describe("class contract", () => {
    it("dispose() is idempotent", async () => {
        const app = createHaritoraX({ logLevel: "silent" });
        await app.dispose();
        await app.dispose();
    });

    it("dispose() clears discovered state", async () => {
        const app = createHaritoraX({ connections: [memoryConnection(["COM4"])], logLevel: "silent" });

        await app.discover();
        assert.equal(app.getEndpoints().length, 1);

        await app.dispose();
        assert.deepEqual(app.getEndpoints(), []);
        assert.deepEqual(app.getDevices(), []);
    });

    it("isolates two containers", async () => {
        const a = createHaritoraX({ logLevel: "silent" });
        const b = createHaritoraX({ logLevel: "silent" });

        await a.dispose();
        assert.deepEqual(b.getDevices(), []);
    });
});

describe("protocol dispatch", () => {
    async function connected() {
        const serial = memoryConnection(["COM4"]);
        const app = createHaritoraX({ connections: [serial], logLevel: "silent" });
        await app.discover();
        await app.connect("COM4");
        return { app, serial };
    }

    it("creates a serial-keyed device from i0 and emits info", async () => {
        const { app, serial } = await connected();

        const infos: Array<{ deviceId: string; model: string }> = [];
        app.on("info", (info) => infos.push(info));

        serial.emitFrame("COM4", 'i0:{"version":"1.0.22","model":"mc3s","serial no":"AAAAA7"}');

        const device = app.getDevice("AAAAA7");
        assert.ok(device);
        assert.equal(device.endpointId, "COM4");
        assert.equal(device.slot, "0");
        assert.equal(device.imuCount, 1);
        assert.deepEqual(
            device.trackers.map((tracker) => tracker.trackerId),
            ["AAAAA7:0"],
        );
        assert.equal(device.trackers[0]?.bodyPart, "unassigned");
        assert.equal(device.connection, "serial");
        assert.equal(infos[0]?.deviceId, "AAAAA7");
        assert.equal(infos[0]?.deviceId, "AAAAA7");
        assert.equal(infos[0]?.model, "mc3s");
    });

    it("marks a dual-IMU device from imu_num", async () => {
        const { app, serial } = await connected();

        serial.emitFrame("COM4", 'i0:{"version":"0.0.1","model":"mc4b","imu_num":2,"serial no":"AAAAA7"}');

        const device = app.getDevice("AAAAA7");
        assert.ok(device);
        assert.equal(device.imuCount, 2);
        assert.deepEqual(
            device.trackers.map((tracker) => tracker.trackerId),
            ["AAAAA7:0", "AAAAA7:1"],
        );
        assert.equal(device.model, "x2");
    });

    it("identifies HX2 from the firmware model, even with one IMU", async () => {
        // Live hardware: HX2 reports mc4b, HaritoraX Wireless reports mc3s.
        const { app, serial } = await connected();

        serial.emitFrame("COM4", 'i0:{"version":"1.0.5","model":"mc4b","imu_num":1,"serial no":"CCCCC3"}');
        serial.emitFrame("COM4", 'i1:{"version":"1.0.22","model":"mc3s","imu_num":1,"serial no":"AAAAA7"}');

        assert.equal(app.getDevice("CCCCC3")?.model, "x2");
        assert.equal(app.getDevice("AAAAA7")?.model, "wireless");
    });

    it("ignores the placeholder reply from an empty slot", async () => {
        // Empty slots answer with serial A00000 / version 0.0.1, which never
        // belongs to real hardware. Battery and settings frames arrive for them
        // too and must not create a device either.
        const { app, serial } = await connected();

        serial.emitFrame("COM4", 'i1:{"version":"0.0.1","model":"mc3s","imu_num":1,"serial no":"A00000"}');
        serial.emitFrame("COM4", 'v1:{"battery voltage":3000,"battery remaining":0,"charge status":"Unknown"}');
        serial.emitFrame("COM4", "o1:00000100101000");

        assert.deepEqual(app.getDevices(), []);
    });

    it("drops IMU frames that arrive before info", async () => {
        const { app, serial } = await connected();

        const samples: string[] = [];
        app.on("imu", (sample) => samples.push(sample.trackerId));

        serial.emitFrame("COM4", "x0:QAV1/Is6EBngAaf/bAkCAA==");

        assert.deepEqual(samples, []);
        assert.deepEqual(app.getDevices(), []);
    });

    it("emits tracker-scoped IMU samples", async () => {
        const { app, serial } = await connected();

        serial.emitFrame("COM4", 'i0:{"version":"1.0.22","model":"mc3s","serial no":"AAAAA7"}');

        const samples: Array<{ trackerId: string; deviceId: string; role: string; rotation: { x: number } }> = [];
        app.on("imu", (sample) => samples.push(sample));
        const mags: Array<{ trackerId: string }> = [];
        app.on("mag", (event) => mags.push(event));

        serial.emitFrame("COM4", "x0:QAV1/Is6EBngAaf/bAkCAA==");

        assert.equal(samples.length, 1);
        assert.equal(samples[0]?.trackerId, "AAAAA7:0");
        assert.equal(samples[0]?.deviceId, "AAAAA7");
        // without o: framing, bodyPart is "unassigned" -> role is "single"
        assert.equal(samples[0]?.role, "single");
        // the first quaternion component of the frame is 1344, sent as Q14
        assert.ok(Math.abs((samples[0]?.rotation.x ?? 0) - 1344 / 16384) < 1e-12);
        assert.deepEqual(mags, [{ trackerId: "AAAAA7:0", deviceId: "AAAAA7", status: "okay" }]);
    });

    it("derives ankle/knee roles when o: body-part frames are present", async () => {
        const { app, serial } = await connected();

        serial.emitFrame("COM4", 'i0:{"version":"1.0.5","model":"mc4b","imu_num":2,"serial no":"CCCCC3"}');
        // o:3040 binds channel 4, slot 0 -> "leftAnkle" (tracker id "3")
        serial.emitFrame("COM4", "o:3040");
        // simulate the dongle identifying this slot as leftAnkle (tracker id "3")
        serial.emitFrame("COM4", "r0:30403000300000");

        const combo = new Uint8Array(30);
        const leg = decodeBase64("QAV1/Is6EBngAaf/bAkCAA==");
        combo.set(leg.slice(0, 14), 0);
        combo[14] = 3; // leg mag
        combo[15] = 1; // thigh mag
        combo.set(leg.slice(0, 14), 16);

        const samples: Array<{ trackerId: string; role: string; bodyPart: string }> = [];
        app.on("imu", (sample) => samples.push(sample));

        serial.emitFrame("COM4", `x0:${encodeBase64(combo)}`);

        // bodyPart is "leftAnkle" -> index 0 is "ankle", index 1 is "knee"
        assert.deepEqual(
            samples.map((sample) => sample.role),
            ["ankle", "knee"],
        );
        assert.deepEqual(
            samples.map((sample) => sample.trackerId),
            ["CCCCC3:0", "CCCCC3:1"],
        );
        assert.equal(samples[0]?.bodyPart, "leftAnkle");
    });

    it("updates battery and settings", async () => {
        const { app, serial } = await connected();

        const batteries: BatteryInfo[] = [];
        app.on("battery", (battery) => batteries.push(battery));

        serial.emitFrame("COM4", 'i0:{"version":"1.0.22","model":"mc3s","serial no":"AAAAA7"}');
        serial.emitFrame("COM4", 'v0:{"battery voltage":4105,"battery remaining":94,"charge status":"Discharging"}');
        serial.emitFrame("COM4", "o0:00000110101000");

        assert.equal(batteries[0]?.deviceId, "AAAAA7");
        assert.equal(batteries[0]?.level, 94);
        assert.equal(batteries[0]?.voltage, 4105);
        assert.equal(batteries[0]?.chargeStatus, "discharging");
        assert.deepEqual(app.getDevice("AAAAA7")?.settings, {
            sensorMode: 1,
            fpsMode: 100,
            sensorAutoCorrection: ["accel"],
            ankleMotionDetection: false,
        });
    });

    it("drops devices when the endpoint disconnects", async () => {
        const { app, serial } = await connected();

        serial.emitFrame("COM4", 'i0:{"model":"mc3s","serial no":"AAAAA7"}');
        assert.equal(app.getDevices().length, 1);

        await app.disconnect("COM4");
        assert.deepEqual(app.getDevices(), []);
    });

    it("survives a malformed packet without throwing", async () => {
        const { app, serial } = await connected();

        serial.emitFrame("COM4", 'i0:{"model":"mc3s","serial no":"AAAAA7"}');
        serial.emitFrame("COM4", "x0:not-valid-base64!!");
        assert.equal(app.getDevices().length, 1);
    });
});
