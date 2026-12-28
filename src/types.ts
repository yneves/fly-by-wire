// Canonical domain types for @yneves/fbw (100% erasable, zero runtime code).

// =============================================================================
// Diagnostics & Source Locations
// =============================================================================

export type DiagnosticCode =
  | 'E_SYNTAX'
  | 'E_DUPLICATE_DECL'
  | 'E_IR_INVALID'
  | 'E_IR_TAMPERED'
  | 'E_EMPTY_EXPANSION'
  | 'E_FRAME_MISSING'
  | 'E_ENVELOPE_WEAKENED'
  | 'E_LOCK_VIOLATION'
  | 'E_OWNERSHIP_COLLISION'
  | 'E_SINGLE_SENSOR'
  | 'E_TENSION_EXCEEDED'
  | 'E_UNBOUNDED_LOOP'
  | 'E_UNKNOWN_REF'
  | 'E_MAP_CYCLE'
  | 'E_MAP_DRIFT'
  | 'E_MAP_EMPTY_ZONE'
  | 'E_PROOF_FAILED'
  | 'E_PROOF_STATE_LIMIT'
  | 'E_IMPORT_CYCLE'
  | 'E_TEMPLATE_ERROR'
  | 'E_TOWER_HOLD'
  | 'E_TOWER_CONFLICT'
  | 'E_AIRSPACE_CYCLE'
  | 'E_AIRWAY_BROKEN'
  | 'E_AIRSPACE_PROOF_FAILED'
  | 'E_GO_AROUND_EXHAUSTED'
  | 'E_EXCLUDED_REPO'
  | 'E_CLI';

export interface SourceLoc {
  readonly file: string | null;
  readonly line: number;
  readonly col: number;
}

export interface DiagnosticExtra {
  readonly zone?: string;
  readonly fromZone?: string;
  readonly toZone?: string;
  readonly fromFile?: string;
  readonly toFile?: string;
  readonly theorem?: ProofTheoremId;
  readonly counterexample?: ProofCounterexample | null;
}

export interface Diagnostic extends DiagnosticExtra {
  readonly code: DiagnosticCode;
  readonly severity: 'error';
  readonly message: string;
  readonly file: string | null;
  readonly line: number;
  readonly col: number;
}

// =============================================================================
// Lexer Tokens
// =============================================================================

export type MultiCharOperator = '||' | '>>' | '<=' | '>=' | '!=' | '->';
export type SingleCharOperator = '{' | '}' | '[' | ']' | '(' | ')' | ':' | ',' | '=' | '~' | '&' | '+' | '.';
export type OperatorSymbol = MultiCharOperator | SingleCharOperator;

export interface DurationValue {
  readonly ms: number;
  readonly raw: string;
}

interface TokenBase {
  readonly raw: string;
  readonly file: string;
  readonly line: number;
  readonly col: number;
}

export interface OpToken extends TokenBase {
  readonly type: 'OP';
  readonly value: OperatorSymbol;
}

export interface StringToken extends TokenBase {
  readonly type: 'STRING';
  readonly value: string;
}

export interface BudgetToken extends TokenBase {
  readonly type: 'BUDGET';
  readonly value: number;
}

export interface PercentToken extends TokenBase {
  readonly type: 'PERCENT';
  readonly value: number;
}

export interface DurationToken extends TokenBase {
  readonly type: 'DURATION';
  readonly value: DurationValue;
}

export interface NumberToken extends TokenBase {
  readonly type: 'NUMBER';
  readonly value: number;
}

export interface IdentToken extends TokenBase {
  readonly type: 'IDENT';
  readonly value: string;
}

export interface EofToken extends TokenBase {
  readonly type: 'EOF';
  readonly value: '';
}

export type Token =
  | OpToken
  | StringToken
  | BudgetToken
  | PercentToken
  | DurationToken
  | NumberToken
  | IdentToken
  | EofToken;

export type TokenType = Token['type'];

export type TokenOfType<K extends TokenType> = Extract<Token, { readonly type: K }>;

// =============================================================================
// AST Nodes
// =============================================================================

export type ZoneTier = 'docs' | 'internal' | 'contract' | 'security';
export type VoteQuorum = 'unanimous' | 'majority';
export type HandlerEvent = 'flutter' | 'shock' | 'clash' | 'limit';
export type HandlerAction = 'reset' | 'back' | 'split' | 'manual' | 'abort';
export type LandMode = 'serial';
export type PacketMode = 'diff' | 'ast';
export type WakeSubtractMode = 'none' | 'unused';

export interface MapZoneAst {
  readonly name: string;
  readonly globs: string[];
  readonly tier: string;
  readonly depends: string[];
  readonly restricted: boolean;
  readonly loc: SourceLoc;
}

export interface MapBeaconAst {
  readonly name: string;
  readonly kind: string;
  readonly covers: string[];
  readonly minKillRate: number | null;
  readonly loc: SourceLoc;
}

export interface MapAst {
  readonly kind: 'map';
  readonly name: string;
  readonly loc: SourceLoc;
  readonly zones: MapZoneAst[];
  readonly beacons: MapBeaconAst[];
}

export interface DestinationAst {
  readonly kind: 'destination';
  readonly name: string;
  readonly mapName: string;
  readonly loc: SourceLoc;
  readonly reach: string[];
  readonly preserve: string[];
  readonly requireBeacons: string[];
  readonly intent: string;
  readonly exclude: string[];
  readonly disprove: string;
}

export interface LiteralRef {
  readonly kind: 'literal';
  readonly value: string;
  readonly loc: SourceLoc;
}

export interface IdentRef {
  readonly kind: 'ref';
  readonly value: string;
  readonly loc: SourceLoc;
}

export type RefOrString = LiteralRef | IdentRef;

export interface EnvelopeFieldsInput {
  readonly name?: string;
  readonly loc?: SourceLoc | null;
  readonly tension?: number | null;
  readonly measureLoc?: number | null;
  readonly budgetUsd?: number | null;
  readonly minVoteChannels?: number | null;
  readonly staleFreezeMs?: number | null;
  readonly staleExplicit?: boolean;
  readonly locks?: readonly string[];
}

export interface EnvelopeAst {
  readonly kind: 'envelope';
  readonly name: string;
  readonly loc: SourceLoc;
  readonly tension: number | null;
  readonly measureLoc: number | null;
  readonly budgetUsd: number | null;
  readonly minVoteChannels: number | null;
  readonly staleFreezeMs: number | null;
  readonly staleExplicit?: boolean;
  readonly locks: string[];
}

export interface InlineEnvelopeAst {
  readonly kind: 'envelope_override';
  readonly loc: SourceLoc;
  readonly tension: number | null;
  readonly measureLoc: number | null;
  readonly budgetUsd: number | null;
  readonly minVoteChannels: number | null;
  readonly staleFreezeMs: number | null;
  readonly staleExplicit?: boolean;
  readonly locks: string[];
}

export interface FrameAst {
  readonly loc: SourceLoc;
  readonly intent: string;
  readonly exclude: string[];
  readonly disprove: string;
}

export interface LaneBodyAst {
  readonly agent: string;
  readonly owns: RefOrString[];
  readonly reads: RefOrString[];
  readonly budgetUsd: number | null;
  readonly cmd: string | null;
  readonly family: string | null;
}

export interface LaneAst extends LaneBodyAst {
  readonly kind: 'lane';
  readonly name: string;
  readonly loc: SourceLoc;
}

export interface GlobLaneSource {
  readonly kind: 'glob';
  readonly pattern: string;
  readonly max: number | null;
  readonly allowEmpty: boolean;
}

export interface ListLaneSource {
  readonly kind: 'list';
  readonly items: string[];
  readonly max: number;
  readonly allowEmpty: boolean;
}

export type LaneGroupSource = GlobLaneSource | ListLaneSource;

export interface LaneGroupAst {
  readonly kind: 'lane_group';
  readonly name: string;
  readonly source: LaneGroupSource;
  readonly bindVar: string;
  readonly template: LaneBodyAst;
  readonly loc: SourceLoc;
}

export interface PulseAst {
  readonly kind: 'pulse';
  readonly name: string;
  readonly loc: SourceLoc;
  readonly cmd: string;
  readonly everyMs: number;
  readonly quarantineFlakes: boolean;
  readonly maxRepeatErrorHash: number;
  readonly timeoutMs: number;
}

export interface VoteChannelAst {
  readonly kind: string;
  readonly cmd: string;
  readonly beacon: string | null;
  readonly minKillRate: number | null;
  readonly blind: boolean;
  readonly loc: SourceLoc;
}

export interface VoteAst {
  readonly kind: 'vote';
  readonly name: string;
  readonly loc: SourceLoc;
  readonly quorum: string;
  readonly channels: VoteChannelAst[];
}

export type HandlerTargetRef = 'current' | 'prev';

export interface HandlerAst {
  readonly event: HandlerEvent;
  readonly limit: number | null;
  readonly action: HandlerAction;
  readonly targetBar: number | null;
  readonly targetRef?: HandlerTargetRef | null;
  readonly max: number | null;
  readonly splitLoc: number | null;
  readonly loc: SourceLoc;
}

export interface LandSpecAst {
  readonly mode: string;
  readonly packet: string;
}

export interface WakeSpecAst {
  readonly subtract: string;
  readonly distill: string | null;
  readonly distillRef?: string | null;
}

export interface FreezeBarAst {
  readonly kind: 'freeze';
  readonly number: number;
  readonly autoNumber?: boolean;
  readonly targets: string[];
  readonly loc: SourceLoc;
  readonly window: number | null;
  readonly pulse: string | null;
  readonly handlers: HandlerAst[];
}

export interface ParallelBarAst {
  readonly kind: 'parallel';
  readonly number: number;
  readonly autoNumber?: boolean;
  readonly targets: string[];
  readonly loc: SourceLoc;
  readonly window: number | null;
  readonly pulse: string | null;
  readonly handlers: HandlerAst[];
}

export interface SingleOrVoteBarAst {
  readonly kind: 'single_or_vote';
  readonly number: number;
  readonly autoNumber?: boolean;
  readonly targets: string[];
  readonly loc: SourceLoc;
  readonly window: number | null;
  readonly pulse: string | null;
  readonly handlers: HandlerAst[];
}

export interface CadenceBarAst {
  readonly kind: 'cadence';
  readonly number: number;
  readonly autoNumber?: boolean;
  readonly loc: SourceLoc;
  readonly soakMs: number;
  readonly soakRaw: string;
  readonly soakRef?: string | null;
  readonly land: LandSpecAst | null;
  readonly wake: WakeSpecAst | null;
  readonly handlers: HandlerAst[];
}

export type AutoWavesMode = 'parallel' | 'freeze_roots';

export interface AutoWavesSpecAst {
  readonly kind: 'auto_waves';
  readonly mapName: string | null;
  readonly lanes: string[] | null;
  readonly exclude: string[];
  readonly window: number | null;
  readonly mode: AutoWavesMode;
  readonly loc: SourceLoc;
}

export interface WavesBarAst {
  readonly kind: 'waves';
  readonly number: number;
  readonly autoNumber?: boolean;
  readonly source: AutoWavesSpecAst | IdentRef;
  readonly window: number | null;
  readonly pulse: string | null;
  readonly handlers: HandlerAst[];
  readonly loc: SourceLoc;
}

export type ActionBarAst = FreezeBarAst | ParallelBarAst | SingleOrVoteBarAst;
export type BarAst = ActionBarAst | CadenceBarAst;
export type SequenceEntryAst = BarAst | WavesBarAst;

// =============================================================================
// v1.2 Reuse AST Nodes (use imports, map_template, procedure, auto_waves)
// =============================================================================

export type ImportDeclKind = 'envelope' | 'map' | 'map_template' | 'procedure' | 'pulse' | 'vote';

export interface ImportItemAst {
  readonly kind: ImportDeclKind | null;
  readonly name: string;
  readonly alias: string | null;
  readonly loc: SourceLoc;
}

export interface UseImportAst {
  readonly kind: 'use';
  readonly path: string;
  readonly alias: string | null;
  readonly items: ImportItemAst[] | null;
  readonly loc: SourceLoc;
}

export interface MapTemplateZoneAst {
  readonly name: string;
  readonly globs: RefOrString[];
  readonly tier: string;
  readonly depends: string[];
  readonly restricted: boolean;
  readonly loc: SourceLoc;
}

export interface MapTemplateAst {
  readonly kind: 'map_template';
  readonly name: string;
  readonly params: string[];
  readonly zones: MapTemplateZoneAst[];
  readonly beacons: MapBeaconAst[];
  readonly loc: SourceLoc;
}

export interface MapInstantiationAst {
  readonly kind: 'map_from';
  readonly name: string;
  readonly templateName: string;
  readonly args: Readonly<Record<string, string[]>>;
  readonly extraZones: MapZoneAst[];
  readonly extraBeacons: MapBeaconAst[];
  readonly loc: SourceLoc;
}

export type ProcedureArgValue =
  | { readonly kind: 'ident'; readonly value: string; readonly loc: SourceLoc }
  | { readonly kind: 'ident_list'; readonly values: string[]; readonly loc: SourceLoc }
  | { readonly kind: 'string'; readonly value: string; readonly loc: SourceLoc }
  | { readonly kind: 'duration'; readonly value: DurationValue; readonly loc: SourceLoc }
  | { readonly kind: 'auto_waves'; readonly spec: AutoWavesSpecAst; readonly loc: SourceLoc };

export interface ProcedureLexicalScope {
  readonly pulses: readonly PulseAst[];
  readonly votes: readonly VoteAst[];
  readonly maps: readonly MapAst[];
}

export interface ProcedureAst {
  readonly kind: 'procedure';
  readonly name: string;
  readonly params: string[];
  readonly body: SequenceEntryAst[];
  readonly lexicalScope?: ProcedureLexicalScope | null;
  readonly loc: SourceLoc;
}

export interface ProcedureCallAst {
  readonly kind: 'procedure_call';
  readonly name: string;
  readonly args: Readonly<Record<string, ProcedureArgValue>>;
  readonly loc: SourceLoc;
}

export interface FlightAst {
  readonly kind: 'flight';
  readonly name: string;
  readonly baseEnvelope: string | null;
  readonly loc: SourceLoc;
  readonly envelopeOverrides: InlineEnvelopeAst | null;
  readonly frame: FrameAst | null;
  readonly destination: DestinationAst | null;
  readonly lanes: LaneAst[];
  readonly laneGroups: LaneGroupAst[];
  readonly pulses: PulseAst[];
  readonly votes: VoteAst[];
  readonly bars: BarAst[];
  readonly sequenceEntries?: SequenceEntryAst[];
  readonly sequenceFrom?: ProcedureCallAst | null;
}

export interface ProgramAst {
  readonly imports: UseImportAst[];
  readonly envelopes: EnvelopeAst[];
  readonly maps: MapAst[];
  readonly mapTemplates: MapTemplateAst[];
  readonly mapInstantiations: MapInstantiationAst[];
  readonly procedures: ProcedureAst[];
  readonly pulses: PulseAst[];
  readonly votes: VoteAst[];
  readonly flights: FlightAst[];
}

export interface LoadedProgram extends ProgramAst {
  readonly sourceFiles: string[];
}

// =============================================================================
// Expander & Static Preflight Checker
// =============================================================================

export interface ExpandedLane {
  readonly name: string;
  readonly agent: string;
  readonly family: string;
  readonly owns: string[];
  readonly reads: string[];
  readonly budgetUsd: number | null;
  readonly cmd: string | null;
  readonly expandedFrom: string | null;
  readonly boundPath: string | null;
  readonly loc: SourceLoc;
}

export interface LaneGroupExpansion {
  readonly members: string[];
  readonly source: LaneGroupSource;
  readonly matchedCount: number;
}

export interface ExpandedFlight extends FlightAst {
  readonly expandedLanes: ExpandedLane[];
  readonly groupMembers: Map<string, LaneGroupExpansion>;
}

export interface ExpandFlightResult {
  readonly flight: ExpandedFlight;
  readonly diagnostics: Diagnostic[];
}

export interface UnifiedEnvelope {
  readonly name: string;
  readonly tension: number;
  readonly measureLoc: number;
  readonly budgetUsd: number | null;
  readonly minVoteChannels: number;
  readonly staleFreezeMs: number;
  readonly staleExplicit: boolean;
  readonly locks: string[];
}

export type ResolvedBarKind = 'freeze' | 'parallel' | 'vote' | 'cadence';

export interface ResolvedActionBar {
  readonly kind: 'freeze' | 'parallel' | 'vote';
  readonly number: number;
  readonly targets: string[];
  readonly resolvedTargets: string[];
  readonly loc: SourceLoc;
  readonly window: number | null;
  readonly pulse: string | null;
  readonly handlers: HandlerAst[];
}

export interface ResolvedCadenceBar extends CadenceBarAst {
  readonly resolvedTargets: string[];
}

export type ResolvedBar = ResolvedActionBar | ResolvedCadenceBar;

export interface CheckFlightResult {
  readonly ok: boolean;
  readonly diagnostics: Diagnostic[];
  readonly envelope: UnifiedEnvelope;
  readonly resolvedBars: ResolvedBar[];
}

// =============================================================================
// Grounded Airspace Maps
// =============================================================================

export interface CompiledMapZone {
  readonly name: string;
  readonly globs: string[];
  readonly tier: ZoneTier;
  readonly depends: string[];
  readonly restricted: boolean;
}

export interface CompiledMapBeacon {
  readonly name: string;
  readonly kind: string;
  readonly covers: string[];
  readonly minKillRate: number | null;
}

export interface CompiledMapCore {
  readonly name: string;
  readonly zones: CompiledMapZone[];
  readonly beacons: CompiledMapBeacon[];
  readonly upstream: Record<string, string[]>;
  readonly downstream: Record<string, string[]>;
}

export interface CompiledMap extends CompiledMapCore {
  readonly mapHash: string;
}

export type CheckMapResult =
  | {
      readonly ok: true;
      readonly diagnostics: Diagnostic[];
      readonly compiledMap: CompiledMap;
    }
  | {
      readonly ok: false;
      readonly diagnostics: Diagnostic[];
      readonly compiledMap: CompiledMap | null;
    };

export type VerifyCompiledMapResult =
  | {
      readonly ok: true;
      readonly diagnostics: Diagnostic[];
      readonly compiledMap: CompiledMap;
    }
  | {
      readonly ok: false;
      readonly diagnostics: Diagnostic[];
      readonly compiledMap: null;
    };

export interface RelativeImport {
  readonly spec: string;
  readonly line: number;
}

export interface ObservedZoneEdge {
  readonly fromZone: string;
  readonly toZone: string;
  readonly fromFile: string;
  readonly toFile: string;
  readonly line: number;
}

export interface GroundMapOptions {
  readonly strict?: boolean;
}

export interface MapGroundingResult {
  readonly ok: boolean;
  readonly diagnostics: Diagnostic[];
  readonly repoRoot: string;
  readonly matchedFileCount: number;
  readonly zoneFileCounts: Record<string, number>;
  readonly emptyZones: string[];
  readonly observedEdges: ObservedZoneEdge[];
  readonly undeclaredEdges: ObservedZoneEdge[];
}

// =============================================================================
// Formal Prover & Proof Certificate (`flight-proof/v1`)
// =============================================================================

export type ProofTheoremId =
  | 'T0_MAP_GROUNDING'
  | 'T1_TERMINATION'
  | 'T2_WORST_CASE_BUDGET'
  | 'T3_NO_UNVERIFIED_LANDING'
  | 'T4_DESTINATION_COVERAGE'
  | 'T5_AIRSPACE_AND_DEPENDENCY_SAFETY'
  | 'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE';

export type TheoremStatus = 'PROVEN' | 'REFUTED' | 'INCONCLUSIVE';
export type ProofStatus = 'PROVEN' | 'REFUTED' | 'INCONCLUSIVE';

export interface ProofTheorem {
  readonly id: ProofTheoremId;
  readonly formula: string;
  readonly status: TheoremStatus;
  readonly evidence: string;
}

export interface ProofCounterexample {
  readonly theorem: ProofTheoremId;
  readonly reason: string;
  readonly trace: string[];
}

export interface ProofBounds {
  readonly statesExplored: number;
  readonly maxStatesLimit: number;
  readonly maxSteps: number | null;
  readonly maxLaneAttempts: number | null;
  readonly worstCaseCostUsd: number | null;
  readonly worstCaseCostMicro: number | null;
  readonly envelopeBudgetUsd: number | null;
}

export interface ProofMapGroundingSummary {
  readonly matchedFileCount: number;
  readonly zoneFileCounts: Record<string, number>;
  readonly emptyZones: string[];
  readonly observedEdgeCount: number;
  readonly undeclaredEdgeCount: number;
}

export interface FlightProofCore {
  readonly schemaVersion: 'flight-proof/v1';
  readonly flight: string;
  readonly irHash: string;
  readonly mapName: string | null;
  readonly mapHash: string | null;
  readonly destination: string | null;
  readonly status: ProofStatus;
  readonly bounds: ProofBounds;
  readonly theorems: ProofTheorem[];
  readonly witnessTrace: string[];
  readonly counterexamples: ProofCounterexample[];
  readonly mapGrounding?: ProofMapGroundingSummary;
}

export interface FlightProof extends FlightProofCore {
  readonly proofHash: string;
}

export type TerminalPc = 'LANDED' | 'ABORTED' | 'MANUAL_HANDOFF';
export type ProgramCounter = number | TerminalPc;

export interface VoteSubsetSpec {
  readonly channels: string[];
  readonly verifiedBeacons: string[];
  readonly verifiedMask: bigint;
}

export interface VoteBackBarSpec {
  readonly barIdx: number;
  readonly barNumber: number;
  readonly targetIdx: number;
  readonly targetBar: number;
  readonly max: number;
}

export interface BarModelSpec {
  readonly idx: number;
  readonly number: number;
  readonly kind: ResolvedBarKind;
  readonly targets: string[];
  readonly isMutating: boolean;
  readonly isLanding: boolean;
  readonly maxAttempts: number;
  readonly maxBarAttempts: number;
  readonly maxBarCostMicro: number;
  readonly unboundedBudgetLanes: string[];
  readonly mutatedZones: string[];
  readonly affectedZones: string[];
  readonly mutatedMask: bigint;
  readonly invalidatedBeaconsMask: bigint;
  readonly voteSubsets: VoteSubsetSpec[];
  readonly backSlot: number;
  readonly backTargetIdx: number;
  readonly backMax: number;
  readonly canManual: boolean;
  readonly clashAction: HandlerAction;
}

export interface FlightModel {
  readonly ir: FlightIr;
  readonly compiledMap: CompiledMap | null;
  readonly hasDestinationOnMap: boolean;
  readonly mapMissingOrMismatched: boolean;
  readonly missingReachZones: string[];
  readonly missingRequiredBeacons: string[];
  readonly destinationT3Errors: string[];
  readonly destinationT4Errors: string[];
  readonly destinationMapErrors: string[];
  readonly zones: CompiledMapZone[];
  readonly zoneIndex: Map<string, number>;
  readonly beacons: CompiledMapBeacon[];
  readonly beaconIndex: Map<string, number>;
  readonly beaconCoversMasks: bigint[];
  readonly destination: DestinationIr | null;
  readonly reachZones: string[];
  readonly preserveZones: string[];
  readonly restrictedZones: string[];
  readonly requiredBeacons: string[];
  readonly reachMask: bigint;
  readonly requiredBeaconsMask: bigint;
  readonly laneZones: Map<string, string[]>;
  readonly barSpecs: BarModelSpec[];
  readonly voteBackBars: VoteBackBarSpec[];
  readonly backTargets: number[];
}

export interface ProveFlightOptions {
  readonly maxStates?: number | undefined;
  readonly repoRoot?: string | null | undefined;
  readonly strictMap?: boolean | undefined;
}

export interface TlaExportResult {
  readonly moduleName: string;
  readonly tla: string;
  readonly cfg: string;
}

// =============================================================================
// Compiled Flight IR (`flight-ir/v1`)
// =============================================================================

export interface FrameIr {
  readonly intent: string;
  readonly exclude: string[];
  readonly disprove: string;
}

export interface DestinationIr {
  readonly name: string;
  readonly mapName: string;
  readonly reach: string[];
  readonly preserve: string[];
  readonly requireBeacons: string[];
}

export interface LaneIr {
  readonly name: string;
  readonly agent: string;
  readonly family: string;
  readonly owns: string[];
  readonly reads: string[];
  readonly budgetUsd: number | null;
  readonly cmd: string | null;
  readonly expandedFrom: string | null;
  readonly boundPath: string | null;
}

export interface ExpansionIr {
  readonly matchedCount: number;
  readonly members: string[];
  readonly source: LaneGroupSource;
}

export interface PulseIr {
  readonly name: string;
  readonly cmd: string;
  readonly everyMs: number;
  readonly timeoutMs: number;
  readonly quarantineFlakes: boolean;
  readonly maxRepeatErrorHash: number;
}

export interface VoteChannelIr {
  readonly kind: string;
  readonly cmd: string;
  readonly beacon?: string;
  readonly minKillRate?: number | null;
  readonly blind: boolean;
}

export interface VoteIr {
  readonly name: string;
  readonly quorum: VoteQuorum;
  readonly channels: VoteChannelIr[];
}

export interface HandlerIr {
  readonly event: HandlerEvent;
  readonly limit: number | null;
  readonly action: HandlerAction;
  readonly targetBar: number | null;
  readonly max: number | null;
  readonly splitLoc: number | null;
}

export interface LandSpecIr {
  readonly mode: LandMode;
  readonly packet: PacketMode;
}

export interface WakeSpecIr {
  readonly subtract: WakeSubtractMode;
  readonly distill: string | null;
}

export interface BarIr {
  readonly number: number;
  readonly kind: ResolvedBarKind;
  readonly targets: string[];
  readonly window?: number | null;
  readonly pulse?: string | null;
  readonly soakMs: number;
  readonly soakRaw: string | null;
  readonly land: LandSpecIr | null;
  readonly wake: WakeSpecIr | null;
  readonly handlers: HandlerIr[];
}

export interface FlightIrCore {
  readonly schemaVersion: 'flight-ir/v1';
  readonly name: string;
  readonly envelope: UnifiedEnvelope;
  readonly frame: FrameIr;
  readonly destination?: DestinationIr;
  readonly map?: CompiledMap;
  readonly lanes: LaneIr[];
  readonly expansions: Record<string, ExpansionIr>;
  readonly pulses: PulseIr[];
  readonly votes: VoteIr[];
  readonly bars: BarIr[];
  readonly proof?: FlightProof;
}

export interface FlightIr extends FlightIrCore {
  readonly irHash: string;
}

export interface CompileToIrOptions {
  readonly compiledMap?: CompiledMap | null | undefined;
  readonly mapAst?: MapAst | null | undefined;
  readonly prove?: boolean | undefined;
  readonly allowRefuted?: boolean | undefined;
  readonly strictMap?: boolean | undefined;
  readonly groundMap?: boolean | undefined;
  readonly maxStates?: number | undefined;
}

export interface CompileFlightFileOptions {
  readonly envelopePath?: string | null | undefined;
  readonly mapPath?: string | null | undefined;
  readonly repoRoot?: string | undefined;
  readonly prove?: boolean | undefined;
  readonly allowRefuted?: boolean | undefined;
  readonly strictMap?: boolean | undefined;
  readonly groundMap?: boolean | undefined;
}

// =============================================================================
// Sandbox, Adapters, Flight Data Recorder & Runtime
// =============================================================================

export type AdapterName = 'shell' | 'dry-run';
export type FlightRunStatus = TerminalPc;
export type ShockPhase = 'pre_pulse' | 'post_pulse';
export type BlastTier =
  | 'T0-none'
  | 'T0-docs'
  | 'T1-internal-narrow'
  | 'T2-internal-broad'
  | 'T3-contract-security';
export type MergeStatus =
  | 'DRY_RUN_MERGED'
  | 'NO_CHANGES'
  | 'FROZEN_BASE'
  | 'MERGED'
  | 'EJECTED_CONFLICT';

export type LockEntryKind = 'file' | 'symlink';

export interface LockEntry {
  readonly path: string;
  readonly kind: LockEntryKind;
}

export type LockTamperReason =
  | 'created'
  | 'created_symlink'
  | 'modified'
  | 'modified_symlink'
  | 'deleted';

export interface LockTamperEntry {
  readonly file: string;
  readonly reason: LockTamperReason;
  readonly prevHash?: string;
  readonly curHash?: string;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut?: boolean;
  readonly simulated?: boolean;
}

export interface RunCleanCommandOptions {
  readonly cwd?: string | undefined;
  readonly env?: Record<string, string | number | boolean | null | undefined> | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface DiffLocMeasurement {
  readonly added: number;
  readonly deleted: number;
  readonly total: number;
}

export interface AstSymbolsDelta {
  readonly addedSymbols: string[];
  readonly removedSymbols: string[];
}

export interface UnusedExport {
  readonly file: string;
  readonly symbol: string;
}

export type FailureClass =
  | { readonly kind: 'lock_tamper'; readonly lane: string; readonly files: string[] }
  | { readonly kind: 'ownership_violation'; readonly lane: string; readonly files: string[] }
  | { readonly kind: 'lane_error'; readonly lane: string; readonly errorHash: string }
  | { readonly kind: 'shock_split'; readonly lane: string; readonly phase: ShockPhase; readonly loc: number; readonly splitLoc: number }
  | { readonly kind: 'shock'; readonly lane: string; readonly phase: ShockPhase; readonly loc: number; readonly limit: number }
  | { readonly kind: 'pulse_fail'; readonly lane: string; readonly pulse: string; readonly errorHash: string | null }
  | { readonly kind: 'vote_clash'; readonly vote: string; readonly failed: string[] };

export interface RiskPacket {
  readonly flight: string;
  readonly irHash: string;
  readonly packetMode: PacketMode;
  readonly files: string[];
  readonly fileCount: number;
  readonly totalLoc: number;
  readonly added: number;
  readonly deleted: number;
  readonly blastTier: BlastTier;
  readonly mergedCount: number;
  readonly ast?: AstSymbolsDelta;
}

export interface WakeReport {
  readonly subtract: WakeSubtractMode;
  readonly netLoc: number;
  readonly linesAdded: number;
  readonly linesDeleted: number;
  readonly unusedExports: UnusedExport[];
  readonly distillTarget: string | null;
  readonly distilledCount: number;
  readonly distilledPath: string | null;
  readonly failureClasses: FailureClass[];
  readonly mapSync?: MapSyncReport | null;
}

export interface FlightEventPayloadMap {
  readonly PREFLIGHT: {
    readonly flight: string;
    readonly irHash: string;
    readonly proofHash: string | null;
    readonly destination: string | null;
    readonly adapter: AdapterName;
    readonly tension: number;
    readonly measureLoc: number;
    readonly locks: string[];
    readonly laneCount: number;
    readonly barCount: number;
  };
  readonly BAR_START: {
    readonly bar: number;
    readonly kind: ResolvedBarKind;
    readonly targets: string[];
    readonly pulse: string | null | undefined;
    readonly window: number | null | undefined;
  };
  readonly LANE_START: {
    readonly bar: number;
    readonly lane: string;
    readonly attempt: number;
    readonly tension: number;
    readonly maxTension: number;
  };
  readonly PULSE: {
    readonly bar: number;
    readonly lane: string;
    readonly pulse: string;
    readonly ok: boolean;
    readonly errorHash: string | null;
    readonly durationMs: number;
    readonly periodic?: boolean;
    readonly quarantineRetry?: boolean;
  };
  readonly FLUTTER_TRIP: {
    readonly bar: number;
    readonly lane: string;
    readonly errorHash: string | null;
    readonly count: number;
    readonly action: string;
  };
  readonly SHOCK_TRIP: {
    readonly bar: number;
    readonly lane: string;
    readonly phase: ShockPhase;
    readonly loc: number;
    readonly limit: number;
    readonly action: string;
  };
  readonly SHOCK_SPLIT: {
    readonly bar: number;
    readonly lane: string;
    readonly phase: ShockPhase;
    readonly splitLoc: number;
    readonly splitAttempt: number;
    readonly maxSplits: number | null;
  };
  readonly OWNERSHIP_VIOLATION: {
    readonly bar: number;
    readonly lane: string;
    readonly files: string[];
    readonly allowed: string[];
  };
  readonly STALE_ENVELOPE: {
    readonly ageMs: number;
    readonly limitMs: number;
  };
  readonly LOCK_TAMPER: {
    readonly bar: number;
    readonly lane: string;
    readonly files: LockTamperEntry[];
  };
  readonly LANE_DONE: {
    readonly bar: number;
    readonly lane: string;
    readonly status: 'OK';
    readonly loc: number;
    readonly commit: string | null;
  };
  readonly VOTE_CHANNEL: {
    readonly bar: number;
    readonly vote: string;
    readonly channel: string;
    readonly kind: string;
    readonly ok: boolean;
    readonly killRate: number | null;
    readonly durationMs: number;
  };
  readonly VOTE_CLASH: {
    readonly bar: number;
    readonly vote: string;
    readonly action: string;
  };
  readonly SOAK: {
    readonly bar: number;
    readonly durationMs: number;
    readonly durationRaw: string | null;
    readonly skipped: boolean;
  };
  readonly MERGE: {
    readonly bar: number;
    readonly lane: string;
    readonly status: MergeStatus;
    readonly commit: string | null;
  };
  readonly RISK_PACKET: RiskPacket;
  readonly WAKE: WakeReport;
  readonly TOWER_CLEARANCE: {
    readonly flightId: string;
    readonly decision: TowerClearanceStatus;
    readonly zones: string[];
    readonly upstreamZones: string[];
    readonly clearanceId: string | null;
    readonly blockers: string[];
    readonly reason: string;
  };
  readonly TOWER_NOTAM: {
    readonly notamId: string;
    readonly kind: TowerNotamKind;
    readonly headSha: string;
    readonly zones: string[];
    readonly summary: string;
  };
  readonly GO_AROUND: {
    readonly attempt: number;
    readonly maxGoArounds: number;
    readonly mode: 'disjoint_rebase' | 'causal_reverify';
    readonly fromSha: string;
    readonly toSha: string;
    readonly affectedZones: string[];
    readonly reVerifiedVotes: string[];
  };
  readonly TOWER_RELEASE: {
    readonly flightId: string;
    readonly clearanceId: string;
    readonly outcome: FlightRunStatus;
    readonly landedSha: string | null;
    readonly landedZones: string[];
  };
  readonly MANUAL: {
    readonly reason: string;
  };
  readonly ABORT: {
    readonly reason: string;
  };
  readonly COMPLETE: {
    readonly status: FlightRunStatus;
    readonly mergedCount: number;
    readonly maxTensionObserved: number;
    readonly flutters: number;
    readonly shocks: number;
    readonly clashes: number;
  };
}

export type FlightEventType = keyof FlightEventPayloadMap;

export type FlightEventByType<K extends FlightEventType> = {
  readonly seq: number;
  readonly ts: string;
  readonly type: K;
} & FlightEventPayloadMap[K];

export type FlightEvent = {
  [K in FlightEventType]: FlightEventByType<K>;
}[FlightEventType];

export interface RunLaneParams {
  readonly lane: LaneIr;
  readonly worktree: string;
  readonly attempt: number;
  readonly feedback: string;
  readonly stage: 'freeze' | 'lane';
  readonly maxLoc: number;
}

export interface RunPulseParams {
  readonly pulse: PulseIr;
  readonly lane: LaneIr;
  readonly worktree: string;
  readonly attempt: number;
}

export interface RunChannelParams {
  readonly channel: VoteChannelIr;
  readonly worktree: string;
  readonly attempt: number;
}

export interface ExecutionAdapter {
  readonly name: AdapterName;
  runLane(params: RunLaneParams): Promise<CommandResult>;
  runPulse(params: RunPulseParams): Promise<CommandResult>;
  runChannel(params: RunChannelParams): Promise<CommandResult>;
}

export interface HumanHandoffParams {
  readonly reason: string;
  readonly bar: number;
  readonly lane?: string | null;
}

export interface HumanHandoffResult {
  readonly status: 'MANUAL_HANDOFF';
  readonly bar: number;
  readonly lane: string | null;
  readonly reason: string;
}

export interface HumanAdapter {
  readonly name: 'human';
  handoff(params: HumanHandoffParams): Promise<HumanHandoffResult>;
}

export interface RunFlightOptions {
  readonly repoRoot?: string | undefined;
  readonly compiledMap?: CompiledMap | null | undefined;
  readonly adapter?: AdapterName | undefined;
  readonly runId?: string | undefined;
  readonly logDir?: string | null | undefined;
  readonly noSoak?: boolean | undefined;
  readonly applyToRepo?: boolean | undefined;
  readonly enforceStale?: boolean | undefined;
  readonly strictMap?: boolean | undefined;
  readonly requireProof?: boolean | undefined;
  readonly groundMap?: boolean | undefined;
  readonly tower?: TowerController | 'local' | null | undefined;
  readonly towerRemote?: string | null | undefined;
  readonly maxGoArounds?: number | undefined;
  readonly leaseTtlMs?: number | undefined;
  readonly waitForClearanceMs?: number | undefined;
  readonly prebookedClearanceId?: string | null | undefined;
  readonly retainPrebookedClearance?: boolean | undefined;
  readonly preLandCmd?: string | null | undefined;
  readonly gitNotes?: boolean | undefined;
}

export interface RunFlightBaseResult {
  readonly logPath: string;
  readonly irHash: string;
  readonly mergedCount: number;
  readonly maxTensionObserved: number;
  readonly flutters: number;
  readonly shocks: number;
  readonly clashes: number;
  readonly goArounds?: number;
  readonly towerClearanceId?: string | null;
  readonly riskPacket: RiskPacket | null;
  readonly wakeReport: WakeReport | null;
  readonly events: FlightEvent[];
}

export type RunFlightResult =
  | (RunFlightBaseResult & { readonly status: 'LANDED' })
  | (RunFlightBaseResult & { readonly status: 'ABORTED' | 'MANUAL_HANDOFF'; readonly reason: string });

// =============================================================================
// v2.0 Closed-Loop Map Sync, Control Tower & Multi-Airport Airspace Types
// =============================================================================

export interface UnusedDeclaredEdge {
  readonly fromZone: string;
  readonly toZone: string;
}

export interface MapSyncSuggestion {
  readonly kind: 'add_depend' | 'remove_unused_depend' | 'map_file' | 'remove_empty_zone';
  readonly zone: string | null;
  readonly target: string;
  readonly detail: string;
}

export interface MapSyncReport {
  readonly ok: boolean;
  readonly map: string;
  readonly mapHash: string;
  readonly repoRoot: string;
  readonly matchedFileCount: number;
  readonly unmappedCodeFiles: string[];
  readonly emptyZones: string[];
  readonly observedEdges: ObservedZoneEdge[];
  readonly undeclaredEdges: ObservedZoneEdge[];
  readonly unusedDeclaredEdges: UnusedDeclaredEdge[];
  readonly suggestions: MapSyncSuggestion[];
}

export type TowerClearanceStatus = 'CLEARED' | 'HOLD' | 'HOLD_FOR_WAKE';
export type TowerNotamKind = 'LANDED' | 'VFR_TRAFFIC' | 'FREEZE' | 'ADVISORY';
export type VfrTrafficStatus = 'CLEAR' | 'REBASE_OK' | 'GO_AROUND';

export interface MapSyncApplyResult {
  readonly ok: boolean;
  readonly mapPath: string;
  readonly mapName: string;
  readonly changed: boolean;
  readonly filesAdded: Array<{ readonly file: string; readonly zone: string }>;
  readonly dependsAdded: Array<{ readonly fromZone: string; readonly toZone: string }>;
  readonly skippedRestricted: Array<{ readonly kind: 'map_file' | 'add_depend'; readonly detail: string }>;
  readonly skippedCycles: Array<{ readonly fromZone: string; readonly toZone: string }>;
  readonly mapHash: string;
  readonly remainingUndeclared: number;
  readonly remainingUnmapped: number;
}

export interface TowerClearance {
  readonly id: string;
  readonly flightId: string;
  readonly flightName: string;
  readonly irHash: string;
  readonly mapHash: string | null;
  readonly baseSha: string;
  readonly zones: string[];
  readonly upstreamZones: string[];
  readonly acquiredAt: string;
  readonly initialAcquiredAtMs?: number | undefined;
  readonly renewCount?: number | undefined;
  readonly owner?: string | null | undefined;
  readonly ownerPid?: number | null | undefined;
  readonly ownerHost?: string | null | undefined;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly missionId: string | null;
}

export interface WorktreeLaneRecord {
  readonly id: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly zones: string[];
  readonly owner: string | null;
  readonly clearanceId: string | null;
  readonly createdAt: string;
  readonly adopted?: boolean | undefined;
}

export interface TowerFleetEntry {
  readonly repoRoot: string;
  readonly hasTowerState: boolean;
  readonly towerMode?: 'local' | 'remote' | undefined;
  readonly remote?: string | null | undefined;
  readonly remoteError?: string | null | undefined;
  readonly clearances: TowerClearance[];
  readonly waiters: TowerWaiter[];
  readonly notams: TowerNotam[];
  readonly freezeCount: number;
  readonly seq: number;
  readonly updatedAt: string | null;
}

export interface TowerRemoteResolution {
  readonly remote: string | null;
  readonly configured: string | null;
  readonly source: 'cli-local' | 'cli' | 'env' | 'repo-config' | 'global-config' | 'default-local';
  readonly mode: 'local' | 'remote';
}

export interface NotesSyncResult {
  readonly ok: boolean;
  readonly remote: string;
  readonly fetched: boolean;
  readonly merged: boolean;
  readonly pushed: boolean;
  readonly error?: string | undefined;
}

export interface TowerPathCheckResult {
  readonly ok: boolean;
  readonly repoRoot: string;
  readonly covered: string[];
  readonly uncovered: string[];
  readonly matchingClearances: Array<{
    readonly id: string;
    readonly flightId: string;
    readonly owner: string | null;
    readonly ownerHost?: string | null | undefined;
    readonly zones: string[];
    readonly expiresAt: string;
  }>;
}

export interface TowerHandoffOptions {
  readonly owner?: string | null | undefined;
  readonly toOwner?: string | null | undefined;
  readonly toPid?: number | null | undefined;
  readonly ownerHost?: string | null | undefined;
  readonly ttlMs?: number | undefined;
  readonly force?: boolean | undefined;
}

export interface TowerHandoffResult {
  readonly ok: boolean;
  readonly fromFlightId: string;
  readonly clearance: TowerClearance | null;
  readonly reason: string;
}

export interface TowerWaiter {
  readonly id: string;
  readonly flightId: string;
  readonly zones: string[];
  readonly pid: number;
  readonly host?: string | null | undefined;
  readonly since: string;
  readonly sinceMs: number;
  readonly expiresAtMs: number;
}

export interface TowerRenewOptions {
  readonly maxHoldMs?: number | undefined;
  readonly force?: boolean | undefined;
  readonly owner?: string | null | undefined;
}

export interface TowerReleaseOptions {
  readonly owner?: string | null | undefined;
  readonly force?: boolean | undefined;
}

export interface TowerRenewResult {
  readonly ok: boolean;
  readonly clearance: TowerClearance | null;
  readonly heldMs: number;
  readonly waiters: TowerWaiter[];
  readonly blockedByFairness: boolean;
  readonly reason: string;
}

export interface TowerNotam {
  readonly id: string;
  readonly ts: string;
  readonly kind: TowerNotamKind;
  readonly flightId: string | null;
  readonly headSha: string | null;
  readonly zones: string[];
  readonly summary: string;
}

export interface TowerState {
  readonly schema: 'fbw-tower/v2';
  readonly repoRoot: string;
  readonly updatedAt: string;
  readonly seq: number;
  readonly clearances: TowerClearance[];
  readonly notams: TowerNotam[];
  readonly waiters?: TowerWaiter[] | undefined;
}

export interface TowerLogEvent {
  readonly seq: number;
  readonly ts: string;
  readonly type: 'CLEARANCE_GRANTED' | 'CLEARANCE_HELD' | 'CLEARANCE_RELEASED' | 'CLEARANCE_EXPIRED' | 'NOTAM' | 'VFR_CHECK';
  readonly flightId: string | null;
  readonly data: Record<string, unknown>;
}

export interface TowerClearanceRequest {
  readonly flightId: string;
  readonly flightName: string;
  readonly irHash: string;
  readonly mapHash: string | null;
  readonly baseSha: string;
  readonly zones: readonly string[];
  readonly upstreamZones: readonly string[];
  readonly ttlMs?: number | undefined;
  readonly missionId?: string | null | undefined;
  readonly existingClearanceId?: string | null | undefined;
  readonly replaceFlightIds?: readonly string[] | undefined;
  readonly owner?: string | null | undefined;
  readonly ownerPid?: number | null | undefined;
  readonly ownerHost?: string | null | undefined;
  readonly forceReplace?: boolean | undefined;
}

export interface TowerClearanceDecision {
  readonly decision: TowerClearanceStatus;
  readonly clearance: TowerClearance | null;
  readonly blockers: TowerClearance[];
  readonly reason: string;
}

export interface VfrTrafficAssessment {
  readonly status: VfrTrafficStatus;
  readonly baseSha: string;
  readonly headSha: string;
  readonly changedFiles: string[];
  readonly changedZones: string[];
  readonly affectedZones: string[];
  readonly unchartedFiles: string[];
  readonly lockTouchedFiles: string[];
  readonly reason: string;
}

export interface TowerStore {
  readonly kind: string;
  readonly logPath: string;
  readState(): TowerState;
  withTransaction<T>(fn: (state: TowerState) => { readonly state: TowerState; readonly result: T }): T;
  appendLog(event: Omit<TowerLogEvent, 'seq' | 'ts'>): TowerLogEvent;
  readLog(): TowerLogEvent[];
}

export interface TowerWaitOptions {
  readonly timeoutMs?: number | undefined;
  readonly pollMs?: number | undefined;
  readonly onHold?: ((decision: TowerClearanceDecision, attempt: number, elapsedMs: number) => void) | undefined;
}

export interface TowerController {
  readonly repoRoot: string;
  readonly store: TowerStore;
  getStatus(): TowerState;
  requestClearance(req: TowerClearanceRequest): TowerClearanceDecision;
  waitForClearance(req: TowerClearanceRequest, options?: TowerWaitOptions): Promise<TowerClearanceDecision>;
  renewClearance(flightId: string, ttlMs?: number): TowerClearance | null;
  releaseClearance(
    flightId: string,
    outcome: FlightRunStatus | 'RELEASED',
    landedSha?: string | null,
    landedZones?: readonly string[]
  ): TowerClearance | null;
  updateClearanceBase(flightId: string, newBaseSha: string): TowerClearance | null;
  postNotam(notam: Omit<TowerNotam, 'id' | 'ts'>): TowerNotam;
  checkTraffic(params: {
    readonly flightId: string;
    readonly baseSha: string;
    readonly zones: readonly string[];
    readonly upstreamZones: readonly string[];
    readonly locks: readonly string[];
    readonly compiledMap: CompiledMap | null;
    readonly repoRoot: string;
  }): VfrTrafficAssessment;
  withRunwayLock<T>(fn: () => Promise<T> | T): Promise<T>;
}

export interface TowerServerOptions {
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly token?: string | null | undefined;
}

export interface TowerServerHandle {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

// --- Multi-Airport Airspace Language & En-Route Prover (v2.0) ---

export type AirwayMode = 'expand_only' | 'leaf' | 'breaking_with_alternate';

export interface AirportDependencyAst {
  readonly airport: string;
  readonly via: string;
  readonly loc: SourceLoc;
}

export interface AirportAst {
  readonly name: string;
  readonly repo: string;
  readonly mapPath: string;
  readonly envelopePath: string | null;
  readonly depends: AirportDependencyAst[];
  readonly loc: SourceLoc;
}

export interface AirspaceAst {
  readonly kind: 'airspace';
  readonly name: string;
  readonly airports: AirportAst[];
  readonly loc: SourceLoc;
}

export interface MissionLegAst {
  readonly name: string;
  readonly airport: string;
  readonly flightPath: string;
  readonly airway: AirwayMode;
  readonly compatCmd: string | null;
  readonly publishCmd: string | null;
  readonly artifact: string | null;
  readonly alternatePath: string | null;
  readonly after: string[];
  readonly budgetUsd: number;
  readonly loc: SourceLoc;
}

export interface MissionExplicitWaveAst {
  readonly number: number;
  readonly legs: string[];
  readonly loc: SourceLoc;
}

export type MissionScheduleAst =
  | { readonly kind: 'auto_waves'; readonly mode: 'topological'; readonly loc: SourceLoc }
  | { readonly kind: 'explicit'; readonly waves: MissionExplicitWaveAst[]; readonly loc: SourceLoc };

export interface MissionAst {
  readonly kind: 'mission';
  readonly name: string;
  readonly airspaceName: string;
  readonly budgetUsd: number | null;
  readonly maxGoArounds: number;
  readonly slotTtlMs: number;
  readonly legs: MissionLegAst[];
  readonly schedule: MissionScheduleAst;
  readonly loc: SourceLoc;
}

export interface ParsedAirspaceProgram {
  readonly airspaces: AirspaceAst[];
  readonly missions: MissionAst[];
}

export interface CompiledAirport {
  readonly name: string;
  readonly repo: string;
  readonly mapPath: string;
  readonly envelopePath: string | null;
  readonly depends: Array<{ readonly airport: string; readonly via: string }>;
  readonly upstream: string[];
  readonly downstream: string[];
}

export interface CompiledMissionLeg {
  readonly name: string;
  readonly airport: string;
  readonly flightPath: string;
  readonly airway: AirwayMode;
  readonly compatCmd: string | null;
  readonly publishCmd: string | null;
  readonly artifact: string | null;
  readonly alternatePath: string | null;
  readonly after: string[];
  readonly budgetUsd: number;
  readonly budgetMicro: number;
  readonly isNonLeaf: boolean;
}

export interface CompiledMissionWave {
  readonly number: number;
  readonly legs: string[];
}

export interface AirspaceIrCore {
  readonly schema: 'airspace-ir/v2';
  readonly airspace: {
    readonly name: string;
    readonly airports: CompiledAirport[];
  };
  readonly mission: {
    readonly name: string;
    readonly budgetUsd: number | null;
    readonly budgetMicro: number | null;
    readonly maxGoArounds: number;
    readonly slotTtlMs: number;
    readonly slotOrder: string[];
    readonly legs: CompiledMissionLeg[];
    readonly waves: CompiledMissionWave[];
  };
}

export interface AirspaceIr extends AirspaceIrCore {
  readonly irHash: string;
  readonly proof?: AirspaceProof | null;
}

export type AirspaceTheoremId =
  | 'T7_BACKWARD_COMPAT_AIRWAY'
  | 'T8_DEADLOCK_FREE_SLOTS'
  | 'T9_MIXED_TRAFFIC_CONTAINMENT';

export interface AirspaceTheoremResult {
  readonly id: AirspaceTheoremId;
  readonly title: string;
  readonly formula: string;
  readonly status: TheoremStatus;
  readonly evidence: string;
}

export interface AirspaceCounterexample {
  readonly theorem: AirspaceTheoremId;
  readonly trace: string[];
  readonly detail: string;
}

export interface AirspaceProofBounds {
  readonly statesExplored: number;
  readonly transitionsExplored: number;
  readonly maxSteps: number;
  readonly worstCaseCostMicro: number;
  readonly worstCaseCostUsd: number;
  readonly budgetCapUsd: number | null;
  readonly maxGoArounds: number;
  readonly slotOrder: string[];
  readonly truncated: boolean;
}

export interface AirspaceProof {
  readonly schema: 'airspace-proof/v2';
  readonly mission: string;
  readonly airspace: string;
  readonly irHash: string;
  readonly status: ProofStatus;
  readonly theorems: AirspaceTheoremResult[];
  readonly counterexamples: AirspaceCounterexample[];
  readonly shortestWitness: string[] | null;
  readonly bounds: AirspaceProofBounds;
  readonly proofHash: string;
}

export interface AirspaceTlaExportResult {
  readonly moduleName: string;
  readonly tla: string;
  readonly cfg: string;
}

export interface AirspaceLegRunResult {
  readonly leg: string;
  readonly airport: string;
  readonly status: 'LANDED' | 'ABORTED' | 'MANUAL_HANDOFF' | 'ROLLED_BACK' | 'SKIPPED';
  readonly goArounds: number;
  readonly compatOk: boolean;
  readonly publishedArtifact: string | null;
  readonly alternateStatus: FlightRunStatus | null;
  readonly reason: string | null;
}

export type AirspaceRunStatus = 'LANDED' | 'ABORTED' | 'ROLLED_BACK';

export interface AirspaceRunOptions {
  readonly airspaceRoot?: string | undefined;
  readonly adapter?: AdapterName | undefined;
  readonly applyToRepo?: boolean | undefined;
  readonly noSoak?: boolean | undefined;
  readonly strictMap?: boolean | undefined;
  readonly requireProof?: boolean | undefined;
  readonly logDir?: string | null | undefined;
  readonly runId?: string | undefined;
}

export interface AirspaceRunResult {
  readonly status: AirspaceRunStatus;
  readonly mission: string;
  readonly airspace: string;
  readonly irHash: string;
  readonly proofHash: string | null;
  readonly slotOrder: string[];
  readonly legs: AirspaceLegRunResult[];
  readonly logPath: string;
  readonly reason: string | null;
}

// ============================================================================
// Fly-by-Wire Canonical Release Metadata, Repo Bootstrap (`git fly init`) & Presets
// ============================================================================

export const FBW_VERSION = '2.5.0';
export const FBW_MINOR_VERSION = 'v2.5';

export type AgentPresetName = 'agy' | 'claude' | 'grok' | 'codex' | 'shell';

export interface InitRepoOptions {
  readonly repoRoot?: string | undefined;
  readonly agent?: AgentPresetName | undefined;
  readonly coldAgent?: AgentPresetName | undefined;
  readonly outDir?: string | undefined;
  readonly force?: boolean | undefined;
  readonly installHooks?: boolean | undefined;
  readonly syncGitAttributes?: boolean | undefined;
  readonly attest?: boolean | undefined;
  readonly ciVerify?: boolean | undefined;
  readonly signKey?: string | undefined;
  readonly principal?: string | undefined;
}

export interface InitRepoResult {
  readonly ok: boolean;
  readonly repoRoot: string;
  readonly outDir: string;
  readonly agent: AgentPresetName;
  readonly coldAgent: AgentPresetName;
  readonly mapName: string;
  readonly zones: string[];
  readonly filesWritten: string[];
  readonly filesSkipped: string[];
  readonly groundingFileCount: number;
  readonly undeclaredEdges: number;
  readonly hooksInstalled?: readonly string[] | undefined;
  readonly gitAttributesUpdated?: boolean | undefined;
  readonly attestBootstrapped?: boolean | undefined;
  readonly ciVerifyWritten?: boolean | undefined;
}

// ============================================================================
// Fly-by-Wire v2.2 — `git fly` Git-Native Trailers, Notes, Hooks & Remote CAS
// ============================================================================

export interface GitProofTrailerRecord {
  readonly flight: string;
  readonly lane?: string | undefined;
  readonly irHash: string;
  readonly proofHash?: string | null | undefined;
  readonly mapHash?: string | null | undefined;
  readonly theorems?: string | undefined;
  readonly vote?: string | undefined;
  readonly blastTier?: BlastTier | undefined;
  readonly override?: string | undefined;
  readonly clearance?: string | undefined;
  readonly auditHash?: string | undefined;
}

export interface GitReceiptSignature {
  readonly format: 'ssh-sshsig/v1';
  readonly namespace: 'fbw-receipt-v1';
  readonly principal: string;
  readonly sig: string;
}

export interface GitReceiptGateResult {
  readonly id: string;
  readonly cmd: string;
  readonly cmdSha256: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly envTag?: string | null | undefined;
}

export interface FbwGateDefinition {
  readonly id: string;
  readonly cmd: string;
  readonly paths?: readonly string[] | undefined;
  readonly zones?: readonly string[] | undefined;
  readonly downstream?: boolean | undefined;
  readonly optional?: boolean | undefined;
  readonly envTag?: string | null | undefined;
}

export interface FbwGatesConfig {
  readonly schema: 'fbw-gates/v1';
  readonly signers?: string | undefined;
  readonly map?: string | undefined;
  readonly requireSigned?: boolean | undefined;
  readonly gates: readonly FbwGateDefinition[];
}

export interface GitReceiptNotePayload {
  readonly schema: 'fbw-receipt/v1';
  readonly flight: string;
  readonly clearanceId: string | null;
  readonly commitSha?: string | null | undefined;
  readonly treeSha?: string | null | undefined;
  readonly zones: string[];
  readonly mapHash: string | null;
  readonly verifyCmd: string | null;
  readonly verifyExitCode: number | null;
  readonly auditHash: string | null;
  readonly owner: string | null;
  readonly envTag?: string | null | undefined;
  readonly signer?: string | null | undefined;
  readonly gates?: GitReceiptGateResult[] | undefined;
  readonly signature?: GitReceiptSignature | null | undefined;
  readonly landedAt: string;
}

export interface AttestCommitOptions {
  readonly cmd?: string | null | undefined;
  readonly gatesConfig?: FbwGatesConfig | null | undefined;
  readonly compiledMap?: CompiledMap | null | undefined;
  readonly allGates?: boolean | undefined;
  readonly sign?: boolean | undefined;
  readonly signKey?: string | null | undefined;
  readonly principal?: string | null | undefined;
  readonly envTag?: string | null | undefined;
  readonly flight?: string | undefined;
  readonly clearanceId?: string | null | undefined;
  readonly zones?: readonly string[] | undefined;
  readonly auditHash?: string | null | undefined;
  readonly owner?: string | null | undefined;
  readonly writeNote?: boolean | undefined;
  readonly quiet?: boolean | undefined;
}

export interface AttestCommitResult {
  readonly ok: boolean;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly gatesRun: GitReceiptGateResult[];
  readonly signed: boolean;
  readonly signer: string | null;
  readonly noteWritten: boolean;
  readonly receipt: GitReceiptNotePayload;
  readonly error?: string | undefined;
}

export interface GitProofNotePayload {
  readonly schema: 'fbw-commit-proof/v1';
  readonly flight: string;
  readonly lane: string;
  readonly bar: number;
  readonly irHash: string;
  readonly proofHash: string | null;
  readonly mapName: string | null;
  readonly mapHash: string | null;
  readonly theorems: string;
  readonly voteSummary: string;
  readonly blastTier: BlastTier;
  readonly laneOwns: string[];
  readonly files: string[];
  readonly loc: number;
  readonly goArounds: number;
  readonly landedAt: string;
  readonly proof?: FlightProof | null | undefined;
}

export interface CommitVerifyCheck {
  readonly name: string;
  readonly status: 'PASS' | 'FAIL' | 'SKIP';
  readonly detail: string;
}

export interface CommitVerifyOptions {
  readonly repoRoot?: string | undefined;
  readonly envelopePath?: string | null | undefined;
  readonly mapPath?: string | null | undefined;
  readonly requireProof?: boolean | undefined;
  readonly allowOverride?: boolean | undefined;
}

export interface CommitVerifyResult {
  readonly ok: boolean;
  readonly commit: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly hasTrailers: boolean;
  readonly hasNote: boolean;
  readonly trailers: Partial<GitProofTrailerRecord>;
  readonly note: GitProofNotePayload | null;
  readonly receipt?: GitReceiptNotePayload | null | undefined;
  readonly filesChanged: string[];
  readonly diffLoc: number;
  readonly checks: CommitVerifyCheck[];
  readonly errors: string[];
}

export interface VerifyRangeResult {
  readonly ok: boolean;
  readonly repoRoot: string;
  readonly range: string;
  readonly commitsChecked: number;
  readonly provenCommits: number;
  readonly failedCommits: number;
  readonly mapGrounded: boolean | null;
  readonly mapError: string | null;
  readonly results: CommitVerifyResult[];
}

export interface GitHooksInstallOptions {
  readonly repoRoot?: string | undefined;
  readonly force?: boolean | undefined;
  readonly syncGitAttributes?: boolean | undefined;
  readonly fbwDir?: string | undefined;
}

export interface GitHooksInstallResult {
  readonly ok: boolean;
  readonly repoRoot: string;
  readonly hooksDir: string;
  readonly installed: string[];
  readonly skipped: string[];
  readonly gitAttributesUpdated: boolean;
}

export interface GitHooksStatusResult {
  readonly repoRoot: string;
  readonly hooksDir: string;
  readonly preCommitInstalled: boolean;
  readonly prePushInstalled: boolean;
  readonly gitAttributesManaged: boolean;
}

export interface GitHookRunResult {
  readonly ok: boolean;
  readonly hook: 'pre-commit' | 'pre-push';
  readonly repoRoot: string;
  readonly checks: CommitVerifyCheck[];
  readonly errors: string[];
  readonly warnings?: string[] | undefined;
}

export interface RemoteTowerStoreOptions {
  readonly remote?: string | undefined;
  readonly ref?: string | undefined;
  readonly maxRetries?: number | undefined;
  readonly transportRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
}
