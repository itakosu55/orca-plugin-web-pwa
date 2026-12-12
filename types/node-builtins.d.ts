declare namespace NodeJS {
  interface ErrnoException extends Error {
    errno?: number;
    code?: string;
    path?: string;
    syscall?: string;
  }
  type ProcessEnv = Record<string, string | undefined>;
  interface Timeout {
    unref(): this;
    ref(): this;
  }
}

declare interface Buffer extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string;
  indexOf(value: number | string, byteOffset?: number): number;
  subarray(start?: number, end?: number): Buffer;
  equals(otherBuffer: Uint8Array): boolean;
  readUInt16LE(offset: number): number;
  readUInt32BE(offset: number): number;
  readUInt32LE(offset: number): number;
  writeUInt32BE(value: number, offset: number): number;
  writeUInt32LE(value: number, offset: number): number;
  writeUInt16LE(value: number, offset: number): number;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
}

declare const Buffer: {
  from(value: string | Uint8Array | readonly number[], encoding?: string): Buffer;
  alloc(size: number): Buffer;
  concat(list: readonly Uint8Array[]): Buffer;
  byteLength(string: string, encoding?: string): number;
};

declare module "node:zlib" {
  export function deflateSync(buf: Uint8Array, options?: { level?: number }): Buffer;
  export function inflateSync(buf: Uint8Array, options?: { maxOutputLength?: number }): Buffer;
}

declare module "node:crypto" {
  export interface Hash {
    update(data: string | Uint8Array): this;
    digest(encoding: "base64" | "hex"): string;
  }
  export function createHash(algorithm: string): Hash;
  export function randomBytes(size: number): Buffer;
}

declare const process: {
  readonly pid: number;
  readonly platform: string;
  readonly execPath: string;
  readonly resourcesPath?: string;
  readonly versions?: Record<string, string | undefined>;
  readonly argv: string[];
  readonly env: NodeJS.ProcessEnv;
  cwd(): string;
  exit(code?: number): never;
};

declare module "node:fs" {
  export interface Stats {
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    ino: number;
    dev: number;
    isFile(): boolean;
    isDirectory(): boolean;
  }
  export function existsSync(path: string): boolean;
  export function statSync(path: string): Stats;
  export function readFileSync(path: string): Buffer;
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function writeFileSync(path: string, data: string | Uint8Array): void;
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function openSync(path: string, flags: string): number;
  export function readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null
  ): number;
  export function closeSync(fd: number): void;
}

declare module "node:os" {
  export function homedir(): string;
  export function hostname(): string;
  export function tmpdir(): string;
}

declare module "node:path" {
  export const sep: string;
  export const delimiter: string;
  export const posix: typeof import("node:path");
  export const win32: typeof import("node:path");
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function isAbsolute(p: string): boolean;
  export function dirname(p: string): string;
  export function basename(p: string): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
}

declare module "node:child_process" {
  export interface ExecFileOptions {
    timeout?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    windowsVerbatimArguments?: boolean;
  }
  export interface ChildProcess {
    readonly stdin: { end(data?: string): void } | null;
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): ChildProcess;
}

declare module "node:util" {
  export function promisify<T1, T2, T3, R>(
    fn: (arg1: T1, arg2: T2, arg3: T3, cb: (err: Error | null, ...res: R[]) => void) => unknown
  ): (arg1: T1, arg2: T2, arg3: T3) => Promise<{ stdout: string; stderr: string }>;
}

declare module "node:net" {
  export interface AddressInfo {
    port: number;
    family: string;
    address: string;
  }
  export class Socket {
    readonly destroyed: boolean;
    readonly writableEnded: boolean;
    setNoDelay(noDelay?: boolean): this;
    setTimeout(timeout: number, callback?: () => void): this;
    write(data: string | Uint8Array): boolean;
    end(data?: string | Uint8Array): this;
    destroy(error?: Error): this;
    pipe<T extends Socket>(destination: T, options?: { end?: boolean }): T;
    on(event: "data", listener: (chunk: Buffer) => void): this;
    on(event: "end" | "close" | "drain", listener: () => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    once(event: "connect" | "end" | "close", listener: () => void): this;
    once(event: "error", listener: (err: Error) => void): this;
  }
  export class Server {
    listen(port: number, host: string, listeningListener?: () => void): this;
    close(cb?: (err?: Error) => void): this;
    address(): AddressInfo | string | null;
  }
  export function createServer(): Server;
  export function connect(options: { host: string; port: number }): Socket;
}

declare module "node:http" {
  import type { Socket } from "node:net";

  export type IncomingHttpHeaders = Record<string, string | string[] | undefined>;
  export type OutgoingHttpHeaders = Record<string, string | number | string[] | undefined>;

  export class IncomingMessage {
    method?: string;
    url?: string;
    httpVersion: string;
    statusCode?: number;
    statusMessage?: string;
    headers: IncomingHttpHeaders;
    rawHeaders: string[];
    socket: Socket;
    on(event: "data", listener: (chunk: Buffer) => void): this;
    on(event: "end" | "aborted" | "close", listener: () => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    pipe<T>(destination: T, options?: { end?: boolean }): T;
    resume(): this;
    destroy(error?: Error): this;
  }

  export class ServerResponse {
    statusCode: number;
    headersSent: boolean;
    writableEnded: boolean;
    writeHead(statusCode: number, statusMessage?: string, headers?: OutgoingHttpHeaders): this;
    writeHead(statusCode: number, headers?: OutgoingHttpHeaders): this;
    setHeader(name: string, value: string | number | readonly string[]): this;
    end(chunk?: string | Uint8Array, cb?: () => void): this;
    on(event: "close" | "finish", listener: () => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    destroy(error?: Error): this;
  }

  export class ClientRequest {
    on(event: "error", listener: (err: Error) => void): this;
    on(event: "timeout", listener: () => void): this;
    setTimeout(timeout: number, callback?: () => void): this;
    end(chunk?: string | Uint8Array): this;
    destroy(error?: Error): this;
  }

  export interface RequestOptions {
    host?: string;
    hostname?: string;
    port?: number;
    method?: string;
    path?: string;
    headers?: OutgoingHttpHeaders;
    timeout?: number;
  }

  export class Server {
    listening: boolean;
    listen(port: number, host: string, listeningListener?: () => void): this;
    close(cb?: (err?: Error) => void): this;
    closeAllConnections?: () => void;
    address(): { port: number; family: string; address: string } | string | null;
    on(event: "request", listener: (req: IncomingMessage, res: ServerResponse) => void): this;
    on(event: "connection", listener: (socket: Socket) => void): this;
    on(
      event: "upgrade",
      listener: (req: IncomingMessage, socket: Socket, head: Buffer) => void
    ): this;
    on(event: "clientError", listener: (err: Error, socket: Socket) => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    once(event: "listening" | "close", listener: () => void): this;
    once(event: "error", listener: (err: Error) => void): this;
    removeListener(event: string, listener: (...args: never[]) => void): this;
  }

  export function createServer(
    requestListener?: (req: IncomingMessage, res: ServerResponse) => void
  ): Server;
  export function request(
    options: RequestOptions,
    callback?: (res: IncomingMessage) => void
  ): ClientRequest;
}
