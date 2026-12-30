export {
  compileAirspaceFile,
  compileAirspaceMission,
  computePreProofAirspaceIrHash,
  parseAirspaceSource,
} from './airspace.ts';
export {
  exportAirspaceSmtLib2,
  exportAirspaceTlaPlus,
  proveAirspace,
  validateCompiledAirspaceIr,
  verifyAirspaceIrHash,
  verifyAirspaceProofHash,
} from './airspace-prover.ts';
export { runAirspaceMission } from './airspace-runtime.ts';
export { checkFlight, unifyEnvelopes } from './checker.ts';
export { FbwError, formatDiagnostics, makeDiagnostic } from './errors.ts';
export { expandFlight } from './expander.ts';
export { exportSmtLib2, exportTlaPlus } from './exporters.ts';
export {
  attestCommit,
  canonicalizeReceiptForSigning,
  checkExcludedRepoPath,
  computeCmdSha256,
  DEFAULT_ALLOWED_SIGNERS_PATH,
  DEFAULT_GATES_CONFIG_PATH,
  FBW_NOTES_REF,
  FBW_SSHSIG_NAMESPACE,
  fetchNotesFromRemote,
  formatFbwTrailers,
  formatReceiptTrailers,
  getGitHooksStatus,
  installGitHooks,
  loadGatesConfig,
  parseFbwTrailers,
  parsePrePushStdinCommits,
  readCommitProofNote,
  readCommitReceiptNote,
  runPreCommitGuard,
  runPrePushGuard,
  selectMatchingGates,
  signReceiptPayload,
  syncGitAttributes,
  syncNotesWithRemote,
  uninstallGitHooks,
  DEFAULT_FBW_DIR,
  LEGACY_FBW_DIR,
  resolveEffectiveFbwDir,
  validateSafeFbwDir,
  verifyCommit,
  verifyCommitRange,
  verifyReceiptSignature,
  writeCommitProofNote,
  writeCommitReceiptNote,
} from './git-native.ts';
export {
  globsMayOverlap,
  globCoversGlob,
  isEmptyOrDotPath,
  isUnsafeRepoPath,
  listRepoFiles,
  matchGlob,
  normalizePosix,
} from './globs.ts';
export { AGENT_PRESETS, defaultColdAgentFor, initRepository, isAgentPreset } from './init.ts';
export {
  compileFlightFile,
  compileToIr,
  computeIrHash,
  computePreProofIrHash,
  validateCompiledIr,
  verifyIrHash,
} from './ir.ts';
export { tokenize } from './lexer.ts';
export { loadProgramFile, MAX_IMPORT_DEPTH } from './loader.ts';
export {
  applyMapSyncToFile,
  checkMap,
  classifyFilesToZones,
  computeMapHash,
  computeMapSyncReport,
  extractAndResolveRepoImports,
  extractRelativeImports,
  groundMapToRepo,
  isSupportedCodeFile,
  readGoModulePath,
  verifyCompiledMap,
} from './map.ts';
export { parseSource } from './parser.ts';
export {
  buildFlightModel,
  computeBarMaxAttempts,
  computeProofHash,
  computeVotePassingSubsets,
  evaluateAirspaceSafety,
  proveFlight,
  verifyProofHash,
} from './prover.ts';
export { FlightRecorder, readFlightLog } from './recorder.ts';
export { runFlight } from './runtime.ts';
export { expandTemplatesAndWaves, instantiateMaps, sanitizeQualifiedName } from './templates.ts';
export {
  ControlTower,
  deriveFlightZonesFromMap,
  getCurrentHostId,
  GitNativeTowerStore,
  buildGitSshMuxEnv,
  GitRemoteCasTowerStore,
  HttpTowerClient,
  isBlanketTopLevelZone,
  resolveCanonicalRepoRoot,
  resolveEffectiveTowerRemote,
  scanTowerFleet,
  startTowerServer,
  validateGitRefName,
  validateGitRemoteName,
  validateLaneId,
  WorktreeLaneRegistry,
  zoneCoversPath,
} from './tower.ts';
export { renderTrace } from './trace.ts';
export { FBW_MINOR_VERSION, FBW_VERSION } from './types.ts';
export type * from './types.ts';
