import { FbwError } from './errors.mjs';
import { tokenize } from './lexer.mjs';

class Parser {
  constructor(tokens, file) {
    this.tokens = tokens;
    this.file = file;
    this.pos = 0;
  }

  peek(offset = 0) {
    return this.tokens[this.pos + offset] ?? this.tokens.at(-1);
  }

  next() {
    const t = this.peek();
    if (t.type !== 'EOF') this.pos += 1;
    return t;
  }

  loc(t = this.peek()) {
    return { file: this.file, line: t.line, col: t.col };
  }

  is(type, value) {
    const t = this.peek();
    return t.type === type && (value === undefined || t.value === value);
  }

  eat(type, value) {
    if (this.is(type, value)) return this.next();
    return null;
  }

  expect(type, value, desc) {
    const t = this.peek();
    if (this.is(type, value)) return this.next();
    const want = desc ?? (value !== undefined ? `"${value}"` : type);
    throw new FbwError('E_SYNTAX', `Expected ${want}, got ${t.type} "${t.raw}"`, this.loc(t));
  }

  parseProgram() {
    const envelopes = [];
    const maps = [];
    const flights = [];
    const seenEnvelopes = new Set();
    const seenMaps = new Set();
    const seenFlights = new Set();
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

  parseIdentList() {
    if (this.eat('OP', '[')) {
      const items = [];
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

  parseMap() {
    const start = this.expect('IDENT', 'map');
    const name = this.expect('IDENT', undefined, 'map name').value;
    this.expect('OP', '{');

    const zones = [];
    const beacons = [];
    const seenZones = new Set();
    const seenBeacons = new Set();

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
        const depends = [];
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
        let minKillRate = null;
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

  parseDestination() {
    const start = this.expect('IDENT', 'destination');
    const name = this.expect('IDENT', undefined, 'destination name').value;
    this.expect('IDENT', 'on', '"on"');
    const mapName = this.expect('IDENT', undefined, 'map name').value;
    this.expect('OP', '{');

    const dest = {
      kind: 'destination',
      name,
      mapName,
      loc: this.loc(start),
      reach: [],
      preserve: [],
      requireBeacons: [],
      intent: '',
      exclude: [],
      disprove: '',
    };

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const keyTok = this.expect('IDENT', undefined, 'destination field');
      const key = keyTok.value;
      if (key === 'reach') {
        dest.reach.push(...this.parseIdentList());
      } else if (key === 'preserve') {
        dest.preserve.push(...this.parseIdentList());
      } else if (key === 'require') {
        this.expect('IDENT', 'beacons', '"beacons"');
        dest.requireBeacons.push(...this.parseIdentList());
      } else if (key === 'intent') {
        dest.intent = this.expect('STRING', undefined, 'intent string').value;
      } else if (key === 'exclude') {
        dest.exclude.push(...this.parseStringList());
      } else if (key === 'disprove') {
        dest.disprove = this.expect('STRING', undefined, 'disprove string').value;
      } else {
        throw new FbwError('E_SYNTAX', `Unknown destination field "${key}"`, this.loc(keyTok));
      }
    }

    this.expect('OP', '}');
    dest.reach = [...new Set(dest.reach)];
    dest.preserve = [...new Set(dest.preserve)];
    dest.requireBeacons = [...new Set(dest.requireBeacons)];
    return dest;
  }

  parseStringList() {
    if (this.eat('OP', '[')) {
      const items = [];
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

  parseRefOrStringList() {
    if (this.eat('OP', '[')) {
      const items = [];
      if (!this.is('OP', ']')) {
        do {
          const t = this.peek();
          if (t.type === 'STRING') {
            items.push({ kind: 'literal', value: this.next().value, loc: this.loc(t) });
          } else if (t.type === 'IDENT') {
            items.push({ kind: 'ref', value: this.next().value, loc: this.loc(t) });
          } else {
            throw new FbwError('E_SYNTAX', `Expected string or identifier, got "${t.raw}"`, this.loc(t));
          }
        } while (this.eat('OP', ','));
      }
      this.expect('OP', ']');
      return items;
    }
    const t = this.peek();
    if (t.type === 'STRING') return [{ kind: 'literal', value: this.next().value, loc: this.loc(t) }];
    if (t.type === 'IDENT') return [{ kind: 'ref', value: this.next().value, loc: this.loc(t) }];
    throw new FbwError('E_SYNTAX', `Expected string, identifier, or list, got "${t.raw}"`, this.loc(t));
  }

  parseEnvelope() {
    const start = this.expect('IDENT', 'envelope');
    const name = this.expect('IDENT', undefined, 'envelope name').value;
    this.expect('OP', '{');

    const env = {
      kind: 'envelope',
      name,
      loc: this.loc(start),
      tension: null,
      measureLoc: null,
      budgetUsd: null,
      minVoteChannels: null,
      staleFreezeMs: null,
      locks: [],
    };

    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT', undefined, 'envelope directive').value;
      if (key === 'tension') {
        this.expect('OP', '<=');
        env.tension = this.expect('NUMBER', undefined, 'max tension count').value;
      } else if (key === 'measure') {
        this.expect('OP', '<=');
        env.measureLoc = this.expect('NUMBER', undefined, 'max LOC').value;
        this.eat('IDENT', 'loc');
      } else if (key === 'budget') {
        this.expect('OP', '<=');
        env.budgetUsd = this.expect('BUDGET', undefined, 'USD budget').value;
      } else if (key === 'vote') {
        this.expect('OP', '>=');
        env.minVoteChannels = this.expect('NUMBER', undefined, 'min vote channels').value;
        this.eat('IDENT', 'dissimilar');
      } else if (key === 'stale') {
        this.expect('OP', '<=');
        env.staleFreezeMs = this.expect('DURATION', undefined, 'duration').value.ms;
      } else if (key === 'lock') {
        env.locks.push(...this.parseStringList());
      } else {
        throw new FbwError('E_SYNTAX', `Unknown envelope directive "${key}"`, this.loc());
      }
    }

    this.expect('OP', '}');
    return env;
  }

  parseFlight() {
    const start = this.expect('IDENT', 'flight');
    const name = this.expect('IDENT', undefined, 'flight name').value;
    let baseEnvelope = null;
    if (this.eat('IDENT', 'in')) {
      baseEnvelope = this.expect('IDENT', undefined, 'envelope name').value;
    }
    this.expect('OP', '{');

    const flight = {
      kind: 'flight',
      name,
      baseEnvelope,
      loc: this.loc(start),
      envelopeOverrides: null,
      frame: null,
      destination: null,
      lanes: [],
      laneGroups: [],
      pulses: [],
      votes: [],
      bars: [],
    };

    let hasSequence = false;
    while (!this.is('OP', '}') && !this.is('EOF')) {
      const t = this.peek();
      if (this.is('IDENT', 'envelope')) {
        if (flight.envelopeOverrides) {
          throw new FbwError('E_DUPLICATE_DECL', 'Duplicate inline "envelope" block inside flight', this.loc(t));
        }
        flight.envelopeOverrides = this.parseInlineEnvelope();
      } else if (this.is('IDENT', 'frame')) {
        if (flight.frame) {
          throw new FbwError('E_DUPLICATE_DECL', 'Duplicate "frame" block inside flight', this.loc(t));
        }
        flight.frame = this.parseFrame();
      } else if (this.is('IDENT', 'destination')) {
        if (flight.destination) {
          throw new FbwError('E_DUPLICATE_DECL', 'Duplicate "destination" block inside flight', this.loc(t));
        }
        flight.destination = this.parseDestination();
      } else if (this.is('IDENT', 'lane')) {
        flight.lanes.push(this.parseLane());
      } else if (this.is('IDENT', 'lanes')) {
        flight.laneGroups.push(this.parseLaneGroup());
      } else if (this.is('IDENT', 'pulse')) {
        flight.pulses.push(this.parsePulse());
      } else if (this.is('IDENT', 'vote')) {
        flight.votes.push(this.parseVote());
      } else if (this.is('IDENT', 'sequence')) {
        if (hasSequence) {
          throw new FbwError('E_DUPLICATE_DECL', 'Duplicate "sequence" block inside flight', this.loc(t));
        }
        hasSequence = true;
        flight.bars = this.parseSequence();
      } else {
        throw new FbwError('E_SYNTAX', `Unexpected declaration "${t.raw}" inside flight`, this.loc(t));
      }
    }

    this.expect('OP', '}');
    return flight;
  }

  parseInlineEnvelope() {
    const start = this.expect('IDENT', 'envelope');
    this.expect('OP', '{');
    const env = {
      kind: 'envelope_override',
      loc: this.loc(start),
      tension: null,
      measureLoc: null,
      budgetUsd: null,
      minVoteChannels: null,
      staleFreezeMs: null,
      locks: [],
    };
    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'tension') {
        this.expect('OP', '<=');
        env.tension = this.expect('NUMBER').value;
      } else if (key === 'measure') {
        this.expect('OP', '<=');
        env.measureLoc = this.expect('NUMBER').value;
        this.eat('IDENT', 'loc');
      } else if (key === 'budget') {
        this.expect('OP', '<=');
        env.budgetUsd = this.expect('BUDGET').value;
      } else if (key === 'vote') {
        this.expect('OP', '>=');
        env.minVoteChannels = this.expect('NUMBER').value;
        this.eat('IDENT', 'dissimilar');
      } else if (key === 'stale') {
        this.expect('OP', '<=');
        env.staleFreezeMs = this.expect('DURATION').value.ms;
      } else if (key === 'lock') {
        env.locks.push(...this.parseStringList());
      } else {
        throw new FbwError('E_SYNTAX', `Unknown envelope directive "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return env;
  }

  parseFrame() {
    const start = this.expect('IDENT', 'frame');
    this.expect('OP', '{');
    const frame = { loc: this.loc(start), intent: '', exclude: [], disprove: '' };
    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'intent') {
        frame.intent = this.expect('STRING').value;
      } else if (key === 'exclude') {
        frame.exclude = this.parseStringList();
      } else if (key === 'disprove') {
        frame.disprove = this.expect('STRING').value;
      } else {
        throw new FbwError('E_SYNTAX', `Unknown frame field "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return frame;
  }

  parseLaneBody() {
    this.expect('OP', '{');
    const body = {
      agent: 'coder',
      owns: [],
      reads: [],
      budgetUsd: null,
      cmd: null,
      family: null,
    };
    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'agent') {
        body.agent = this.expect('STRING').value;
      } else if (key === 'family') {
        body.family = this.expect('STRING').value;
      } else if (key === 'owns') {
        body.owns.push(...this.parseRefOrStringList());
      } else if (key === 'reads') {
        body.reads.push(...this.parseRefOrStringList());
      } else if (key === 'budget') {
        body.budgetUsd = this.expect('BUDGET').value;
      } else if (key === 'cmd') {
        body.cmd = this.expect('STRING').value;
      } else {
        throw new FbwError('E_SYNTAX', `Unknown lane field "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return body;
  }

  parseLane() {
    const start = this.expect('IDENT', 'lane');
    const name = this.expect('IDENT', undefined, 'lane name').value;
    const body = this.parseLaneBody();
    return { kind: 'lane', name, loc: this.loc(start), ...body };
  }

  parseLaneGroup() {
    const start = this.expect('IDENT', 'lanes');
    const name = this.expect('IDENT', undefined, 'lane group name').value;
    this.expect('OP', '=');
    this.expect('IDENT', 'over');

    let source;
    if (this.eat('IDENT', 'glob')) {
      this.expect('OP', '(');
      const pattern = this.expect('STRING', undefined, 'glob pattern').value;
      let max = null;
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

  parsePulse() {
    const start = this.expect('IDENT', 'pulse');
    const name = this.expect('IDENT', undefined, 'pulse name').value;
    this.expect('OP', '{');
    const pulse = {
      kind: 'pulse',
      name,
      loc: this.loc(start),
      cmd: '',
      everyMs: 60_000,
      quarantineFlakes: false,
      maxRepeatErrorHash: 2,
      timeoutMs: 60_000,
    };
    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'cmd') {
        pulse.cmd = this.expect('STRING').value;
      } else if (key === 'every') {
        pulse.everyMs = this.expect('DURATION').value.ms;
      } else if (key === 'timeout') {
        pulse.timeoutMs = this.expect('DURATION').value.ms;
      } else if (key === 'quarantine_flakes') {
        pulse.quarantineFlakes = true;
      } else if (key === 'error_hash') {
        this.expect('OP', '<=');
        pulse.maxRepeatErrorHash = this.expect('NUMBER').value;
      } else {
        throw new FbwError('E_SYNTAX', `Unknown pulse field "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return pulse;
  }

  parseVote() {
    const start = this.expect('IDENT', 'vote');
    const name = this.expect('IDENT', undefined, 'vote name').value;
    this.expect('OP', '{');
    const vote = {
      kind: 'vote',
      name,
      loc: this.loc(start),
      quorum: 'unanimous',
      channels: [],
    };
    while (!this.is('OP', '}') && !this.is('EOF')) {
      const key = this.expect('IDENT').value;
      if (key === 'quorum') {
        vote.quorum = this.expect('IDENT').value;
      } else if (key === 'channel') {
        const chTok = this.peek();
        const chKind = this.expect('IDENT', undefined, 'channel kind').value;
        const cmd = this.expect('STRING', undefined, 'channel command').value;
        const ch = { kind: chKind, cmd, beacon: null, minKillRate: null, blind: false, loc: this.loc(chTok) };
        while (this.is('IDENT', 'beacon') || this.is('IDENT', 'min') || this.is('IDENT', 'blind')) {
          if (this.eat('IDENT', 'beacon')) {
            if (ch.beacon !== null) {
              throw new FbwError('E_DUPLICATE_DECL', `Duplicate "beacon" binding on channel "${chKind}"`, this.loc());
            }
            ch.beacon = this.expect('IDENT', undefined, 'beacon name').value;
          } else if (this.eat('IDENT', 'min')) {
            const p = this.expect('PERCENT', undefined, 'percentage');
            ch.minKillRate = p.value;
          } else if (this.eat('IDENT', 'blind')) {
            ch.blind = true;
          }
        }
        vote.channels.push(ch);
      } else {
        throw new FbwError('E_SYNTAX', `Unknown vote field "${key}"`, this.loc());
      }
    }
    this.expect('OP', '}');
    return vote;
  }

  parseSequence() {
    this.expect('IDENT', 'sequence');
    this.expect('OP', '{');
    const bars = [];
    while (!this.is('OP', '}') && !this.is('EOF')) {
      bars.push(this.parseBar());
    }
    this.expect('OP', '}');
    return bars;
  }

  parseBar() {
    const start = this.expect('IDENT', 'bar');
    const number = this.expect('NUMBER', undefined, 'bar number').value;
    this.expect('OP', ':');

    let bar;
    if (this.eat('IDENT', 'freeze')) {
      const targets = [this.expect('IDENT', undefined, 'lane name').value];
      bar = { kind: 'freeze', number, targets, loc: this.loc(start), window: null, pulse: null, handlers: [] };
    } else if (this.eat('OP', '~')) {
      const fn = this.expect('IDENT').value;
      if (fn !== 'soak') {
        throw new FbwError('E_SYNTAX', `Expected "soak" after "~", got "${fn}"`, this.loc());
      }
      this.expect('OP', '(');
      const dur = this.expect('DURATION', undefined, 'soak duration').value;
      this.expect('OP', ')');
      bar = {
        kind: 'cadence',
        number,
        loc: this.loc(start),
        soakMs: dur.ms,
        soakRaw: dur.raw,
        land: null,
        wake: null,
        handlers: [],
      };
      while (this.eat('OP', '>>')) {
        const stepTok = this.peek();
        const step = this.expect('IDENT').value;
        if (step === 'land') {
          if (bar.land) {
            throw new FbwError('E_DUPLICATE_DECL', `Duplicate ">> land" step in cadence bar ${bar.number}`, this.loc(stepTok));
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
          bar.land = { mode, packet };
        } else if (step === 'wake') {
          if (bar.wake) {
            throw new FbwError('E_DUPLICATE_DECL', `Duplicate ">> wake" step in cadence bar ${bar.number}`, this.loc(stepTok));
          }
          this.expect('OP', '(');
          let subtract = 'none';
          let distill = null;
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
          bar.wake = { subtract, distill };
        } else {
          throw new FbwError('E_SYNTAX', `Expected "land" or "wake" after ">>", got "${step}"`, this.loc(stepTok));
        }
      }
      return bar;
    } else if (this.eat('OP', '(')) {
      const targets = [this.expect('IDENT').value];
      while (this.eat('OP', '||')) {
        targets.push(this.expect('IDENT').value);
      }
      this.expect('OP', ')');
      bar = { kind: 'parallel', number, targets, loc: this.loc(start), window: null, pulse: null, handlers: [] };
    } else {
      const first = this.expect('IDENT', undefined, 'lane, group, or vote name').value;
      if (this.is('OP', '||')) {
        const targets = [first];
        while (this.eat('OP', '||')) {
          targets.push(this.expect('IDENT').value);
        }
        bar = { kind: 'parallel', number, targets, loc: this.loc(start), window: null, pulse: null, handlers: [] };
      } else {
        bar = { kind: 'single_or_vote', number, targets: [first], loc: this.loc(start), window: null, pulse: null, handlers: [] };
      }
    }

    // Optional modifiers: window <= K, under <pulse>
    if (this.eat('IDENT', 'window')) {
      this.expect('OP', '<=');
      bar.window = this.expect('NUMBER', undefined, 'window size').value;
    }
    if (this.eat('IDENT', 'under')) {
      bar.pulse = this.expect('IDENT', undefined, 'pulse name').value;
    }

    // Optional volta handlers: on <event> -> <action>
    while (this.eat('IDENT', 'on')) {
      bar.handlers.push(this.parseHandler());
    }

    return bar;
  }

  parseHandler() {
    const start = this.peek();
    const eventTok = this.expect('IDENT', undefined, 'handler event');
    const event = eventTok.value;
    if (!['flutter', 'shock', 'clash', 'limit'].includes(event)) {
      throw new FbwError('E_SYNTAX', `Unknown handler event "${event}" (expected flutter, shock, clash, or limit)`, this.loc(eventTok));
    }
    let limit = null;
    if (event === 'limit') {
      this.expect('OP', '(');
      limit = this.expect('NUMBER', undefined, 'attempt limit').value;
      this.expect('OP', ')');
    }
    this.expect('OP', '->');
    const actionTok = this.peek();
    const action = this.expect('IDENT', undefined, 'handler action').value;

    const handler = {
      event,
      limit,
      action,
      targetBar: null,
      max: null,
      splitLoc: null,
      loc: this.loc(start),
    };

    if (action === 'reset' || action === 'back') {
      this.expect('IDENT', 'bar');
      handler.targetBar = this.expect('NUMBER', undefined, 'target bar number').value;
      if (this.eat('IDENT', 'max')) {
        handler.max = this.expect('NUMBER', undefined, 'max retries').value;
      }
    } else if (action === 'split') {
      this.expect('OP', '<=');
      handler.splitLoc = this.expect('NUMBER', undefined, 'split LOC threshold').value;
      if (this.eat('IDENT', 'max')) {
        handler.max = this.expect('NUMBER', undefined, 'max splits').value;
      }
    } else if (action === 'manual' || action === 'abort') {
      // terminal actions
    } else {
      throw new FbwError('E_SYNTAX', `Unknown handler action "${action}"`, this.loc(actionTok));
    }

    return handler;
  }
}

export function parseSource(source, file = '<input>') {
  const tokens = tokenize(source, file);
  return new Parser(tokens, file).parseProgram();
}
