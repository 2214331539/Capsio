// AutoBug control-plane persistence barrel: settings, ingestion, review workflow, and workers.

export {
  DEFAULT_BUG_SETTINGS,
  VALID_ISSUE_STATUSES,
  VALID_RUNNERS,
  VALID_SEVERITIES,
  getBugSettings,
  normalizeBugSettings,
  saveBugSettings,
} from './shared.mjs';

export { recordBugError, recordBugFeedback, recordServerError } from './ingest.mjs';

export {
  approveBug,
  batchUpdateBugs,
  bugOverviewCounts,
  cancelRepairRun,
  dispatchApprovedBugs,
  getBugDetail,
  getRepairRun,
  listBugs,
  listRepairRuns,
  setBugStatus,
} from './workflow.mjs';

export {
  appendRunLogs,
  authenticateWorker,
  claimNextRun,
  completeRun,
  createWorker,
  heartbeatWorker,
  listWorkers,
  revokeWorker,
  runAutoBugMaintenance,
  upsertSourceMap,
} from './workers.mjs';
