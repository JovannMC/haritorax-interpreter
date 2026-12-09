import { bodyPartOfTracker, roleFromBodyPart } from "./dongle.js";
import { magStatusFromByte, readImuStatusWord } from "../codec/imu.js";
import type {
    AccelAccuracy,
    BodyPart,
    FpsMode,
    ImuRole,
    MagStatus,
    SensorAutoCorrection,
    SensorMode,
    TrackerModel,
    TrackerSettings,
} from "../../types.js";

export type BleCharacteristic =
    | "manufacturer"
    | "model-number"
    | "serial-number"
    | "hardware-revision"
    | "firmware-revision"
    | "software-revision"
    | "battery-level"
    | "battery-voltage"
    | "charge-status"
    | "sensor"
    | "sensor2"
    | "accel-accuracy"
    | "number-of-imu"
    | "magnetometer"
    | "main-button"
    | "secondary-button"
    | "tertiary-button"
    | "fps"
    | "tof"
    | "sensor-mode"
    | "wireless-mode"
    | "auto-calibration"
    | "body-part"
    | "body-part-write"
    | "sensor-data-control"
    | "wired-auto-calibration";

const BLE_CHARACTERISTICS: Readonly<Record<string, BleCharacteristic>> = Object.freeze({
    "2a29": "manufacturer",
    "2a24": "model-number",
    "2a25": "serial-number",
    "2a27": "hardware-revision",
    "2a26": "firmware-revision",
    "2a28": "software-revision",
    "2a19": "battery-level",
    ef843b5490a911eda1eb0242ac120002: "battery-voltage",
    ef843cb290a911eda1eb0242ac120002: "charge-status",
    "00dbf1c690aa11eda1eb0242ac120002": "sensor",
    "00dbc40090aa11eda1eb0242ac120002": "sensor2",
    "00dbc40190aa11eda1eb0242ac120002": "accel-accuracy",
    "00dbf07c90aa11eda1eb0242ac120002": "number-of-imu",
    "00dbf30690aa11eda1eb0242ac120002": "magnetometer",
    "00dbf45090aa11eda1eb0242ac120002": "main-button",
    "00dbf58690aa11eda1eb0242ac120002": "secondary-button",
    "00dbf6a890aa11eda1eb0242ac120002": "tertiary-button",
    ef84420290a911eda1eb0242ac120002: "fps",
    ef8443f690a911eda1eb0242ac120002: "tof",
    ef8445c290a911eda1eb0242ac120002: "sensor-mode",
    ef84c30090a911eda1eb0242ac120002: "wireless-mode",
    ef84c30590a911eda1eb0242ac120002: "auto-calibration",
    ef84c30190a911eda1eb0242ac120002: "body-part",
    // writing body part here, tracker confirms by notifying "body-part"
    ef84c30490a911eda1eb0242ac120002: "body-part-write",
    // wired trackers only, only sends data when this is set to 1
    ef84476690a911eda1eb0242ac120002: "sensor-data-control",
    // wired trackers only, for "sensor auto correction" flags (dcal_flags in serial)
    ef84490090a911eda1eb0242ac120002: "wired-auto-calibration",
});

export function bleCharacteristicFromUuid(uuid: string): BleCharacteristic | undefined {
    const key = uuid.toLowerCase().replace(/-/g, "");
    // standard characteristics use the 16-bit form inside the Bluetooth base UUID, some backends give the full 128-bit one
    const standard = /^0000([0-9a-f]{4})00001000800000805f9b34fb$/.exec(key);

    return BLE_CHARACTERISTICS[standard?.[1] ?? key];
}

export interface BleDeviceName {
    model: TrackerModel;
    localName: string;
    serial: string;
}

const BLE_NAME_PREFIXES: ReadonlyArray<{ prefix: string; model: TrackerModel }> = Object.freeze([
    { prefix: "haritoraxw-", model: "wireless" },
    { prefix: "haritorax2-", model: "x2" },
    { prefix: "haritorax1.1b-", model: "wired" },
    { prefix: "haritorax1.1-", model: "wired" },
    { prefix: "haritorax-", model: "wired" },
]);

export function parseBleDeviceName(localName: string | undefined): BleDeviceName | undefined {
    if (!localName) return undefined;

    const lower = localName.toLowerCase();
    for (const { prefix, model } of BLE_NAME_PREFIXES) {
        if (!lower.startsWith(prefix)) continue;

        const serial = localName.slice(prefix.length).trim();
        return serial ? { model, localName, serial } : undefined;
    }

    return undefined;
}

export interface BleImuSlice {
    payload: Uint8Array;
    index: number;
    role: ImuRole;
    // raw range sensor value (see decodeRange)
    range?: number;
}

// frames of the `sensor` characteristic, which has no status word:
// 14 bytes [IMU0 14]
// 16 bytes [IMU0 14][range 2]
// 28 bytes [IMU0 14][IMU1 14]
// 30 bytes [IMU0 14][range 2][IMU1 14]
// deviceImuCount is from numberOfImu characteristic, if known, otherwise inferred from length
export function splitBleImu(data: Uint8Array, bodyPart: BodyPart, deviceImuCount?: number): BleImuSlice[] {
    if (data.length < 14) return [];

    const hasRange = data.length === 16 || data.length === 30;
    const imuCount = deviceImuCount ?? (data.length >= 28 ? 2 : 1);
    const range = hasRange ? bleUint16(data, 14) : undefined;
    const slices: BleImuSlice[] = [
        {
            payload: data.slice(0, 14),
            index: 0,
            role: roleFromBodyPart(bodyPart, 0, imuCount),
            ...(range === undefined ? {} : { range }),
        },
    ];

    const secondOffset = hasRange ? 16 : 14;
    if (data.length >= secondOffset + 14) {
        slices.push({
            payload: data.slice(secondOffset, secondOffset + 14),
            index: 1,
            role: roleFromBodyPart(bodyPart, 1, imuCount),
        });
    }

    return slices;
}

export function bleText(data: Uint8Array): string {
    let text = "";
    for (const byte of data) {
        if (byte === 0) break;
        text += String.fromCharCode(byte);
    }

    return text.trim();
}

export function bleUint8(data: Uint8Array): number | undefined {
    return data.length > 0 ? data[0] : undefined;
}

export function bleBatteryVoltage(data: Uint8Array): number | undefined {
    // int16LE
    const low = data[0];
    const high = data[1];
    if (low === undefined || high === undefined) return undefined;

    return low | (high << 8);
}

export function bleChargeStatus(data: Uint8Array): "discharging" | "charging" | "charged" | "unknown" {
    switch (bleUint8(data)) {
        case 0:
            return "discharging";
        case 1:
            return "charging";
        case 2:
            return "charged";
        default:
            return "unknown";
    }
}

export function bleMagStatus(data: Uint8Array): MagStatus | undefined {
    const value = bleUint8(data);
    return value === undefined ? undefined : magStatusFromByte(value);
}

// sensor2 frames carry the same status word as dongle frames at bytes 14-15, see readImuStatusWord
export function bleStatusWord(data: Uint8Array): number | undefined {
    return readImuStatusWord(data);
}

// one byte with 2 bits per IMU, first IMU in bits 0-1
export function bleAccelAccuracy(data: Uint8Array, imuIndex: number): AccelAccuracy | undefined {
    const value = bleUint8(data);
    return value === undefined ? undefined : (((value >> (imuIndex * 2)) & 3) as AccelAccuracy);
}

export interface BleSensor2Slice {
    payload: Uint8Array;
    status: number;
    index: number;
    role: ImuRole;
    // raw range sensor value (see decodeRange)
    range?: number;
}

export interface BleSensor2Frame {
    offset: number;
    status: number;
    index: number;
    role: ImuRole;
    // raw range sensor value (see decodeRange)
    range?: number;
}

// see splitBleImu, but sensor2 frames have a status word at bytes 14-15
export function splitBleSensor2(data: Uint8Array, bodyPart: BodyPart, deviceImuCount?: number): BleSensor2Slice[] {
    return splitBleSensor2Frames(data, bodyPart, deviceImuCount).map(({ offset, ...slice }) => ({
        ...slice,
        payload: data.slice(offset, offset + 14),
    }));
}

// internal consumers can decode directly from the notification buffer using these offsets
export function splitBleSensor2Frames(data: Uint8Array, bodyPart: BodyPart, deviceImuCount?: number): BleSensor2Frame[] {
    const status = readImuStatusWord(data);
    if (status === undefined) return [];

    const hasRange = data.length === 18 || data.length === 32;
    const imuCount = deviceImuCount ?? (data.length >= 30 ? 2 : 1);
    const range = hasRange ? bleUint16(data, 16) : undefined;
    switch (data.length) {
        case 16:
            return [{ offset: 0, status, index: 0, role: roleFromBodyPart(bodyPart, 0, imuCount) }];
        case 18:
            return [{ offset: 0, status, index: 0, role: roleFromBodyPart(bodyPart, 0, imuCount), range }];
        case 30:
            return [
                { offset: 0, status, index: 0, role: roleFromBodyPart(bodyPart, 0, imuCount) },
                { offset: 16, status, index: 1, role: roleFromBodyPart(bodyPart, 1, imuCount) },
            ];
        case 32:
            return [
                { offset: 0, status, index: 0, role: roleFromBodyPart(bodyPart, 0, imuCount), range },
                { offset: 18, status, index: 1, role: roleFromBodyPart(bodyPart, 1, imuCount) },
            ];
        default:
            return [];
    }
}

// one byte per IMU on the magnetometer characteristic
export function bleMagStatusAt(data: Uint8Array, index: number): MagStatus | undefined {
    const value = data[index];
    return value === undefined ? undefined : magStatusFromByte(value);
}

// wired trackers send the `magf_status` digits of their `s:` frame as ASCII ("0" to "3")
export function bleWiredMagStatusAt(data: Uint8Array, index: number): MagStatus | undefined {
    const value = data[index];
    if (value === undefined || value < 0x30 || value > 0x33) return undefined;

    return magStatusFromByte(value - 0x30);
}

export function bleUint16(data: Uint8Array, offset: number): number | undefined {
    const low = data[offset];
    const high = data[offset + 1];
    if (low === undefined || high === undefined) return undefined;

    return low | (high << 8);
}

export function bleBodyPart(data: Uint8Array): BodyPart | undefined {
    const value = bleUint8(data);
    if (value === undefined || value === 0) return undefined;

    return bodyPartOfTracker(value.toString(16));
}

export function bleSensorMode(data: Uint8Array): SensorMode | undefined {
    const value = bleUint8(data);
    if (value === 5) return 1;
    if (value === 8) return 2;
    return undefined;
}

export function bleFpsMode(data: Uint8Array): FpsMode | undefined {
    const value = bleUint8(data);
    if (value === 1) return 50;
    if (value === 2) return 100;
    return undefined;
}

export function bleAutoCorrection(value: number): SensorAutoCorrection[] {
    return (["accel", "gyro", "mag"] as const).filter((_, index) => value & (1 << index));
}

export interface BleSettingValues {
    sensorMode: number;
    fpsMode: number;
    autoCorrection: number;
    tof: number;
}

export function bleSettingValues(settings: TrackerSettings): BleSettingValues {
    let autoCorrection = 0;
    if (settings.sensorAutoCorrection.includes("accel")) autoCorrection |= 1;
    if (settings.sensorAutoCorrection.includes("gyro")) autoCorrection |= 2;
    if (settings.sensorAutoCorrection.includes("mag")) autoCorrection |= 4;

    return {
        sensorMode: settings.sensorMode === 1 ? 5 : 8,
        fpsMode: settings.fpsMode === 50 ? 1 : 2,
        autoCorrection,
        tof: settings.ankleMotionDetection ? 1 : 0,
    };
}
