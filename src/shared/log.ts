import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { LogEntry } from "./types.ts";
import { redact, redactDeep } from "./redact.ts";

export class Logger {
  private ring: LogEntry[] = [];
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly logPath: string,
    private readonly max = 300,
  ) {}

  info(event: string, message: string, siteId?: string, fields?: Record<string, unknown>): void {
    this.push("info", event, message, siteId, fields);
  }

  warn(event: string, message: string, siteId?: string, fields?: Record<string, unknown>): void {
    this.push("warn", event, message, siteId, fields);
  }

  error(event: string, message: string, siteId?: string, fields?: Record<string, unknown>): void {
    this.push("error", event, message, siteId, fields);
  }

  recent(limit = 100): LogEntry[] {
    return this.ring.slice(-limit).reverse();
  }

  private push(
    level: LogEntry["level"],
    event: string,
    message: string,
    siteId?: string,
    fields?: Record<string, unknown>,
  ): void {
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      event,
      message: redact(message),
      ...(siteId ? { siteId } : {}),
      ...(fields ? { fields: redactDeep(fields) as Record<string, unknown> } : {}),
    };
    this.ring.push(entry);
    if (this.ring.length > this.max) this.ring.splice(0, this.ring.length - this.max);
    // Fire-and-forget append; never let a log I/O error reject.
    this.writing = this.writing
      .then(async () => {
        await mkdir(dirname(this.logPath), { recursive: true });
        await appendFile(this.logPath, JSON.stringify(entry) + "\n", "utf8");
      })
      .catch(() => {});
    if (level === "error") console.error(`[welfare-hub] ${event}: ${entry.message}`);
    else if (level === "warn") console.warn(`[welfare-hub] ${event}: ${entry.message}`);
  }

  async flush(): Promise<void> {
    await this.writing.catch(() => {});
  }
}
