import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { DeviceRegistry, type DeviceRegistration } from "../dist/core/device-registry.js";
import { Emitter } from "../dist/lib/emitter.js";
import { Logger } from "../dist/lib/logging.js";
import type { Events, TrackerSettings } from "../dist/types.js";

function create(bleTrackerTimeoutMs?: number, devicesEventPayload = true) {
    const emitter = new Emitter();
    const registry = new DeviceRegistry({ emitter, log: new Logger("silent"), bleTrackerTimeoutMs, devicesEventPayload });
    return { emitter, registry };
}

function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => queueMicrotask(resolve));
}

function registration(overrides: Partial<DeviceRegistration> = {}): DeviceRegistration {
    return {
        deviceId: "AAAAA7",
        endpointId: "COM4",
        slot: "0",
        model: "wireless",
        firmwareModel: "mc3s",
        version: "1.0.22",
        reportedImuCount: 1,
        connection: "serial",
        parts: ["unassigned"],
        ...overrides,
    };
}

describe("device registry", () => {
    it("grows the tracker list without recreating the device", () => {
        const { emitter, registry } = create();
        const device = registry.register(registration());
        const first = device.trackers[0];
        assert.ok(first);

        const connected: string[] = [];
        const identified: string[] = [];
        emitter.on("tracker:connected", ({ trackerId }) => connected.push(trackerId));
        emitter.on("identified", ({ trackerId, bodyPart }) => identified.push(`${trackerId}:${bodyPart}`));

        registry.setTrackers("AAAAA7", ["leftAnkle", "leftKnee"]);

        const updated = registry.getDevice("AAAAA7");
        assert.ok(updated);
        assert.equal(updated, device);
        assert.equal(updated.trackers[0], first);
        assert.equal(updated.imuCount, 2);
        assert.deepEqual(connected, ["AAAAA7:1"]);
        assert.deepEqual(identified, ["AAAAA7:0:leftAnkle"]);
        assert.equal(registry.getBodyPart("AAAAA7:0"), "leftAnkle");
        assert.equal(registry.getBodyPart("AAAAA7:1"), "leftKnee");
    });

    it("shrinks the tracker list and disconnects the removed tracker", () => {
        const { emitter, registry } = create();
        registry.register(registration({ reportedImuCount: 2, parts: ["leftAnkle", "leftKnee"] }));

        const disconnected: string[] = [];
        emitter.on("tracker:disconnected", ({ trackerId, reason }) => disconnected.push(`${trackerId}:${reason}`));

        registry.setTrackers("AAAAA7", ["leftAnkle"]);

        const device = registry.getDevice("AAAAA7");
        assert.ok(device);
        assert.equal(device.imuCount, 1);
        assert.deepEqual(
            device.trackers.map((tracker) => tracker.trackerId),
            ["AAAAA7:0"],
        );
        assert.deepEqual(disconnected, ["AAAAA7:1:requested"]);
        assert.equal(registry.getTracker("AAAAA7:1"), undefined);
    });

    it("updates body parts in place", () => {
        const { emitter, registry } = create();
        registry.register(registration());

        const identified: string[] = [];
        emitter.on("identified", ({ deviceId, trackerId, bodyPart }) => identified.push(`${deviceId}:${trackerId}:${bodyPart}`));

        registry.setTrackers("AAAAA7", ["chest"]);

        assert.equal(registry.getBodyPart("AAAAA7:0"), "chest");
        assert.deepEqual(identified, ["AAAAA7:AAAAA7:0:chest"]);
    });

    it("disconnects trackers before devices when an endpoint goes away", async () => {
        const { emitter, registry } = create();
        registry.register(registration());
        registry.register(registration({ deviceId: "B1TEST", slot: "1" }));
        await flushMicrotasks();

        const order: string[] = [];
        emitter.on("tracker:disconnected", ({ trackerId }) => order.push(`tracker:${trackerId}`));
        emitter.on("device:disconnected", ({ deviceId }) => order.push(`device:${deviceId}`));
        emitter.on("devices", () => order.push("devices"));

        registry.removeDevicesAtEndpoint("COM4", "requested");
        await flushMicrotasks();

        assert.deepEqual(order, ["tracker:AAAAA7:0", "tracker:B1TEST:0", "device:AAAAA7", "device:B1TEST", "devices"]);
        assert.deepEqual(registry.listDevices(), []);
    });

    it("keeps one timer and refreshes it on each sample", () => {
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
        try {
            const { emitter, registry } = create();
            registry.register(registration());

            const disconnected: string[] = [];
            emitter.on("tracker:disconnected", ({ trackerId, reason }) => disconnected.push(`${trackerId}:${reason}`));

            mock.timers.tick(5_000);
            registry.trackerSeen("AAAAA7:0");
            mock.timers.tick(5_000);
            assert.deepEqual(disconnected, []);

            mock.timers.tick(5_000);
            assert.deepEqual(disconnected, ["AAAAA7:0:timeout"]);
        } finally {
            mock.timers.reset();
        }
    });

    it("updates activity and IMU status together without repeating unchanged status events", () => {
        const { emitter, registry } = create();
        registry.register(registration({ connection: "ble" }));
        const events: string[] = [];
        emitter.on("mag", () => events.push("mag"));
        emitter.on("tap", () => events.push("tap"));

        assert.ok(registry.trackerSeenWithImuStatus("AAAAA7:0", "okay", 1));
        assert.deepEqual(events, ["mag", "tap"]);

        assert.ok(registry.trackerSeenWithImuStatus("AAAAA7:0", "okay", 1));
        assert.deepEqual(events, ["mag", "tap"]);
    });

    it("does not emit tap after a mag listener removes the tracker", () => {
        const { emitter, registry } = create();
        const device = registry.register(registration({ connection: "ble" }));
        const tracker = device.trackers[0];
        assert.ok(tracker);
        const events: string[] = [];
        emitter.on("mag", () => {
            events.push("mag");
            registry.disconnectTracker(tracker, "requested");
        });
        emitter.on("tap", () => events.push("tap"));

        registry.trackerSeenWithImuStatus(tracker.trackerId, "okay", 1);

        assert.deepEqual(events, ["mag"]);
    });

    it("returns no snapshot when a mag listener removes the tracker", () => {
        const { emitter, registry } = create();
        const device = registry.register(registration({ connection: "ble" }));
        const tracker = device.trackers[0];
        assert.ok(tracker);
        emitter.on("mag", () => registry.removeDevicesAtEndpoint("COM4", "remote"));

        const current = registry.trackerSeenWithImuStatus(tracker.trackerId, "okay", 1);

        assert.equal(current, undefined);
        assert.equal(registry.getTracker(tracker.trackerId), undefined);
    });

    it("preserves devices payload timing and coalesces the change notification", async () => {
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
        try {
            const { emitter, registry } = create();
            registry.register(registration({ connection: "ble" }));
            await flushMicrotasks();
            const events: string[] = [];
            emitter.on("tracker:disconnected", () => events.push("disconnected"));
            emitter.on("tracker:connected", () => events.push("connected"));
            emitter.on("devices", () => events.push("devices"));
            emitter.on("devices:changed", () => events.push("devices:changed"));
            emitter.on("mag", () => events.push("mag"));
            emitter.on("tap", () => events.push("tap"));

            mock.timers.tick(3_000);
            events.length = 0;
            assert.ok(registry.trackerSeenWithImuStatus("AAAAA7:0", "okay", 1));
            await flushMicrotasks();

            assert.deepEqual(events, ["connected", "devices", "mag", "devices", "tap", "devices", "devices:changed"]);
        } finally {
            mock.timers.reset();
        }
    });

    it("preserves per-mutation device snapshots and coalesces the lightweight signal", async () => {
        const { emitter, registry } = create();
        const device = registry.register(registration());
        await flushMicrotasks();

        const states: Array<{ battery?: number | null; rssi?: number; accelAccuracy?: number; mag?: string }> = [];
        let changedCount = 0;
        emitter.on("devices", (payload) => {
            const current = payload.devices.find((entry) => entry.deviceId === "AAAAA7");
            states.push({
                battery: current?.battery?.level,
                rssi: current?.trackers[0]?.rssi,
                accelAccuracy: current?.trackers[0]?.accelAccuracy,
                mag: current?.trackers[0]?.mag,
            });
        });
        emitter.on("devices:changed", () => changedCount++);

        registry.setBattery("AAAAA7", {
            deviceId: device.deviceId,
            level: 80,
            voltage: 4_100,
            chargeStatus: "discharging",
            timestamp: Date.now(),
        });
        registry.setRssi("AAAAA7:0", -64, -70);
        registry.setAccelAccuracy("AAAAA7:0", 2);
        registry.setMag("AAAAA7:0", "great");
        assert.equal(states.length, 4, "legacy snapshots remain synchronous and per mutation");
        await flushMicrotasks();

        assert.deepEqual(states, [
            { battery: 80, rssi: undefined, accelAccuracy: undefined, mag: undefined },
            { battery: 80, rssi: -64, accelAccuracy: undefined, mag: undefined },
            { battery: 80, rssi: -64, accelAccuracy: 2, mag: undefined },
            { battery: 80, rssi: -64, accelAccuracy: 2, mag: "great" },
        ]);
        assert.equal(changedCount, 1, "same-turn mutations coalesce to one lightweight signal");
    });

    it("does not emit for unchanged values and coalesces only the lightweight signal", async () => {
        const { emitter, registry } = create();
        registry.register(registration({ connection: "ble" }));
        await flushMicrotasks();

        const battery = {
            deviceId: "AAAAA7",
            level: 80,
            voltage: 4_100,
            chargeStatus: "discharging" as const,
            timestamp: Date.now(),
        };
        registry.setBattery("AAAAA7", battery);

        let snapshotCount = 0;
        let changedCount = 0;
        emitter.on("devices", () => snapshotCount++);
        emitter.on("devices:changed", () => changedCount++);

        // only the timestamp differs: nothing a snapshot consumer renders changed
        registry.setBattery("AAAAA7", { ...battery, timestamp: Date.now() + 1_000 });
        registry.setRssi("AAAAA7:0", -64, -70);
        registry.setRssi("AAAAA7:0", -64, -70);
        registry.setAccelAccuracy("AAAAA7:0", 2);
        registry.setAccelAccuracy("AAAAA7:0", 2);
        registry.setMag("AAAAA7:0", "great");
        registry.setMag("AAAAA7:0", "great");
        registry.setTap("AAAAA7:0", 1);
        registry.setTap("AAAAA7:0", 1);
        assert.equal(snapshotCount, 4, "the legacy event keeps its per-change behavior");
        await flushMicrotasks();

        assert.equal(changedCount, 1, "the changed values share one coalesced signal");
    });

    it("does not emit devices for an identical identity frame", async () => {
        const { emitter, registry } = create();
        registry.register(registration());
        await flushMicrotasks();

        let count = 0;
        emitter.on("devices", () => count++);

        for (let index = 0; index < 100; index++) registry.register(registration());
        await flushMicrotasks();

        assert.equal(count, 0, "a repeated info frame changes nothing");
    });

    it("emits devices when an identity frame really changes a field", async () => {
        const { emitter, registry } = create();
        registry.register(registration());
        await flushMicrotasks();

        let count = 0;
        emitter.on("devices", () => count++);

        registry.register(registration({ version: "1.0.30" }));
        await flushMicrotasks();

        assert.equal(count, 1);
        assert.equal(registry.getDevice("AAAAA7")?.version, "1.0.30");
    });

    it("uses the configured BLE tracker timeout", () => {
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
        try {
            const { emitter, registry } = create(2_500);
            registry.register(registration({ connection: "ble" }));

            const disconnected: Events["tracker:disconnected"][] = [];
            emitter.on("tracker:disconnected", (event) => disconnected.push(event));

            mock.timers.tick(2_499);
            assert.deepEqual(disconnected, []);
            mock.timers.tick(1);
            assert.deepEqual(disconnected, [{ trackerId: "AAAAA7:0", deviceId: "AAAAA7", reason: "timeout", timeoutMs: 2_500 }]);
        } finally {
            mock.timers.reset();
        }
    });

    it("uses a 3-second silence timeout for BLE by default", () => {
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
        try {
            const { emitter, registry } = create();
            registry.register(registration({ connection: "ble" }));

            const disconnected: Events["tracker:disconnected"][] = [];
            emitter.on("tracker:disconnected", (event) => disconnected.push(event));

            mock.timers.tick(2_999);
            assert.deepEqual(disconnected, []);
            mock.timers.tick(1);
            assert.deepEqual(disconnected, [{ trackerId: "AAAAA7:0", deviceId: "AAAAA7", reason: "timeout", timeoutMs: 3_000 }]);
        } finally {
            mock.timers.reset();
        }
    });

    it("includes the timeout duration when a tracker is marked lost due to timeout", () => {
        const { emitter, registry } = create(2_500);
        registry.register(registration({ connection: "ble" }));

        const disconnected: Events["tracker:disconnected"][] = [];
        emitter.on("tracker:disconnected", (event) => disconnected.push(event));

        registry.markTrackerLost("AAAAA7:0", "timeout");

        assert.deepEqual(disconnected, [{ trackerId: "AAAAA7:0", deviceId: "AAAAA7", reason: "timeout", timeoutMs: 2_500 }]);
    });

    it("includes the timeout duration when disconnecting a tracker with timeout reason", () => {
        const { emitter, registry } = create(2_500);
        const tracker = registry.register(registration({ connection: "ble" })).trackers[0];
        assert.ok(tracker);

        const disconnected: Events["tracker:disconnected"][] = [];
        emitter.on("tracker:disconnected", (event) => disconnected.push(event));

        registry.disconnectTracker(tracker, "timeout");

        assert.deepEqual(disconnected, [{ trackerId: "AAAAA7:0", deviceId: "AAAAA7", reason: "timeout", timeoutMs: 2_500 }]);
    });

    it("omits the timeout duration for non-timeout disconnect reasons", () => {
        const { emitter, registry } = create(2_500);
        const tracker = registry.register(registration({ connection: "ble" })).trackers[0];
        assert.ok(tracker);

        const disconnected: Events["tracker:disconnected"][] = [];
        emitter.on("tracker:disconnected", (event) => disconnected.push(event));

        registry.disconnectTracker(tracker, "remote");

        assert.deepEqual(disconnected, [{ trackerId: "AAAAA7:0", deviceId: "AAAAA7", reason: "remote" }]);
    });

    it("clears rssi when a tracker times out", () => {
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
        try {
            const { registry } = create();
            registry.register(registration());
            registry.setRssi("AAAAA7:0", -64, -70);
            assert.equal(registry.getTracker("AAAAA7:0")?.rssi, -64);

            mock.timers.tick(10_000);

            const tracker = registry.getTracker("AAAAA7:0");
            assert.equal(tracker?.connected, false);
            assert.equal(tracker?.rssi, undefined);
            assert.equal(tracker?.sensorRssi, undefined);
        } finally {
            mock.timers.reset();
        }
    });

    it("removes one slot's device and leaves the others", () => {
        const { emitter, registry } = create();
        registry.register(registration());
        registry.register(registration({ deviceId: "B1TEST", endpointId: "COM5" }));

        const disconnected: string[] = [];
        emitter.on("device:disconnected", ({ deviceId, reason }) => disconnected.push(`${deviceId}:${reason}`));

        registry.removeDeviceAt("COM4", "0", "requested");

        assert.deepEqual(disconnected, ["AAAAA7:requested"]);
        assert.deepEqual(
            registry.listDevices().map((device) => device.deviceId),
            ["B1TEST"],
        );
        // the forgotten slot can't be handed back by a later lookup
        assert.equal(registry.deviceAt("COM4", "0"), undefined);
    });

    it("does not remove a device that moved to another slot", () => {
        const { emitter, registry } = create();
        registry.register(registration());
        registry.register(registration({ endpointId: "COM5" }));

        const disconnected: string[] = [];
        emitter.on("device:disconnected", ({ deviceId }) => disconnected.push(`${deviceId}:${deviceId}`));

        // COM4:0 is now empty; the serial lives on COM5, so removing the old slot must leave it alone
        registry.removeDeviceAt("COM4", "0", "requested");

        assert.deepEqual(disconnected, []);
        assert.equal(registry.getDevice("AAAAA7")?.endpointId, "COM5");
    });

    it("emits settings only when they change", () => {
        const { emitter, registry } = create();
        registry.register(registration());

        const events: TrackerSettings[] = [];
        emitter.on("settings", ({ settings }) => events.push(settings));

        const settings: TrackerSettings = {
            sensorMode: 1,
            fpsMode: 100,
            sensorAutoCorrection: ["accel", "gyro"],
            ankleMotionDetection: true,
        };

        registry.setSettings("AAAAA7", settings);
        // same values, different array order
        registry.setSettings("AAAAA7", { ...settings, sensorAutoCorrection: ["gyro", "accel"] });
        registry.setSettings("AAAAA7", { ...settings, fpsMode: 50 });

        assert.equal(events.length, 2);
        assert.deepEqual(events[0], settings);
        assert.equal(events[1]?.fpsMode, 50);
    });
});
