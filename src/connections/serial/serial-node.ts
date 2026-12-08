import { autoDetect } from "@serialport/bindings-cpp";
import { SerialPortStream } from "@serialport/stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SerialConnection } from "./index.js";
import type { SerialBackend, SerialOptions } from "./index.js";
import type { Connection } from "../contract.js";
import { Logger } from "../../lib/logging.js";

// from haritora_setting.json in HaritoraConfigurator
const BAUD_RATE = 500_000;
const execFileAsync = promisify(execFile);

export interface NodeSerialOptions extends SerialOptions {
    backend?: SerialBackend;
    autoBindWired?: boolean;
}

export type CommandRunner = (command: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<string>;

export function createSerialConnection(options: NodeSerialOptions = {}): Connection {
    return new SerialConnection(options.backend ?? createNodeBackend(options), options);
}

function createNodeBackend(options: NodeSerialOptions): SerialBackend {
    const binding = autoDetect();
    const operationTimeoutMs = options.operationTimeoutMs ?? 5_000;

    const log = options.logger ?? new Logger("silent");

    return {
        list: async (listOptions) => {
            if (options.autoBindWired) await autoBindWiredPorts(log, listOptions?.signal, operationTimeoutMs);
            return waitWithDeadline(
                binding.list(),
                operationTimeoutMs,
                "Timed out enumerating serial ports",
                listOptions?.signal,
            );
        },
        open: async (path, signal) => {
            const port = new SerialPortStream({ path, baudRate: BAUD_RATE, binding, autoOpen: false });
            port.on("error", () => {});
            const opening = new Promise<void>((resolve, reject) => {
                port.open((error) => (error ? reject(error) : resolve()));
            });
            try {
                await waitWithDeadline(opening, operationTimeoutMs, `Timed out opening ${path}`, signal);
                return port;
            } catch (error) {
                void opening.then(
                    () => {
                        if (port.isOpen) port.close(() => {});
                    },
                    () => {},
                );
                throw error;
            }
        },
    };
}

export async function autoBindWiredPorts(
    log: Logger,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    run: CommandRunner = runCommand,
): Promise<void> {
    if (process.platform !== "linux") return;

    try {
        const devices = await run("bluetoothctl", ["devices", "Paired"], timeoutMs, signal);
        const candidates = [...devices.matchAll(/^Device\s+([0-9a-f:]{17})\s+(.+)$/gim)].filter((match) =>
            /haritora/i.test(match[2] ?? ""),
        );

        for (const candidate of candidates) {
            if (signal?.aborted) return;

            const address = candidate[1];
            if (!address) continue;

            const info = await run("bluetoothctl", ["info", address], timeoutMs, signal);
            if (!/Connected:\s+yes/i.test(info)) continue;

            const records = await run("sdptool", ["browse", address], timeoutMs, signal);
            if (!hasSerialPortService(records)) continue;

            const channel = /Channel:\s*(\d+)/i.exec(records)?.[1];
            if (!channel) continue;

            const device = await firstFreeRfcommDevice(run, timeoutMs, signal);
            if (device === undefined) return;

            await bindRfcomm(log, run, device, address, channel, timeoutMs, signal);
        }
    } catch (error) {
        reportBindFailure(log, error, "enumerate paired Bluetooth devices");
    }
}

async function bindRfcomm(
    log: Logger,
    run: CommandRunner,
    device: number,
    address: string,
    channel: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
): Promise<void> {
    try {
        await run("rfcomm", ["bind", String(device), address, channel], timeoutMs, signal);
        log.debug(`Bound ${address} to rfcomm${device}`);
    } catch (error) {
        reportBindFailure(log, error, `bind ${address} to rfcomm${device}`);
    }
}

function reportBindFailure(log: Logger, error: unknown, action: string): void {
    const hint = /operation not permitted|permission denied|eacces/i.test(String(error))
        ? " (run `sudo rfcomm bind <dev> <address> <channel>` or grant Bluetooth permissions)"
        : "";
    log.warn(
        `Could not ${action}, wired serial discovery is unavailable: ${error instanceof Error ? error.message : String(error)}${hint}`,
    );
}

function hasSerialPortService(records: string): boolean {
    return /Serial Port|0x1101|00001101-0000-1000-8000-00805f9b34fb/i.test(records);
}

async function firstFreeRfcommDevice(run: CommandRunner, timeoutMs: number, signal?: AbortSignal): Promise<number | undefined> {
    const existing = await run("rfcomm", ["-a"], timeoutMs, signal);
    const used = new Set(
        [...existing.matchAll(/rfcomm(\d+):/gi)].map((match) => Number.parseInt(match[1] ?? "", 10)).filter(Number.isInteger),
    );

    for (let device = 0; device < 16; device++) {
        if (!used.has(device)) return device;
    }
    return undefined;
}

async function runCommand(command: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
    const result = await execFileAsync(command, args, { encoding: "utf8", timeout: timeoutMs, signal });
    return result.stdout;
}

function waitWithDeadline<T>(operation: Promise<T>, timeoutMs: number, message: string, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Error(message));
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (callback: () => void): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            callback();
        };
        const onAbort = (): void => finish(() => reject(new Error(message)));
        const timer = setTimeout(() => finish(() => reject(new Error(message))), timeoutMs);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
        operation.then(
            (value) => finish(() => resolve(value)),
            (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
        );
    });
}

export type { PortSummary, SerialBackend, SerialOptions, SerialPort } from "./index.js";
