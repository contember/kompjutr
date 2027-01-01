// CPU profiles of single commands over workerd's inspector. A native SQLite call is
// charged to `exec`, `next` or `toArray`, or to the JavaScript function that made it.

import { writeFileSync } from "node:fs";

interface Reply {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

const SAMPLING_INTERVAL_US = 500;

export class CpuProfiler {
  #next = 1;
  readonly #replies = new Map<number, Reply>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message: unknown = JSON.parse(String(event.data));
      if (typeof message !== "object" || message === null) return;
      const id: unknown = Reflect.get(message, "id");
      if (typeof id !== "number") return;
      const reply = this.#replies.get(id);
      this.#replies.delete(id);
      const error: unknown = Reflect.get(message, "error");
      if (error === undefined) reply?.resolve(Reflect.get(message, "result"));
      else reply?.reject(new Error(JSON.stringify(error)));
    });
  }

  static async connect(inspector: URL, worker: string): Promise<CpuProfiler> {
    const list: unknown = await (await fetch(`http://${inspector.host}/json`)).json();
    const target: unknown = Array.isArray(list)
      ? list.find((entry) => String(Reflect.get(entry, "id")).includes(worker))
      : undefined;
    if (typeof target !== "object" || target === null) throw new Error("no inspector target");
    const socket = new WebSocket(String(Reflect.get(target, "webSocketDebuggerUrl")));
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("inspector connection failed")));
    });
    const profiler = new CpuProfiler(socket);
    await profiler.#send("Profiler.enable");
    await profiler.#send("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL_US });
    return profiler;
  }

  #send(method: string, params: object = {}): Promise<unknown> {
    const id = this.#next++;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.#replies.set(id, { resolve, reject }));
  }

  async start(): Promise<void> {
    await this.#send("Profiler.start");
  }

  async stop(path: string): Promise<void> {
    const result = await this.#send("Profiler.stop");
    if (typeof result !== "object" || result === null) throw new Error("no CPU profile");
    writeFileSync(path, JSON.stringify(Reflect.get(result, "profile")));
  }

  close(): void {
    this.socket.close();
  }
}
