// §68. Only the signed pool can supply allocation IDs. Never serialize vault records
// or forwarding metadata into the optional heartbeat headers.
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isId = value => typeof value === 'string' && uuid.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 65535;
const exact = (obj, fields) => obj !== null && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).length === fields.length && fields.every(key => Object.hasOwn(obj, key));
const reviewStates = new Set(['pending', 'declined', 'applied', 'partial', 'blocked']);

// Scope is obtained from authenticated control-plane reads, never from an IPC argument.
// Keep the stable identity and the device separate: a new login may issue a new device ID.
export function bindingOwner({ customerId, identityId } = {}) {
  return isId(customerId) && isId(identityId) ? customerId + ':' + identityId : null;
}

export function bindingRevisionNumber(revision) {
  if (typeof revision !== 'string' || !/^binding-[1-9][0-9]{0,15}$/.test(revision)) return null;
  const number = Number(revision.slice(8));
  return Number.isSafeInteger(number) ? number : null;
}

export function isAppliedPool(status, meta, deviceId, now) {
  return !!meta && !meta.stopped && isId(deviceId) && deviceId === meta.deviceId
    && status?.configRevision === meta.configRevision && !!meta.configRevision
    && status.bindingRevision === meta.bindingRevision && bindingRevisionNumber(meta.bindingRevision) !== null
    && Date.parse(meta.expiresAt) > now;
}

export function primaryAllocations(status) {
  if (!Array.isArray(status?.exits) || status.exits.length < 2 || status.exits.length > 16) return null;
  const all = new Set();
  const primaries = new Map();
  let defaultAllocationId = null;
  for (const exit of status.exits) {
    if (!isId(exit?.allocationId) || all.has(exit.allocationId)
        || !['primary', 'standby'].includes(exit.role) || typeof exit.isDefault !== 'boolean') return null;
    all.add(exit.allocationId);
    if (exit.isDefault) {
      if (exit.role !== 'primary' || defaultAllocationId) return null;
      defaultAllocationId = exit.allocationId;
    }
    if (exit.role === 'primary') primaries.set(exit.allocationId, exit);
  }
  return defaultAllocationId ? { primaries, defaultAllocationId } : null;
}

export function makeBindingReport({ pool, meta, accounts, pinned, receipt }) {
  const counts = new Map(Array.from(pool.primaries.keys(), allocationId =>
    [allocationId, { allocationId, apps: new Set(), bindingCount: 0, pinnedCount: 0 }]));
  const seen = new Set();
  for (const account of accounts) {
    const pair = account.appId + ':' + account.id;
    if (seen.has(pair)) return null;
    seen.add(pair);
    const row = counts.get(account.boundAllocationId);
    if (!row) continue;
    row.apps.add(account.appId);
    row.bindingCount++;
    if (pinned(account)) row.pinnedCount++;
  }
  const report = {
    v: 1, requestId: meta.requestId, bindingRevision: bindingRevisionNumber(meta.bindingRevision),
    defaultAllocationId: pool.defaultAllocationId,
    allocations: Array.from(counts.values(), ({ allocationId, apps, bindingCount, pinnedCount }) =>
      ({ allocationId, appCount: apps.size, bindingCount, pinnedCount })),
  };
  if (receipt) report.review = { operationId: receipt.operationId, state: receipt.state, movedCount: receipt.movedCount };
  return encodeBindingReport(report) ? report : null;
}

export function matchingReview(review, pool, meta) {
  if (!review || review.bindingRevision !== bindingRevisionNumber(meta.bindingRevision)
      || review.toAllocationId !== pool.defaultAllocationId || !pool.primaries.has(review.fromAllocationId)) return false;
  const { v, operationId, bindingRevision, fromAllocationId, toAllocationId } = review;
  return !!parseBindingReview(JSON.stringify({ v, operationId, bindingRevision, fromAllocationId, toAllocationId }));
}

export function encodeBindingReport(report) {
  try {
    if (!report || report.v !== 1 || typeof report.requestId !== 'string' || !report.requestId.startsWith('req_')
        || !isId(report.requestId.slice(4)) || !Number.isSafeInteger(report.bindingRevision) || report.bindingRevision < 1
        || !isId(report.defaultAllocationId) || !Array.isArray(report.allocations)
        || report.allocations.length < 1 || report.allocations.length > 16) return null;
    const seen = new Set();
    const allocations = [];
    for (const { allocationId, appCount, bindingCount, pinnedCount } of report.allocations) {
      if (!isId(allocationId) || seen.has(allocationId) || !count(appCount) || !count(bindingCount)
          || !count(pinnedCount) || appCount > bindingCount || pinnedCount > bindingCount) return null;
      seen.add(allocationId);
      allocations.push({ allocationId, appCount, bindingCount, pinnedCount });
    }
    if (!seen.has(report.defaultAllocationId)) return null;
    const body = { v: 1, requestId: report.requestId, bindingRevision: report.bindingRevision,
      defaultAllocationId: report.defaultAllocationId, allocations };
    if (report.review !== undefined) {
      const { operationId, state, movedCount } = report.review;
      if (!isId(operationId) || !reviewStates.has(state) || !count(movedCount)
          || (['pending', 'declined', 'blocked'].includes(state) && movedCount !== 0)) return null;
      body.review = { operationId, state, movedCount };
    }
    const json = JSON.stringify(body);
    return json.length <= 4096 ? json : null;
  } catch { return null; }
}

export function parseBindingReview(raw) {
  // A flat object of scalar identifiers and numbers. Forbid repeated keys,
  // coalesced headers, escaped key aliases and non-ASCII content.
  if (typeof raw !== 'string' || raw.length > 512 || /[^\x20-\x7e]|\\/.test(raw)
      || raw.split(':').length !== 6) return null;
  try {
    const obj = JSON.parse(raw);
    if (!exact(obj, ['v', 'operationId', 'bindingRevision', 'fromAllocationId', 'toAllocationId'])
        || obj.v !== 1 || !isId(obj.operationId) || !isId(obj.fromAllocationId) || !isId(obj.toAllocationId)
        || obj.fromAllocationId === obj.toAllocationId || !Number.isSafeInteger(obj.bindingRevision)
        || obj.bindingRevision < 1) return null;
    return Object.freeze(obj);
  } catch { return null; }
}

export function validBindingDecision(value) {
  if (!isId(value?.operationId) || !Array.isArray(value.items) || value.items.length > 65535) return false;
  if (value.decision === 'decline') return value.items.length === 0;
  if (value.decision !== 'apply' || !value.items.length) return false;
  const seen = new Set();
  for (const item of value.items) {
    if (!exact(item, ['appId', 'accountId']) || typeof item.appId !== 'string' || typeof item.accountId !== 'string'
        || !/^[a-z][a-z0-9_-]{0,63}$/.test(item.appId) || !/^[a-z][a-z0-9_-]{0,31}$/.test(item.accountId)) return false;
    const pair = item.appId + ':' + item.accountId;
    if (seen.has(pair)) return false;
    seen.add(pair);
  }
  return true;
}
