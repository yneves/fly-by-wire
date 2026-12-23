import { FbwError } from './errors.ts';
import { tokenize } from './lexer.ts';
import type {
  ActionBarAst,
  BarAst,
  CadenceBarAst,
  DestinationAst,
  EnvelopeAst,
  EofToken,
  FlightAst,
  FrameAst,
  HandlerAction,
  HandlerAst,
  HandlerEvent,
  InlineEnvelopeAst,
  LandSpecAst,
  LaneAst,
  LaneBodyAst,
  LaneGroupAst,
  LaneGroupSource,
  MapAst,
  MapBeaconAst,
  MapZoneAst,
  ProgramAst,
  PulseAst,
  RefOrString,
  SourceLoc,
  Token,
  TokenOfType,
  TokenType,
  VoteAst,
  VoteChannelAst,
  WakeSpecAst,
} from './types.ts';

function isTokenOfType<K extends TokenType>(token: Token, type: K): token is TokenOfType<K> {
  return token.type === type;
}

function isHandlerEvent(value: string): value is HandlerEvent {
  return value === 'flutter' || value === 'shock' || value === 'clash' || value === 'limit';
}

function isHandlerAction(value: string): value is HandlerAction {
  return value === 'reset' || value === 'back' || value === 'split' || value === 'manual' || value === 'abort';
}

class Parser {
  private readonly tokens: readonly Token[];
  private readonly file: string;
  private readonly eofToken: EofToken;
  private pos: number;

  constructor(tokens: readonly Token[], file: string) {
    this.tokens = tokens;
    this.file = file;
    const last = tokens.at(-1);
    this.eofToken =
      last?.type === 'EOF'
        ? last
        : { type: 'EOF', value: '', raw: '', file, line: 1, col: 1 };
    this.pos = 0;
  }

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? this.eofToken;
  }

  private next(): Token {
    const t = this.peek();
    if (t.type !== 'EOF') this.pos += 1;
    return t;
  }

  private loc(t: Token = this.peek()): SourceLoc {
    return { file: this.file, line: t.line, col: t.col };
  }

  private is<K extends TokenType>(type: K, value?: TokenOfType<K>['value']): boolean {
    const t = this.peek();
    return isTokenOfType(t, type) && (value === undefined || t.value === value);
  }

  private eat<K extends TokenType>(type: K, value?: TokenOfType<K>['value']): TokenOfType<K> | null {
    const t = this.peek();
    if (isTokenOfType(t, type) && (value === undefined || t.value === value)) {
      this.next();
      return t;
    }
    return null;
  }

  private expect<K extends TokenType>(
    type: K,
    value?: TokenOfType<K>['value'],
    desc?: string
  ): TokenOfType<K> {
    const t = this.peek();
    if (isTokenOfType(t, type) && (value === undefined || t.value === value)) {
      this.next();
      return t;
    }
    const want = desc ?? (value !== undefined ? `"${String(value)}"` : type);
    throw new FbwError('E_SYNTAX', `Expected ${want}, got ${t.type} "${t.raw}"`, this.loc(t));
  }

  parseProgram(): ProgramAst {
    const envelopes: EnvelopeAst[] = [];
    const maps: MapAst[] = [];
    const flights: FlightAst[] = [];
    const seenEnvelopes = new Set<string>();
    const seenMaps = new Set<string>();
    const seenFlights = new Set<string>();
    while (!this.is('EOF')) {
      if (this.is('IDENT', 'envelope')) {
        const env = this.parseEnvelope();
        if (seenEnvelopes.has(env.name)) {
          throw new FbwError('E_DUPLICATE_DECL', `Duplicate top-level envelope "${env.name}"`, env.loc);
        }
        seenEnvelopes.add(env.name);
        envelopes.push(env);
      } else if (this.is('IDENT', 'map')) {
        const mp = this.parseMap();
        if (seenMaps.has(mp.name)) {
          throw new FbwError('E_DUPLICATE_DECL', `Duplicate top-level map "${mp.name}"`, mp.loc);
        }
        seenMaps.add(mp.name);
        maps.push(mp);
      } else if (this.is('IDENT', 'flight')) {
        const flight = this.parseFlight();
        if (seenFlights.has(flight.name)) {
          throw new FbwError('E_DUPLICATE_DECL', `Duplicate top-level flight "${flight.name}"`, flight.loc);
        }
        seenFlights.add(flight.name);
        flights.push(flight);
      } else {
        const t = this.peek();
        throw new FbwError('E_SYNTAX', `Expected "envelope", "map", or "flight", got "${t.raw}"`, this.loc(t));
      }
    }
    return { envelopes, maps, flights };
  }

  private parseIdentList(): string[] {
    if (this.eat('OP', '[')) {
      const items: string[] = [];
      if (!this.is('OP', ']')) {
        do {
          items.push(this.expect('IDENT', undefined, 'identifier').value);
        } while (this.eat('OP', ','));
      }
      this.expect('OP', ']');
      return items;
    }
    return [this.expect('IDENT', undefined, 'identifier').value];
  }

  private parseMap(): MapAst {
    const start = this.expect('IDENT', 'map');
    const name = this.expect('IDENT', undefined, 'map name').value;
    this.expect('OP', '{');

    const zones: MapZoneAst[] = [];
    const beacons: MapBeaconAst[] = [];
    const seenZones = new Set<string>();
    const seenBeacons = new Set<string>();

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const t = this.peek();
      if (this.eat('IDENT', 'zone')) {
        const zNameTok = this.expect('IDENT', undefined, 'zone name');
        const zName = zNameTok.value;
        if (seenZones.has(zName)) {
          throw new FbwError('E_DUPLICATE_DECL', `Duplicate zone "${zName}" in map "${name}"`, this.loc(zNameTok));
        }
        seenZones.add(zName);
        const globs = this.parseStringList();
        let tier = 'internal';
        let hasTier = false;
        const depends: string[] = [];
        let restricted = false;

        while (this.is('IDENT', 'tier') || this.is('IDENT', 'depends') || this.is('IDENT', 'restricted')) {
          if (this.eat('IDENT', 'tier')) {
            if (hasTier) {
              throw new FbwError('E_DUPLICATE_DECL', `Duplicate "tier" modifier on zone "${zName}"`, this.loc());
            }
            hasTier = true;
            tier = this.expect('IDENT', undefined, 'zone tier').value;
          } else if (this.eat('IDENT', 'depends')) {
            depends.push(...this.parseIdentList());
          } else if (this.eat('IDENT', 'restricted')) {
            if (restricted) {
              throw new FbwError('E_DUPLICATE_DECL', `Duplicate "restricted" modifier on zone "${zName}"`, this.loc());
            }
            restricted = true;
          }
        }

        zones.push({
          name: zName,
          globs,
          tier,
          depends: [...new Set(depends)],
          restricted,
          loc: this.loc(t),
        });
      } else if (this.eat('IDENT', 'beacon')) {
        const bNameTok = this.expect('IDENT', undefined, 'beacon name');
        const bName = bNameTok.value;
        if (seenBeacons.has(bName)) {
          throw new FbwError('E_DUPLICATE_DECL', `Duplicate beacon "${bName}" in map "${name}"`, this.loc(bNameTok));
        }
        seenBeacons.add(bName);
        this.expect('IDENT', 'kind', '"kind"');
        const chKind = this.expect('IDENT', undefined, 'beacon channel kind').value;
        this.expect('IDENT', 'covers', '"covers"');
        const covers = this.parseIdentList();
        let minKillRate: number | null = null;
        if (this.eat('IDENT', 'min')) {
          minKillRate = this.expect('PERCENT', undefined, 'percentage').value;
        }
        beacons.push({
          name: bName,
          kind: chKind,
          covers: [...new Set(covers)],
          minKillRate,
          loc: this.loc(t),
        });
      } else {
        throw new FbwError('E_SYNTAX', `Expected "zone" or "beacon" inside map "${name}", got "${t.raw}"`, this.loc(t));
      }
    }

    this.expect('OP', '}');
    return {
      kind: 'map',
      name,
      loc: this.loc(start),
      zones,
      beacons,
    };
  }

  private parseDestination(): DestinationAst {
    const start = this.expect('IDENT', 'destination');
    const name = this.expect('IDENT', undefined, 'destination name').value;
    this.expect('IDENT', 'on', '"on"');
    const mapName = this.expect('IDENT', undefined, 'map name').value;
    this.expect('OP', '{');

    const reach: string[] = [];
    const preserve: string[] = [];
    const requireBeacons: string[] = [];
    let intent = '';
    const exclude: string[] = [];
    let disprove = '';

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const keyTok = this.expect('IDENT', undefined, 'destination field');
      const key = keyTok.value;
      if (key === 'reach') {
        reach.push(...this.parseIdentList());
      } else if (key === 'preserve') {
        preserve.push(...this.parseIdentList());
      } else if (key === 'require') {
        this.expect('IDENT', 'beacons', '"beacons"');
        requireBeacons.push(...this.parseIdentList());
      } else if (key === 'intent') {
        intent = this.expect('STRING', undefined, 'intent string').value;
      } else if (key === 'exclude') {
        exclude.push(...this.parseStringList());
      } else if (key === 'disprove') {
        disprove = this.expect('STRING', undefined, 'disprove string').value;
      } else {
        throw new FbwError('E_SYNTAX', `Unknown destination field "${key}"`, this.loc(keyTok));
      }
    }

    this.expect('OP', '}');
    return {
      kind: 'destination',
      name,
      mapName,
      loc: this.loc(start),
      reach: [...new Set(reach)],
      preserve: [...new Set(preserve)],
      requireBeacons: [...new Set(requireBeacons)],
      intent,
      exclude,
      disprove,
    };
  }

  private parseStringList(): string[] {
    if (this.eat('OP', '[')) {
      const items: string[] = [];
      if (!this.is('OP', ']')) {
        do {
          items.push(this.expect('STRING', undefined, 'string').value);
        } while (this.eat('OP', ','));
      }
      this.expect('OP', ']');
      return items;
    }
    return [this.expect('STRING', undefined, 'string').value];
  }

  private parseRefOrStringList(): RefOrString[] {
    if (this.eat('OP', '[')) {
      const items: RefOrString[] = [];
      if (!this.is('OP', ']')) {
        do {
          const t = this.peek();
          if (t.type === 'STRING') {
            this.next();
            items.push({ kind: 'literal', value: t.value, loc: this.loc(t) });
          } else if (t.type === 'IDENT') {
            this.next();
            items.push({ kind: 'ref', value: t.value, loc: this.loc(t) });
          } else {
            throw new FbwError('E_SYNTAX', `Expected string or identifier, got "${t.raw}"`, this.loc(t));
          }
        } while (this.eat('OP', ','));
      }
      this.expect('OP', ']');
      return items;
    }
    const t = this.peek();
    if (t.type === 'STRING') {
      this.next();
      return [{ kind: 'literal', value: t.value, loc: this.loc(t) }];
    }
    if (t.type === 'IDENT') {
      this.next();
      return [{ kind: 'ref', value: t.value, loc: this.loc(t) }];
    }
    throw new FbwError('E_SYNTAX', `Expected string, identifier, or list, got "${t.raw}"`, this.loc(t));
  }

  private parseEnvelope(): EnvelopeAst {
    const start = this.expect('IDENT', 'envelope');
    const name = this.expect('IDENT', undefined, 'envelope name').value;
    this.expect('OP', '{');

    let tension: number | null = null;
    let measureLoc: number | null = null;
    let budgetUsd: number | null = null;
    let minVoteChannels: number | null = null;
    let staleFreezeMs: number | null = null;
    const locks: string[] = [];

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT', undefined, 'envelope directive').value;
      if (key === 'tension') {
        this.expect('OP', '<=');
        tension = this.expect('NUMBER', undefined, 'max tension count').value;
      } else if (key === 'measure') {
        this.expect('OP', '<=');
        measureLoc = this.expect('NUMBER', undefined, 'max LOC').value;
        this.eat('IDENT', 'loc');
      } else if (key === 'budget') {
        this.expect('OP', '<=');
        budgetUsd = this.expect('BUDGET', undefined, 'USD budget').value;
      } else if (key === 'vote') {
        this.expect('OP', '>=');
        minVoteChannels = this.expect('NUMBER', undefined, 'min vote channels').value;
        this.eat('IDENT', 'dissimilar');
      } else if (key === 'stale') {
        this.expect('OP', '<=');
        staleFreezeMs = this.expect('DURATION', undefined, 'duration').value.ms;
      } else if (key === 'lock') {
        locks.push(...this.parseStringList());
      } else {
        throw new FbwError('E_SYNTAX', `Unknown envelope directive "${key}"`, this.loc());
      }
    }

    this.expect('OP', '}');
    return {
      kind: 'envelope',
      name,
      loc: this.loc(start),
      tension,
      measureLoc,
      budgetUsd,
      minVoteChannels,
      staleFreezeMs,
      locks,
    };
  }

  private parseFlight(): FlightAst {
    const start = this.expect('IDENT', 'flight');
    const name = this.expect('IDENT', undefined, 'flight name').value;
    let baseEnvelope: string | null = null;
    if (this.eat('IDENT', 'in')) {
      baseEnvelope = this.expect('IDENT', undefined, 'envelope name').value;
    }
    this.expect('OP', '{');

    let envelopeOverrides: InlineEnvelopeAst | null = null;
    let frame: FrameAst | null = null;
    let destination: DestinationAst | null = null;
    const lanes: LaneAst[] = [];
    const laneGroups: LaneGroupAst[] = [];
    const pulses: PulseAst[] = [];
    const votes: VoteAst[] = [];
    let bars: BarAst[] = [];

    let hasSequence = false;
    while (!this.is('OP', '}') && !this.is('EOF')) {
      const t = this.peek();
      if (this.is('IDENT', 'envelope')) {
        if (envelopeOverrides) {
          throw new FbwError('E_DUPLICATE_DECL', 'Duplicate inline "envelope" block inside flight', this.loc(t));
        }
        envelopeOverrides = this.parseInlineEnvelope();
      } else if (this.is('IDENT', 'frame')) {
        if (frame) {
          throw new FbwError('E_DUPLICATE_DECL', 'Duplicate "frame" block inside flight', this.loc(t));
        }
        frame = this.parseFrame();
      } else if (this.is('IDENT', 'destination')) {
        if (destination) {
          throw new FbwError('E_DUPLICATE_DECL', 'Duplicate "destination" block inside flight', this.loc(t));
        }
        destination = this.parseDestination();
      } else if (this.is('IDENT', 'lane')) {
        lanes.push(this.parseLane());
      } else if (this.is('IDENT', 'lanes')) {
        laneGroups.push(this.parseLaneGroup());
      } else if (this.is('IDENT', 'pulse')) {
        pulses.push(this.parsePulse());
      } else if (this.is('IDENT', 'vote')) {
        votes.push(this.parseVote());
      } else if (this.is('IDENT', 'sequence')) {
        if (hasSequence) {
          throw new FbwError('E_DUPLICATE_DECL', 'Duplicate "sequence" block inside flight', this.loc(t));
        }
        hasSequence = true;
        bars = this.parseSequence();
      } else {
        throw new FbwError('E_SYNTAX', `Unexpected declaration "${t.raw}" inside flight`, this.loc(t));
      }
    }

    this.expect('OP', '}');
    return {
      kind: 'flight',
      name,
      baseEnvelope,
      loc: this.loc(start),
      envelopeOverrides,
      frame,
      destination,
      lanes,
      laneGroups,
      pulses,
      votes,
      bars,
    };
  }

  private parseInlineEnvelope(): InlineEnvelopeAst {
    const start = this.expect('IDENT', 'envelope');
    this.expect('OP', '{');
    let tension: number | null = null;
    let measureLoc: number | null = null;
    let budgetUsd: number | null = null;
    let minVoteChannels: number | null = null;
    let staleFreezeMs: number | null = null;
    const locks: string[] = [];

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'tension') {
        this.expect('OP', '<=');
        tension = this.expect('NUMBER').value;
      } else if (key === 'measure') {
        this.expect('OP', '<=');
        measureLoc = this.expect('NUMBER').value;
        this.eat('IDENT', 'loc');
      } else if (key === 'budget') {
        this.expect('OP', '<=');
        budgetUsd = this.expect('BUDGET').value;
      } else if (key === 'vote') {
        this.expect('OP', '>=');
        minVoteChannels = this.expect('NUMBER').value;
        this.eat('IDENT', 'dissimilar');
      } else if (key === 'stale') {
        this.expect('OP', '<=');
        staleFreezeMs = this.expect('DURATION').value.ms;
      } else if (key === 'lock') {
        locks.push(...this.parseStringList());
      } else {
        throw new FbwError('E_SYNTAX', `Unknown envelope directive "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return {
      kind: 'envelope_override',
      loc: this.loc(start),
      tension,
      measureLoc,
      budgetUsd,
      minVoteChannels,
      staleFreezeMs,
      locks,
    };
  }

  private parseFrame(): FrameAst {
    const start = this.expect('IDENT', 'frame');
    this.expect('OP', '{');
    let intent = '';
    let exclude: string[] = [];
    let disprove = '';

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'intent') {
        intent = this.expect('STRING').value;
      } else if (key === 'exclude') {
        exclude = this.parseStringList();
      } else if (key === 'disprove') {
        disprove = this.expect('STRING').value;
      } else {
        throw new FbwError('E_SYNTAX', `Unknown frame field "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return { loc: this.loc(start), intent, exclude, disprove };
  }

  private parseLaneBody(): LaneBodyAst {
    this.expect('OP', '{');
    let agent = 'coder';
    const owns: RefOrString[] = [];
    const reads: RefOrString[] = [];
    let budgetUsd: number | null = null;
    let cmd: string | null = null;
    let family: string | null = null;

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'agent') {
        agent = this.expect('STRING').value;
      } else if (key === 'family') {
        family = this.expect('STRING').value;
      } else if (key === 'owns') {
        owns.push(...this.parseRefOrStringList());
      } else if (key === 'reads') {
        reads.push(...this.parseRefOrStringList());
      } else if (key === 'budget') {
        budgetUsd = this.expect('BUDGET').value;
      } else if (key === 'cmd') {
        cmd = this.expect('STRING').value;
      } else {
        throw new FbwError('E_SYNTAX', `Unknown lane field "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return { agent, owns, reads, budgetUsd, cmd, family };
  }

  private parseLane(): LaneAst {
    const start = this.expect('IDENT', 'lane');
    const name = this.expect('IDENT', undefined, 'lane name').value;
    const body = this.parseLaneBody();
    return { kind: 'lane', name, loc: this.loc(start), ...body };
  }

  private parseLaneGroup(): LaneGroupAst {
    const start = this.expect('IDENT', 'lanes');
    const name = this.expect('IDENT', undefined, 'lane group name').value;
    this.expect('OP', '=');
    this.expect('IDENT', 'over');

    let source: LaneGroupSource;
    if (this.eat('IDENT', 'glob')) {
      this.expect('OP', '(');
      const pattern = this.expect('STRING', undefined, 'glob pattern').value;
      let max: number | null = null;
      let allowEmpty = false;
      while (this.eat('OP', ',')) {
        const opt = this.expect('IDENT').value;
        if (opt === 'max') {
          this.expect('OP', ':');
          max = this.expect('NUMBER').value;
        } else if (opt === 'allow_empty') {
          this.expect('OP', ':');
          const bt = this.expect('IDENT', undefined, '"true" or "false"');
          if (bt.value !== 'true' && bt.value !== 'false') {
            throw new FbwError('E_SYNTAX', `Expected boolean "true" or "false" for allow_empty, got "${bt.raw}"`, this.loc(bt));
          }
          allowEmpty = bt.value === 'true';
        } else {
          throw new FbwError('E_SYNTAX', `Unknown glob() option "${opt}"`, this.loc());
        }
      }
      this.expect('OP', ')');
      source = { kind: 'glob', pattern, max, allowEmpty };
    } else if (this.eat('IDENT', 'list')) {
      const items = this.parseStringList();
      source = { kind: 'list', items, max: items.length, allowEmpty: false };
    } else {
      throw new FbwError('E_SYNTAX', 'Expected "glob" or "list" after "over"', this.loc());
    }

    this.expect('IDENT', 'as');
    const bindVar = this.expect('IDENT', undefined, 'binding variable').value;
    const template = this.parseLaneBody();

    return {
      kind: 'lane_group',
      name,
      source,
      bindVar,
      template,
      loc: this.loc(start),
    };
  }

  private parsePulse(): PulseAst {
    const start = this.expect('IDENT', 'pulse');
    const name = this.expect('IDENT', undefined, 'pulse name').value;
    this.expect('OP', '{');
    let cmd = '';
    let everyMs = 60_000;
    let quarantineFlakes = false;
    let maxRepeatErrorHash = 2;
    let timeoutMs = 60_000;

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'cmd') {
        cmd = this.expect('STRING').value;
      } else if (key === 'every') {
        everyMs = this.expect('DURATION').value.ms;
      } else if (key === 'timeout') {
        timeoutMs = this.expect('DURATION').value.ms;
      } else if (key === 'quarantine_flakes') {
        quarantineFlakes = true;
      } else if (key === 'error_hash') {
        this.expect('OP', '<=');
        maxRepeatErrorHash = this.expect('NUMBER').value;
      } else {
        throw new FbwError('E_SYNTAX', `Unknown pulse field "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return {
      kind: 'pulse',
      name,
      loc: this.loc(start),
      cmd,
      everyMs,
      quarantineFlakes,
      maxRepeatErrorHash,
      timeoutMs,
    };
  }

  private parseVote(): VoteAst {
    const start = this.expect('IDENT', 'vote');
    const name = this.expect('IDENT', undefined, 'vote name').value;
    this.expect('OP', '{');
    let quorum = 'unanimous';
    const channels: VoteChannelAst[] = [];

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'quorum') {
        quorum = this.expect('IDENT').value;
      } else if (key === 'channel') {
        const chTok = this.peek();
        const chKind = this.expect('IDENT', undefined, 'channel kind').value;
        const cmd = this.expect('STRING', undefined, 'channel command').value;
        let beacon: string | null = null;
        let minKillRate: number | null = null;
        let blind = false;

        while (this.is('IDENT', 'beacon') || this.is('IDENT', 'min') || this.is('IDENT', 'blind')) {
          if (this.eat('IDENT', 'beacon')) {
            if (beacon !== null) {
              throw new FbwError('E_DUPLICATE_DECL', `Duplicate "beacon" binding on channel "${chKind}"`, this.loc());
            }
            beacon = this.expect('IDENT', undefined, 'beacon name').value;
          } else if (this.eat('IDENT', 'min')) {
            const p = this.expect('PERCENT', undefined, 'percentage');
            minKillRate = p.value;
          } else if (this.eat('IDENT', 'blind')) {
            blind = true;
          }
        }
        channels.push({ kind: chKind, cmd, beacon, minKillRate, blind, loc: this.loc(chTok) });
      } else {
        throw new FbwError('E_SYNTAX', `Unknown vote field "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return {
      kind: 'vote',
      name,
      loc: this.loc(start),
      quorum,
      channels,
    };
  }

  private parseSequence(): BarAst[] {
    this.expect('IDENT', 'sequence');
    this.expect('OP', '{');
    const bars: BarAst[] = [];
    while (!this.is('OP', '}') && !this.is('EOF')) {
      bars.push(this.parseBar());
    }
    this.expect('OP', '}');
    return bars;
  }

  private parseBar(): BarAst {
    const start = this.expect('IDENT', 'bar');
    const number = this.expect('NUMBER', undefined, 'bar number').value;
    this.expect('OP', ':');

    if (this.eat('OP', '~')) {
      const fn = this.expect('IDENT').value;
      if (fn !== 'soak') {
        throw new FbwError('E_SYNTAX', `Expected "soak" after "~", got "${fn}"`, this.loc());
      }
      this.expect('OP', '(');
      const dur = this.expect('DURATION', undefined, 'soak duration').value;
      this.expect('OP', ')');
      let land: LandSpecAst | null = null;
      let wake: WakeSpecAst | null = null;

      while (this.eat('OP', '>>')) {
        const stepTok = this.peek();
        const step = this.expect('IDENT').value;
        if (step === 'land') {
          if (land) {
            throw new FbwError('E_DUPLICATE_DECL', `Duplicate ">> land" step in cadence bar ${number}`, this.loc(stepTok));
          }
          this.expect('OP', '(');
          const mode = this.expect('IDENT').value;
          let packet = 'diff';
          while (this.eat('OP', ',')) {
            const optTok = this.peek();
            const opt = this.expect('IDENT').value;
            if (opt === 'packet') {
              this.expect('OP', ':');
              packet = this.expect('IDENT').value;
            } else {
              throw new FbwError('E_SYNTAX', `Unknown land() option "${opt}"`, this.loc(optTok));
            }
          }
          this.expect('OP', ')');
          land = { mode, packet };
        } else if (step === 'wake') {
          if (wake) {
            throw new FbwError('E_DUPLICATE_DECL', `Duplicate ">> wake" step in cadence bar ${number}`, this.loc(stepTok));
          }
          this.expect('OP', '(');
          let subtract = 'none';
          let distill: string | null = null;
          if (!this.is('OP', ')')) {
            do {
              const opt = this.expect('IDENT').value;
              this.expect('OP', ':');
              if (opt === 'subtract') subtract = this.expect('IDENT').value;
              else if (opt === 'distill') distill = this.expect('STRING').value;
              else throw new FbwError('E_SYNTAX', `Unknown wake() option "${opt}"`, this.loc());
            } while (this.eat('OP', ','));
          }
          this.expect('OP', ')');
          wake = { subtract, distill };
        } else {
          throw new FbwError('E_SYNTAX', `Expected "land" or "wake" after ">>", got "${step}"`, this.loc(stepTok));
        }
      }

      const cadenceBar: CadenceBarAst = {
        kind: 'cadence',
        number,
        loc: this.loc(start),
        soakMs: dur.ms,
        soakRaw: dur.raw,
        land,
        wake,
        handlers: [],
      };
      return cadenceBar;
    }

    let kind: ActionBarAst['kind'];
    let targets: string[];

    if (this.eat('IDENT', 'freeze')) {
      kind = 'freeze';
      targets = [this.expect('IDENT', undefined, 'lane name').value];
    } else if (this.eat('OP', '(')) {
      kind = 'parallel';
      targets = [this.expect('IDENT').value];
      while (this.eat('OP', '||')) {
        targets.push(this.expect('IDENT').value);
      }
      this.expect('OP', ')');
    } else {
      const first = this.expect('IDENT', undefined, 'lane, group, or vote name').value;
      if (this.is('OP', '||')) {
        kind = 'parallel';
        targets = [first];
        while (this.eat('OP', '||')) {
          targets.push(this.expect('IDENT').value);
        }
      } else {
        kind = 'single_or_vote';
        targets = [first];
      }
    }

    // Optional modifiers: window <= K, under <pulse>
    let window: number | null = null;
    let pulse: string | null = null;
    if (this.eat('IDENT', 'window')) {
      this.expect('OP', '<=');
      window = this.expect('NUMBER', undefined, 'window size').value;
    }
    if (this.eat('IDENT', 'under')) {
      pulse = this.expect('IDENT', undefined, 'pulse name').value;
    }

    // Optional volta handlers: on <event> -> <action>
    const handlers: HandlerAst[] = [];
    while (this.eat('IDENT', 'on')) {
      handlers.push(this.parseHandler());
    }

    return {
      kind,
      number,
      targets,
      loc: this.loc(start),
      window,
      pulse,
      handlers,
    };
  }

  private parseHandler(): HandlerAst {
    const start = this.peek();
    const eventTok = this.expect('IDENT', undefined, 'handler event');
    const event = eventTok.value;
    if (!isHandlerEvent(event)) {
      throw new FbwError(
        'E_SYNTAX',
        `Unknown handler event "${event}" (expected flutter, shock, clash, or limit)`,
        this.loc(eventTok)
      );
    }
    let limit: number | null = null;
    if (event === 'limit') {
      this.expect('OP', '(');
      limit = this.expect('NUMBER', undefined, 'attempt limit').value;
      this.expect('OP', ')');
    }
    this.expect('OP', '->');
    const actionTok = this.peek();
    const action = this.expect('IDENT', undefined, 'handler action').value;
    if (!isHandlerAction(action)) {
      throw new FbwError('E_SYNTAX', `Unknown handler action "${action}"`, this.loc(actionTok));
    }

    let targetBar: number | null = null;
    let max: number | null = null;
    let splitLoc: number | null = null;

    if (action === 'reset' || action === 'back') {
      this.expect('IDENT', 'bar');
      targetBar = this.expect('NUMBER', undefined, 'target bar number').value;
      if (this.eat('IDENT', 'max')) {
        max = this.expect('NUMBER', undefined, 'max retries').value;
      }
    } else if (action === 'split') {
      this.expect('OP', '<=');
      splitLoc = this.expect('NUMBER', undefined, 'split LOC threshold').value;
      if (this.eat('IDENT', 'max')) {
        max = this.expect('NUMBER', undefined, 'max splits').value;
      }
    }

    return {
      event,
      limit,
      action,
      targetBar,
      max,
      splitLoc,
      loc: this.loc(start),
    };
  }
}

export function parseSource(source: string, file = '<input>'): ProgramAst {
  const tokens = tokenize(source, file);
  return new Parser(tokens, file).parseProgram();
}
