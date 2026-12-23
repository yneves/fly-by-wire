import fs from 'node:fs';
import path from 'node:path';

export class FlightRecorder {
  constructor(logPath) {
    this.logPath = logPath;
    this.events = [];
    this.seq = 0;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, '', 'utf8');
  }

  emit(type, payload = {}) {
    this.seq += 1;
    const entry = {
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      ...payload,
    };
    this.events.push(entry);
    fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }
}

export function readFlightLog(logPath) {
  const raw = fs.readFileSync(logPath, 'utf8');
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
