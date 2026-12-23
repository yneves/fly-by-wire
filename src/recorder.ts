import fs from 'node:fs';
import path from 'node:path';
import type { FlightEvent, FlightEventByType, FlightEventPayloadMap, FlightEventType } from './types.ts';

export class FlightRecorder {
  readonly logPath: string;
  readonly events: FlightEvent[];
  private seq: number;

  constructor(logPath: string) {
    this.logPath = logPath;
    this.events = [];
    this.seq = 0;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, '', 'utf8');
  }

  emit<K extends FlightEventType>(type: K, payload: FlightEventPayloadMap[K]): FlightEventByType<K> {
    this.seq += 1;
    const entry = {
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      ...payload,
    } as FlightEventByType<K>;
    this.events.push(entry as FlightEvent);
    fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }
}

export function readFlightLog(logPath: string): FlightEvent[] {
  const raw = fs.readFileSync(logPath, 'utf8');
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FlightEvent);
}
