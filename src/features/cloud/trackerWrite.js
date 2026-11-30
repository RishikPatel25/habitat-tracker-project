import { mergeTrackerSnapshots } from './trackerSync.js';

function revisionFromResult(result, fallback) {
  const row = Array.isArray(result) ? result[0] : null;
  return Number.isSafeInteger(Number(row?.revision)) ? Number(row.revision) : fallback + 1;
}

function isRevisionConflict(error) {
  return /revision conflict/i.test(error?.message || '') || error?.code === '40001' || error?.status === 409;
}

/** Save a snapshot, merging with the latest server document after a revision conflict. */
export async function saveTrackerWithConflictRecovery(client, userId, snapshot, expectedRevision) {
  try {
    const result = await client.saveTracker(userId, snapshot, expectedRevision);
    return { snapshot, revision: revisionFromResult(result, expectedRevision), merged: false };
  } catch (error) {
    if (!isRevisionConflict(error)) throw error;
    const latest = await client.getTracker(userId);
    if (!latest) throw error;
    const latestRevision = Number(latest.revision) || 0;
    const merged = mergeTrackerSnapshots(snapshot, latest.data);
    const result = await client.saveTracker(userId, merged, latestRevision);
    return { snapshot: merged, revision: revisionFromResult(result, latestRevision), merged: true };
  }
}
