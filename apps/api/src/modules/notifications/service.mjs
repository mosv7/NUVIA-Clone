import { randomUUID } from 'node:crypto';
import { encryptPayload } from '../mail/crypto.mjs';
import { transaction } from '../../shared/database/connection.mjs';
import { digest } from '../auth/sessions.mjs';
export function notificationWorkspaceScope(workspaceId, branchIds) {
  if (!branchIds) return { workspaceId };
  return {
    workspaceId,
    branchIds: { $not: { $elemMatch: { $nin: branchIds } } },
    $or: [{ kind: { $nin: ['reports', 'weekly'] } }, { 'branchIds.0': { $exists: true } }],
  };
}

async function enqueue(user, notifications, deps, session) {
  const id = randomUUID();
  await deps.models.MailOutbox.insertOne(
    {
      _id: id,
      userId: user._id,
      kind: 'notification',
      tokenDigest: digest(id),
      payload: encryptPayload(
        {
          notificationIds: notifications.map((note) => note._id),
          workspaceIds: [...new Set(notifications.map((note) => note.workspaceId).filter(Boolean))],
        },
        deps.config.mailKey,
      ),
      expiresAt: new Date(deps.now().getTime() + 7 * 86400000),
      status: 'pending',
      attempts: 0,
      createdAt: deps.now(),
      nextAttemptAt: deps.now(),
    },
    { session },
  );
  await deps.models.Notification.updateMany(
    { _id: { $in: notifications.map((n) => n._id) }, userId: user._id },
    { $set: { emailedAt: deps.now() } },
    { session },
  );
}

export async function notificationMail(user, queued, deps) {
  const subject = user.locale === 'ar' ? 'تحديثات NUVIA' : 'NUVIA updates';
  if (!Array.isArray(queued.notificationIds)) {
    // Older jobs have only pre-rendered text and cannot establish its current branch scope.
    if (!queued.essential) return null;
    return {
      subject,
      text: `${user.locale === 'ar' ? 'راجع تحديثات أمان حسابك.' : 'Review your account security updates.'}\n${deps.config.appOrigin}/#/settings-security`,
    };
  }
  const scope = [{ workspaceId: null }];
  if (queued.workspaceIds?.length) {
    const [owned, memberships] = await Promise.all([
      deps.models.Workspace.find({ _id: { $in: queued.workspaceIds }, ownerUserId: user._id })
        .select('_id')
        .lean(),
      deps.models.Membership.find({
        workspaceId: { $in: queued.workspaceIds },
        userId: user._id,
        revokedAt: null,
      })
        .select('workspaceId branchIds')
        .lean(),
    ]);
    if (owned.length) scope.push({ workspaceId: { $in: owned.map((w) => w._id) } });
    for (const member of memberships)
      scope.push(notificationWorkspaceScope(member.workspaceId, member.branchIds || []));
  }
  const notes = await deps.models.Notification.find({
    _id: { $in: queued.notificationIds },
    userId: user._id,
    $or: scope,
    ...(user.notificationPreferences?.email === false ? { kind: 'security' } : {}),
  })
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  if (!notes.length) return null;
  return {
    subject,
    text: notes
      .map((n) => `${n.title}\n${n.body}\n${deps.config.appOrigin}/#${n.path}`)
      .join('\n\n'),
  };
}
export async function emitUserNotification(
  userId,
  { type = 'security', title, body, path = '/settings-security' },
  deps,
) {
  const user = await deps.models.User.findOne({ _id: userId, verifiedAt: { $ne: null } }).lean();
  if (!user) return;
  const prefs = user.notificationPreferences || {};
  if (
    type !== 'security' &&
    (prefs[type] === false || (prefs.inapp === false && prefs.email === false))
  )
    return;
  const note = {
    _id: randomUUID(),
    userId,
    title,
    body,
    path,
    kind: type,
    inapp: type === 'security' || prefs.inapp !== false,
    createdAt: deps.now(),
    readAt: null,
    emailedAt: null,
  };
  await transaction(deps, async (session) => {
    await deps.models.Notification.insertOne(note, { session });
    if (
      type === 'security' ||
      (prefs.email !== false && user.notificationDelivery === 'Immediately')
    )
      await enqueue(user, [note], deps, session);
  });
}
export async function emitWorkspaceNotification(
  workspaceId,
  { type = 'feedback', title, body, path = '/notifications', branchId, branchIds },
  deps,
) {
  const workspace = await deps.models.Workspace.findById(workspaceId).lean();
  if (!workspace) return;
  const members =
    (Array.isArray(branchIds) && !branchIds.length) ||
    (['reports', 'weekly'].includes(type) && !Array.isArray(branchIds) && !branchId)
      ? []
      : await deps.models.Membership.find({
          workspaceId,
          revokedAt: null,
          ...(branchIds?.length
            ? { branchIds: { $all: branchIds } }
            : branchId
              ? { branchIds: branchId }
              : {}),
        }).lean();
  const users = await deps.models.User.find({
    _id: { $in: [...new Set([workspace.ownerUserId, ...members.map((m) => m.userId)])] },
    verifiedAt: { $ne: null },
  }).lean();
  for (const user of users) {
    const prefs = user.notificationPreferences || {};
    if (
      type !== 'security' &&
      (prefs[type] === false || (prefs.inapp === false && prefs.email === false))
    )
      continue;
    const note = {
      _id: randomUUID(),
      userId: user._id,
      workspaceId,
      ...(branchIds?.length ? { branchIds } : branchId ? { branchIds: [branchId] } : {}),
      title,
      body,
      path: (() => {
        const [pathname, query] = path.split('?');
        const params = new URLSearchParams(query);
        params.set('workspace', workspaceId);
        return pathname + '?' + params;
      })(),
      kind: type,
      inapp: type === 'security' || prefs.inapp !== false,
      createdAt: deps.now(),
      readAt: null,
      emailedAt: null,
    };
    await transaction(deps, async (session) => {
      await deps.models.Notification.insertOne(note, { session });
      if (
        type === 'security' ||
        (prefs.email !== false && (user.notificationDelivery === 'Immediately' || type === 'low'))
      )
        await enqueue(user, [note], deps, session);
    });
  }
}
export async function scheduleNotificationDigests(deps) {
  const users = await deps.models.User.find({
    'notificationPreferences.email': { $ne: false },
    verifiedAt: { $ne: null },
    notificationDelivery: { $ne: 'Immediately' },
  })
    .select('preferences.zone notificationDelivery notificationLastDigestAt')
    .sort({ notificationDigestCheckedAt: 1, _id: 1 })
    .limit(1000)
    .lean();
  if (users.length === 1000) {
    await deps.models.User.updateMany(
      { _id: { $in: users.map((user) => user._id) } },
      { $set: { notificationDigestCheckedAt: deps.now() } },
    );
  }
  const now = deps.now();
  const localTimes = new Map();
  for (const user of users) {
    const zone = user.preferences?.zone || 'UTC';
    if (!localTimes.has(zone)) {
      try {
        localTimes.set(
          zone,
          new Intl.DateTimeFormat('en', {
            timeZone: zone,
            hour: 'numeric',
            hourCycle: 'h23',
            weekday: 'short',
          }).formatToParts(now),
        );
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        localTimes.set(zone, null);
      }
    }
    const parts = localTimes.get(zone);
    if (!parts || Number(parts.find((p) => p.type === 'hour').value) !== 9) continue;
    const weekly = user.notificationDelivery === 'Weekly digest';
    if (weekly && parts.find((p) => p.type === 'weekday').value !== 'Mon') continue;
    if (
      user.notificationLastDigestAt &&
      now - user.notificationLastDigestAt < (weekly ? 6 : 0.8) * 86400000
    )
      continue;
    await transaction(deps, async (session) => {
      const claimed = await deps.models.User.updateOne(
        { _id: user._id, notificationLastDigestAt: user.notificationLastDigestAt || null },
        { $set: { notificationLastDigestAt: now } },
        { session },
      );
      if (!claimed.modifiedCount) return;
      const notes = await deps.models.Notification.find(
        { userId: user._id, emailedAt: null },
        null,
        { session },
      )
        .sort({ createdAt: 1 })
        .limit(100)
        .lean();
      if (notes.length) await enqueue(user, notes, deps, session);
    });
  }
}
