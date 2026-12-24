import type { FlightEvent, FlightEventByType } from './types.ts';

function assertNever(value: never): never {
  throw new Error(`Unhandled flight event: ${JSON.stringify(value)}`);
}

function isReadonlyArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function renderTrace(events: readonly FlightEvent[]): string {
  if (!isReadonlyArray(events) || events.length === 0) {
    return '(empty flight log)';
  }
  const pre = events.find((e): e is FlightEventByType<'PREFLIGHT'> => e.type === 'PREFLIGHT');
  const lines: string[] = [];
  lines.push(
    `FLIGHT ${pre?.flight ?? 'unknown'}  ir=${String(pre?.irHash ?? '').slice(0, 12)}  tension<=${pre?.tension ?? '?'}  measure<=${pre?.measureLoc ?? '?'}loc`
  );
  lines.push('------------------------------------------------------------------------');

  for (const e of events) {
    const seq = String(e.seq ?? 0).padStart(3, '0');
    switch (e.type) {
      case 'PREFLIGHT':
        break;
      case 'BAR_START':
        lines.push(
          `${seq}  | BAR ${e.bar} [${e.kind}]${e.targets.length ? ` ${e.targets.join(' || ')}` : ''}${e.pulse ? ` under ${e.pulse}` : ''}`
        );
        break;
      case 'LANE_START':
        lines.push(`${seq}  |   > lane ${e.lane} (attempt ${e.attempt}, tension ${e.tension}/${e.maxTension})`);
        break;
      case 'PULSE':
        lines.push(`${seq}  |     ~ pulse ${e.pulse}: ${e.ok ? 'PASS' : `FAIL hash=${e.errorHash}`} (${e.durationMs}ms)`);
        break;
      case 'FLUTTER_TRIP':
        lines.push(`${seq}  |     ! FLUTTER ${e.lane}: repeat hash=${e.errorHash} -> ${e.action}`);
        break;
      case 'SHOCK_TRIP':
        lines.push(`${seq}  |     ! SHOCK ${e.lane}: ${e.loc} LOC > ${e.limit} -> ${e.action}`);
        break;
      case 'SHOCK_SPLIT':
        lines.push(`${seq}  |     ! SHOCK_SPLIT ${e.lane}: split <= ${e.splitLoc} LOC (${e.splitAttempt}/${e.maxSplits})`);
        break;
      case 'OWNERSHIP_VIOLATION':
        lines.push(`${seq}  |     ! OWNERSHIP_VIOLATION ${e.lane}: ${e.files.join(', ')}`);
        break;
      case 'STALE_ENVELOPE':
        lines.push(`${seq}  |   ! STALE_ENVELOPE: age=${Math.round(e.ageMs / 1000)}s > ${Math.round(e.limitMs / 1000)}s`);
        break;
      case 'LOCK_TAMPER':
        lines.push(`${seq}  |     ! LOCK_TAMPER ${e.lane}: ${e.files.map((f) => `${f.file}(${f.reason})`).join(', ')}`);
        break;
      case 'LANE_DONE':
        lines.push(`${seq}  |   < lane ${e.lane}: ${e.status}${e.loc !== undefined ? ` (${e.loc} LOC)` : ''}`);
        break;
      case 'VOTE_CHANNEL':
        lines.push(
          `${seq}  |   v vote[${e.channel}] (${e.kind}): ${e.ok ? 'PASS' : 'FAIL'}${e.durationMs !== undefined ? ` (${e.durationMs}ms)` : ''}`
        );
        break;
      case 'VOTE_CLASH':
        lines.push(`${seq}  |   ! VOTE_CLASH on ${e.vote}: -> ${e.action}`);
        break;
      case 'SOAK':
        lines.push(`${seq}  |   ~ soak ${e.durationRaw ?? `${e.durationMs}ms`}${e.skipped ? ' (skipped)' : ''}`);
        break;
      case 'MERGE':
        lines.push(`${seq}  |   >> land ${e.lane}: ${e.status}${e.commit ? ` (${e.commit})` : ''}`);
        break;
      case 'RISK_PACKET':
        lines.push(`${seq}  |   >> risk_packet: files=${e.fileCount} loc=${e.totalLoc} tier=${e.blastTier}`);
        break;
      case 'WAKE':
        lines.push(`${seq}  |   >> wake: subtract=${e.subtract} distilled=${e.distilledCount}`);
        break;
      case 'TOWER_CLEARANCE':
        lines.push(
          `${seq}  |   @ TOWER ${e.decision}: zones=[${e.zones.join(', ')}]${e.clearanceId ? ` id=${e.clearanceId}` : ''} (${e.reason})`
        );
        break;
      case 'TOWER_NOTAM':
        lines.push(`${seq}  |   @ NOTAM [${e.kind}] head=${e.headSha.slice(0, 8)} zones=[${e.zones.join(', ')}] ${e.summary}`);
        break;
      case 'GO_AROUND':
        lines.push(
          `${seq}  |   @ GO_AROUND (${e.attempt}/${e.maxGoArounds}) [${e.mode}] ${e.fromSha.slice(0, 8)} -> ${e.toSha.slice(0, 8)} zones=[${e.affectedZones.join(', ')}]`
        );
        break;
      case 'TOWER_RELEASE':
        lines.push(
          `${seq}  |   @ TOWER RELEASE id=${e.clearanceId} outcome=${e.outcome}${e.landedSha ? ` sha=${e.landedSha.slice(0, 8)}` : ''}`
        );
        break;
      case 'MANUAL':
        lines.push(`${seq}  |   ! MANUAL_HANDOFF: ${e.reason}`);
        break;
      case 'ABORT':
        lines.push(`${seq}  |   X ABORT: ${e.reason}`);
        break;
      case 'COMPLETE':
        lines.push('------------------------------------------------------------------------');
        lines.push(
          `${seq}  || ${e.status}  merged=${e.mergedCount ?? 0}  maxTension=${e.maxTensionObserved ?? 0}  flutters=${e.flutters ?? 0}  shocks=${e.shocks ?? 0}  clashes=${e.clashes ?? 0}`
        );
        break;
      default:
        assertNever(e);
    }
  }
  return lines.join('\n');
}
