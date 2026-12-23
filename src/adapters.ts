import { runCleanCommand } from './sandbox.ts';
import type { ExecutionAdapter, HumanAdapter } from './types.ts';

export function createDryRunAdapter(): ExecutionAdapter {
  return {
    name: 'dry-run',
    async runLane({ lane }) {
      return {
        exitCode: 0,
        stdout: `[dry-run] lane ${lane.name} owns=[${lane.owns.join(', ')}]`,
        stderr: '',
        durationMs: 1,
        simulated: true,
      };
    },
    async runPulse({ pulse }) {
      return {
        exitCode: 0,
        stdout: `[dry-run] pulse ${pulse.name}`,
        stderr: '',
        durationMs: 1,
        simulated: true,
      };
    },
    async runChannel({ channel }) {
      return {
        exitCode: 0,
        stdout: `[dry-run] channel ${channel.kind}: ${channel.cmd}`,
        stderr: '',
        durationMs: 1,
        simulated: true,
      };
    },
  };
}

export function createShellAdapter(): ExecutionAdapter {
  return {
    name: 'shell',
    async runLane({ lane, worktree, attempt, feedback, stage, maxLoc }) {
      const cmd = lane.cmd || 'true';
      return runCleanCommand(cmd, {
        cwd: worktree,
        timeoutMs: 120_000,
        env: {
          FBW_STAGE: stage,
          FBW_LANE: lane.name,
          FBW_OWNS: lane.owns.join(','),
          FBW_READS: lane.reads.join(','),
          FBW_WORKTREE: worktree,
          FBW_ATTEMPT: attempt,
          FBW_FEEDBACK: feedback ?? '',
          FBW_BOUND_PATH: lane.boundPath ?? '',
          FBW_MAX_LOC: maxLoc ?? '',
        },
      });
    },
    async runPulse({ pulse, lane, worktree, attempt }) {
      return runCleanCommand(pulse.cmd || 'true', {
        cwd: worktree,
        timeoutMs: pulse.timeoutMs ?? 60_000,
        env: {
          FBW_STAGE: 'pulse',
          FBW_LANE: lane.name,
          FBW_PULSE: pulse.name,
          FBW_WORKTREE: worktree,
          FBW_ATTEMPT: attempt,
        },
      });
    },
    async runChannel({ channel, worktree, attempt }) {
      return runCleanCommand(channel.cmd || 'true', {
        cwd: worktree,
        timeoutMs: 120_000,
        env: {
          FBW_STAGE: 'vote',
          FBW_CHANNEL: channel.kind,
          FBW_WORKTREE: worktree,
          FBW_ATTEMPT: attempt,
          FBW_BLIND: channel.blind ? '1' : '0',
          FBW_MIN_KILL_RATE: channel.minKillRate ?? '',
        },
      });
    },
  };
}

export function createHumanAdapter(): HumanAdapter {
  return {
    name: 'human',
    async handoff({ reason, bar, lane }) {
      return {
        status: 'MANUAL_HANDOFF',
        bar,
        lane: lane ?? null,
        reason,
      };
    },
  };
}
