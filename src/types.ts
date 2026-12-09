export type TrackerModel = "wireless" | "x2" | "wired";
export type WiredTrackerModel = "1.0" | "1.1" | "1.1b";

export const MODEL_DISPLAY_NAME: Readonly<Record<TrackerModel, string>> = Object.freeze({
    x2: "HaritoraX 2",
    wireless: "HaritoraX Wireless",
    wired: "HaritoraX Wired",
});

export function displayModelName(device: Pick<DeviceSnapshot, "model" | "wiredModel">): string {
    const base = MODEL_DISPLAY_NAME[device.model];
    return device.model === "wired" && device.wiredModel ? `${base} ${device.wiredModel}` : base;
}

export type BodyPart =
    | "chest"
    | "hip"
    | "leftKnee"
    | "leftAnkle"
    | "rightKnee"
    | "rightAnkle"
    | "leftElbow"
    | "rightElbow"
    | "leftWrist"
    | "rightWrist"
    | "leftHand"
    | "rightHand"
    | "head"
    | "leftFoot"
    | "rightFoot"
    | "unassigned";

export type ImuRole = "ankle" | "knee" | "single";

export interface Vector {
    x: number;
    y: number;
    z: number;
}

export interface Quaternion {
    x: number;
    y: number;
    z: number;
    w: number;
}

export interface ImuSample {
    trackerId: string;
    deviceId: string;
    bodyPart: BodyPart;
    role: ImuRole;
    rotation: Quaternion;
    acceleration: Vector;
    // distance from the range sensor in mm
    range?: number;
    timestamp: number;
}

export type MagStatus = "great" | "okay" | "bad" | "veryBad" | "unknown";

// 0 no info, 1 low, 2 medium, 3 high
export type AccelAccuracy = 0 | 1 | 2 | 3;

export interface BatteryInfo {
    deviceId: string;
    level: number | null;
    voltage: number | null;
    chargeStatus: "discharging" | "charging" | "charged" | "unknown" | null;
    timestamp: number;
}

export interface RefreshOptions {
    force: true;
}

export interface DeviceInfo {
    deviceId: string;
    version: string;
    model: string;
    imuCount?: number;
    timestamp: number;
}

export type SensorMode = 1 | 2;
export type FpsMode = 50 | 100;
export type SensorAutoCorrection = "accel" | "gyro" | "mag";

export interface TrackerSettings {
    sensorMode: SensorMode;
    fpsMode: FpsMode;
    sensorAutoCorrection: SensorAutoCorrection[];
    ankleMotionDetection: boolean;
}

export type TrackerSetting = keyof TrackerSettings;

export interface SettingsApplyResult {
    applied: readonly TrackerSetting[];
    unsupported: readonly TrackerSetting[];
}

export interface SettingsWriteFailure {
    setting: TrackerSetting;
    characteristic: string;
    error: Error;
}

export type ConnectionKind = "ble" | "serial";

export type DisconnectReason = "requested" | "timeout" | "remote" | "error";

// port or peripheral we can talk to
export interface EndpointDescriptor {
    id: string;
    connection: ConnectionKind;
    displayName: string;
    model?: TrackerModel;
    // only on BLE endpoints
    serial?: string;
    rssi?: number;
    dongle?: "GX6" | "GX2";
    channel?: number;
}

export interface TrackerSnapshot {
    // `serialNumber:imuIndex` (e.g. A00000:1)
    trackerId: string;
    deviceId: string;
    endpointId: string;
    bodyPart: BodyPart;
    connected: boolean;
    lastSeen?: number;
    // dongle RSSI (dongle hearing tracker) OR ble RSSI (dongle hearing peripheral, i think)
    rssi?: number;
    // sensor RSSI (tracker hearing dongle)
    sensorRssi?: number;
    mag?: MagStatus;
    tap?: number;
    accelAccuracy?: AccelAccuracy;
}

export interface DeviceSnapshot {
    // serial number, e.g. "A00000"
    deviceId: string;
    endpointId: string;
    slot: string;
    imuCount: number;
    model: TrackerModel;
    // for wired trackers, the specific model of it (e.g. "1.1b")
    wiredModel?: WiredTrackerModel;
    // firmware version reported by the device (e.g. "1.0.5")
    version?: string;
    connection: ConnectionKind;
    trackers: TrackerSnapshot[];
    battery?: BatteryInfo;
    settings?: TrackerSettings;
    // for wired trackers, the link in use and the one it switches to on next boot(?)
    comm?: WiredComm;
    commNext?: WiredComm;
}

// 0, 1, 2, 3, 4, others
export type WiredComm = "BLT" | "BTSPP" | "BLE" | "ESPNOW" | "UART" | "Unknown";

export type LogLevel = "silent" | "error" | "warn" | "info" | "debug" | "trace";

export interface LogEntry {
    level: Exclude<LogLevel, "silent">;
    message: string;
    deviceId?: string;
    timestamp: number;
    data?: Record<string, unknown>;
}

/*
 * events
 */

export interface HaritoraXErrorEvent {
    error: Error;
    connection?: ConnectionKind;
    endpointId?: string;
    operation?: string;
    characteristic?: string;
    command?: string;
    identifier?: string;
    adapterState?: string;
}

export interface ConnectionErrorEvent extends HaritoraXErrorEvent {
    connection: ConnectionKind;
    operation: string;
}

export interface Events {
    error: HaritoraXErrorEvent;
    log: LogEntry;
    devices: { devices: DeviceSnapshot[] };
    // coalesced signal for any device/endpoint/tracker changes, so you can read the current state with the getters
    "devices:changed": undefined;

    // "endpoint" is the port/peripheral being talked to
    // for example, a single port from the GX dongle or single BLE peripheral
    "endpoint:connected": { endpointId: string; connection: ConnectionKind; displayName: string };
    "endpoint:disconnected": { endpointId: string; reason: DisconnectReason };

    // "device" is a physical device connected to an endpoint
    // it might have multiple IMUs like the HX2 leg/thigh combo (2 "tracker"s)
    "device:connected": {
        deviceId: string;
        endpointId: string;
        slot: string;
        connection: ConnectionKind;
        model: TrackerModel;
        wiredModel?: WiredTrackerModel;
        imuCount: number;
    };
    "device:disconnected": { deviceId: string; endpointId: string; reason: DisconnectReason };

    // "tracker" is an individual IMU of a device
    "tracker:connected": { trackerId: string; deviceId: string; endpointId: string; bodyPart: BodyPart };
    "tracker:disconnected": {
        trackerId: string;
        deviceId: string;
        reason: DisconnectReason;
        // present when the tracker disconnects due to its configured silence timeout
        timeoutMs?: number;
    };

    imu: ImuSample;
    battery: BatteryInfo;
    mag: { trackerId: string; deviceId: string; status: MagStatus };
    tap: { trackerId: string; deviceId: string; count: number };
    accelAccuracy: { trackerId: string; deviceId: string; accuracy: AccelAccuracy };
    rssi: {
        trackerId: string;
        deviceId: string;
        rssi: number;
        sensorRssi?: number;
    };
    info: DeviceInfo;
    settings: { deviceId: string; settings: TrackerSettings };
    channel: { endpointId: string; channel: number };
    identified: { trackerId: string; deviceId: string; bodyPart: BodyPart };
    paired: { endpointId: string; slot: string };
    unpaired: { endpointId: string; slot: string };
    button: { deviceId: string; trackerId?: string; button: "main" | "sub" | "sub2" };
}

export type Unsubscribe = () => void;

export type EventHandler<E extends keyof Events> = (payload: Events[E]) => void;
