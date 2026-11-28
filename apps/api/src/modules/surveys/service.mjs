import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { ApiError } from '../../middleware/errors.mjs';
import { transaction } from '../../shared/database/connection.mjs';
import { assertBranches, requireWrite } from '../team/access.mjs';
import { validateAnswers } from './validation.mjs';
import { normalizeSurveyTitle } from './search.mjs';
import { queueResponseJobs } from '../analysis/service.mjs';
import { emitWorkspaceNotification } from '../notifications/service.mjs';

function surveyVisible(survey, links, access) {
  if (!access.branchIds) return true;
  if (links.length) return links.every((link) => access.branchIds.includes(link.branchId));
  return (
    access.role !== 'viewer' &&
    Boolean(survey.draftBranchIds?.every((id) => access.branchIds.includes(id)))
  );
}

function surveyDto(s, links, counts, origin) {
  return {
    id: s._id,
    title: s.title,
    description: s.description,
    locale: s.locale,
    anonymous: s.anonymous !== false,
    enabledLanguages: s.enabledLanguages?.length ? s.enabledLanguages : ['en', 'ar'],
    questions: s.questions,
    revision: s.revision,
    status: s.status,
    responseCount: counts?.total ?? 0,
    responsesByChannel: { qr: counts?.qr ?? 0, link: counts?.link ?? 0 },
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    links: links.map((l) => ({
      id: l._id,
      branchId: l.branchId,
      revision: l.revision,
      enabled: l.enabled,
      token: l.token,
      url: `${origin}/#/s/${l.token}`,
    })),
  };
}

async function surveyViews(surveys, access, deps) {
  if (!surveys.length) return [];
  const workspaceId = access.workspace._id;
  const links = await deps.models.SurveyLink.find({
    workspaceId,
    surveyId: { $in: surveys.map((s) => s._id) },
  })
    .select('surveyId branchId revision enabled token')
    .sort({ createdAt: -1 })
    .lean();
  const bySurvey = new Map();
  for (const link of links) {
    if (!bySurvey.has(link.surveyId)) bySurvey.set(link.surveyId, []);
    bySurvey.get(link.surveyId).push(link);
  }
  // Historical disabled distributions participate in authorization alongside live links.
  const visible = surveys.filter((survey) =>
    surveyVisible(survey, bySurvey.get(survey._id) || [], access),
  );
  if (!visible.length) return [];
  const counts = await deps.models.Response.aggregate([
    {
      $match: {
        workspaceId,
        surveyId: { $in: visible.map((s) => s._id) },
        ...(access.branchIds ? { branchId: { $in: access.branchIds } } : {}),
      },
    },
    {
      $group: {
        _id: '$surveyId',
        total: { $sum: 1 },
        qr: { $sum: { $cond: [{ $eq: ['$sourceChannel', 'qr'] }, 1, 0] } },
        link: { $sum: { $cond: [{ $eq: ['$sourceChannel', 'link'] }, 1, 0] } },
      },
    },
  ]);
  const countBySurvey = new Map(counts.map((row) => [row._id, row]));
  return visible.map((survey) =>
    surveyDto(
      survey,
      bySurvey.get(survey._id) || [],
      countBySurvey.get(survey._id),
      deps.config.appOrigin,
    ),
  );
}

export async function surveyView(s, access, deps) {
  const [view] = await surveyViews([s], access, deps);
  if (!view) throw new ApiError(404, 'NOT_FOUND');
  return view;
}
export async function findSurvey(id, access, deps, session) {
  const survey = await deps.models.Survey.findOne(
    { _id: id, workspaceId: access.workspace._id, deletedAt: null },
    null,
    { session },
  ).lean();
  if (!survey) throw new ApiError(404, 'NOT_FOUND');
  if (access.branchIds) {
    // A branch manager may only modify surveys whose complete distribution is authorized.
    const links = await deps.models.SurveyLink.find(
      { workspaceId: access.workspace._id, surveyId: id },
      'branchId',
      { session },
    ).lean();
    if (!surveyVisible(survey, links, access)) throw new ApiError(404, 'NOT_FOUND');
  }
  return survey;
}
export async function listSurveys(access, deps) {
  const cursor = deps.models.Survey.find({
    workspaceId: access.workspace._id,
    deletedAt: null,
    status: { $ne: 'archived' },
  })
    .sort({ updatedAt: -1 })
    .lean()
    .cursor({ batchSize: 200 });
  const result = [];
  let batch = [];
  try {
    for await (const survey of cursor) {
      batch.push(survey);
      if (batch.length === 200) {
        result.push(...(await surveyViews(batch, access, deps)));
        batch = [];
      }
    }
    result.push(...(await surveyViews(batch, access, deps)));
  } finally {
    await cursor.close();
  }
  return result;
}
export async function createSurvey(input, access, deps) {
  requireWrite(access);
  const s = await deps.models.Survey.insertOne({
    _id: randomUUID(),
    workspaceId: access.workspace._id,
    draftBranchIds: access.branchIds,
    ...input,
    searchTitle: normalizeSurveyTitle(input.title),
    status: 'draft',
    revision: 1,
    version: 1,
    createdAt: deps.now(),
    updatedAt: deps.now(),
  });
  return surveyView(s, access, deps);
}
export async function editSurvey(id, input, access, deps) {
  requireWrite(access);
  const current = await findSurvey(id, access, deps);
  if (input.revision && input.revision !== current.revision)
    throw new ApiError(409, 'SURVEY_CHANGED');
  const { revision: ignored, ...fields } = input;
  void ignored;
  const updated = await deps.models.Survey.findOneAndUpdate(
    { _id: id, version: current.version },
    {
      $set: {
        ...fields,
        searchTitle: normalizeSurveyTitle(fields.title ?? current.title),
        updatedAt: deps.now(),
      },
      $inc: { revision: 1, version: 1 },
    },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) throw new ApiError(409, 'SURVEY_CHANGED');
  return surveyView(updated, access, deps);
}
export async function publishSurvey(id, branchIds, access, deps) {
  requireWrite(access);
  await transaction(deps, async (session) => {
    await assertBranches(access, branchIds, deps, { session });
    // Coordinate publication with branch lifecycle mutations in the same workspace.
    await deps.models.Workspace.updateOne(
      { _id: access.workspace._id },
      { $inc: { version: 1 } },
      { session },
    );
    const s = await findSurvey(id, access, deps, session);
    await deps.models.Survey.updateOne(
      { _id: id },
      { $set: { status: 'published', updatedAt: deps.now() }, $inc: { version: 1 } },
      { session },
    );
    await deps.models.SurveyRevision.updateOne(
      { surveyId: id, revision: s.revision },
      {
        $setOnInsert: {
          _id: randomUUID(),
          workspaceId: s.workspaceId,
          surveyId: id,
          revision: s.revision,
          title: s.title,
          description: s.description,
          locale: s.locale,
          anonymous: s.anonymous !== false,
          enabledLanguages: s.enabledLanguages?.length ? s.enabledLanguages : ['en', 'ar'],
          questions: s.questions,
          createdAt: deps.now(),
        },
      },
      { upsert: true, session },
    );
    // Re-publishing replaces links for the chosen branches, preserving disabled links and all old evidence.
    await deps.models.SurveyLink.updateMany(
      { surveyId: id, branchId: { $in: branchIds }, enabled: true },
      { $set: { enabled: false }, $inc: { version: 1 } },
      { session },
    );
    for (const branchId of branchIds)
      await deps.models.SurveyLink.insertOne(
        {
          _id: randomUUID(),
          workspaceId: s.workspaceId,
          surveyId: id,
          branchId,
          revision: s.revision,
          token: randomBytes(32).toString('hex'),
          enabled: true,
          version: 1,
          createdAt: deps.now(),
        },
        { session },
      );
  });
  return surveyView(await findSurvey(id, access, deps), access, deps);
}
export async function closeSurvey(id, access, deps) {
  requireWrite(access);
  await transaction(deps, async (session) => {
    await findSurvey(id, access, deps, session);
    await deps.models.Survey.updateOne(
      { _id: id },
      { $set: { status: 'closed', updatedAt: deps.now() }, $inc: { version: 1 } },
      { session },
    );
    await deps.models.SurveyLink.updateMany(
      { surveyId: id },
      { $set: { enabled: false }, $inc: { version: 1 } },
      { session },
    );
  });
  return surveyView(await findSurvey(id, access, deps), access, deps);
}
export async function manageSurvey(id, action, access, deps) {
  requireWrite(access);
  const survey = await findSurvey(id, access, deps);
  if (action === 'duplicate')
    return createSurvey(
      {
        title: survey.title.slice(0, 110) + ' — Copy',
        description: survey.description,
        locale: survey.locale,
        anonymous: survey.anonymous !== false,
        enabledLanguages: survey.enabledLanguages?.length ? survey.enabledLanguages : ['en', 'ar'],
        questions: survey.questions.map((q) => ({ ...q, id: randomUUID() })),
      },
      access,
      deps,
    );
  if (action === 'resume') {
    if (survey.status !== 'paused') throw new ApiError(409, 'SURVEY_NOT_PAUSED');
    const links = await deps.models.SurveyLink.find({
      surveyId: id,
      workspaceId: access.workspace._id,
    }).lean();
    const candidates = [...new Set(links.map((l) => l.branchId))];
    const branches = await deps.models.Branch.find({
      _id: { $in: candidates },
      workspaceId: access.workspace._id,
      archivedAt: null,
    }).lean();
    if (!branches.length) throw new ApiError(409, 'ACTIVE_BRANCH_REQUIRED');
    return publishSurvey(
      id,
      branches.map((b) => b._id),
      access,
      deps,
    );
  }
  if (action === 'pause' && survey.status !== 'published')
    throw new ApiError(409, 'SURVEY_NOT_LIVE');
  if (!['pause', 'archive', 'delete'].includes(action)) throw new ApiError(422, 'INVALID_ACTION');
  await transaction(deps, async (session) => {
    await findSurvey(id, access, deps, session);
    await deps.models.Survey.updateOne(
      { _id: id, workspaceId: access.workspace._id },
      {
        $set: {
          status: action === 'pause' ? 'paused' : 'archived',
          ...(action === 'delete' ? { deletedAt: deps.now() } : {}),
          updatedAt: deps.now(),
        },
        $inc: { version: 1 },
      },
      { session },
    );
    await deps.models.SurveyLink.updateMany(
      { surveyId: id, workspaceId: access.workspace._id },
      { $set: { enabled: false }, $inc: { version: 1 } },
      { session },
    );
  });
  return action === 'delete' ? null : surveyView(await findSurvey(id, access, deps), access, deps);
}
export async function publicSurvey(token, deps, session) {
  const link = await deps.models.SurveyLink.findOne({ token, enabled: true }, null, {
    session,
  }).lean();
  if (!link) throw new ApiError(404, 'NOT_FOUND');
  const branch = await deps.models.Branch.findOne(
    { _id: link.branchId, workspaceId: link.workspaceId, archivedAt: null },
    null,
    { session },
  ).lean();
  const business = await deps.models.Workspace.findOne({ _id: link.workspaceId }, null, {
    session,
  }).lean();
  const revision = await deps.models.SurveyRevision.findOne(
    { surveyId: link.surveyId, revision: link.revision },
    null,
    { session },
  ).lean();
  if (!branch || !business || !revision) throw new ApiError(404, 'NOT_FOUND');
  return { link, branch, business, revision };
}
export const safePublicSurvey = ({ link, branch, business, revision: r }) => ({
  survey: {
    id: link.surveyId,
    title: r.title,
    description: r.description,
    locale: r.locale,
    anonymous: r.anonymous !== false,
    enabledLanguages: r.enabledLanguages?.length ? r.enabledLanguages : ['en', 'ar'],
    questions: r.questions,
    revision: r.revision,
    status: 'published',
  },
  branch: { id: branch._id, name: branch.name },
  business: { name: business.name },
});
export async function submitResponse(token, input, deps) {
  const payloadDigest = createHash('sha256')
    .update(
      JSON.stringify({
        answers: input.answers,
        locale: input.locale,
        ...(input.respondent ? { respondent: input.respondent } : {}),
      }),
    )
    .digest('hex');
  try {
    const accepted = await transaction(deps, async (session) => {
      const { link, branch, revision } = await publicSurvey(token, deps, session);
      if (revision.anonymous !== false && input.respondent !== undefined)
        throw new ApiError(422, 'ANONYMOUS_SURVEY_CONTACT_REJECTED');
      if (revision.enabledLanguages?.length && !revision.enabledLanguages.includes(input.locale))
        throw new ApiError(422, 'SURVEY_LANGUAGE_NOT_ENABLED');
      const previous = await deps.models.Response.findOne(
        { linkId: link._id, idempotencyKey: input.idempotencyKey },
        null,
        { session },
      ).lean();
      if (previous) {
        if (previous.payloadDigest !== payloadDigest)
          throw new ApiError(409, 'IDEMPOTENCY_CONFLICT');
        return { id: previous._id, createdAt: previous.createdAt, status: 'received' };
      }
      const answers = validateAnswers(revision.questions, input.answers);
      // Locks the distribution while accepting so a concurrent close cannot commit a response after closure.
      await deps.models.SurveyLink.updateOne(
        { _id: link._id, enabled: true },
        { $inc: { version: 1 } },
        { session },
      );
      const answerMap = new Map(answers.map((a) => [a.questionId, a.value]));
      const text = revision.questions
        .filter((q) => ['short_text', 'long_text'].includes(q.type))
        .map((q) => answerMap.get(q.id))
        .filter(Boolean)
        .join('\n');
      const segments = Object.fromEntries(
        revision.questions
          .filter((q) => q.segment && answerMap.has(q.id))
          .map((q) => [q.id, answerMap.get(q.id)]),
      );
      const response = {
        _id: randomUUID(),
        workspaceId: link.workspaceId,
        surveyId: link.surveyId,
        linkId: link._id,
        branchId: link.branchId,
        branchName: branch.name,
        surveyTitle: revision.title,
        revision: link.revision,
        questions: revision.questions,
        answers,
        ...(revision.anonymous === false && input.respondent
          ? { respondent: input.respondent }
          : {}),
        text,
        segments,
        language: 'unknown',
        submittedLocale: input.locale,
        sourceChannel: input.sourceChannel || 'unknown',
        consentAt: deps.now(),
        createdAt: deps.now(),
        idempotencyKey: input.idempotencyKey,
        payloadDigest,
        analysisStatus: 'waiting_for_model',
        analysis: null,
      };
      await deps.models.Response.insertOne(response, { session });
      await queueResponseJobs(response, deps, session);
      if (input.startId)
        await deps.models.SurveyStart.updateOne(
          { linkId: link._id, startId: input.startId, completedAt: null },
          { $set: { completedAt: deps.now(), responseId: response._id } },
          { session },
        );
      return {
        id: response._id,
        createdAt: response.createdAt,
        status: 'received',
        notification: {
          workspaceId: link.workspaceId,
          branchId: link.branchId,
          lowRating: revision.questions.some(
            (q) =>
              q.type === 'rating' &&
              answerMap.has(q.id) &&
              (Number(answerMap.get(q.id)) * 5) / (q.ratingMax || 5) <= 2,
          ),
        },
      };
    });
    if (accepted.notification) {
      const { workspaceId, branchId } = accepted.notification;
      await emitWorkspaceNotification(
        workspaceId,
        {
          type: 'feedback',
          title: 'New customer feedback',
          body: 'A new survey response is ready to review.',
          path: '/feedback-details?id=' + accepted.id,
          branchId,
        },
        deps,
      ).catch(() => console.warn('Feedback notification could not be queued'));
      if (accepted.notification.lowRating)
        await emitWorkspaceNotification(
          workspaceId,
          {
            type: 'low',
            title: 'Low-rating feedback',
            body: 'A customer rating is at or below two stars on the five-point scale.',
            path: '/feedback-details?id=' + accepted.id,
            branchId,
          },
          deps,
        ).catch(() => console.warn('Low-rating notification could not be queued'));
      delete accepted.notification;
    }
    return accepted;
  } catch (error) {
    if (error.code !== 11000) throw error;
    const link = await deps.models.SurveyLink.findOne({ token }).lean();
    const previous =
      link &&
      (await deps.models.Response.findOne({
        linkId: link._id,
        idempotencyKey: input.idempotencyKey,
      }).lean());
    if (!previous || previous.payloadDigest !== payloadDigest)
      throw new ApiError(409, 'IDEMPOTENCY_CONFLICT');
    return { id: previous._id, createdAt: previous.createdAt, status: 'received' };
  }
}
export async function startSurvey(token, { startId, channel }, deps) {
  const { link } = await publicSurvey(token, deps);
  try {
    await deps.models.SurveyStart.updateOne(
      { linkId: link._id, startId },
      {
        $setOnInsert: {
          _id: randomUUID(),
          workspaceId: link.workspaceId,
          surveyId: link.surveyId,
          branchId: link.branchId,
          revision: link.revision,
          channel,
          createdAt: deps.now(),
          completedAt: null,
        },
      },
      { upsert: true },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  return { status: 'started' };
}

const sectors = {
  restaurants: {
    en: ['Restaurant visit', 'How was your meal?', 'What could improve about food or service?'],
    ar: ['تقييم المطعم', 'كيف كانت وجبتك؟', 'ما الذي يمكن تحسينه في الطعام أو الخدمة؟'],
  },
  retail: {
    en: [
      'Shopping experience',
      'How was your shopping experience?',
      'What could improve about products or checkout?',
    ],
    ar: ['تجربة التسوق', 'كيف كانت تجربة التسوق؟', 'ما الذي يمكن تحسينه في المنتجات أو الدفع؟'],
  },
  services: {
    en: [
      'Service experience',
      'How was the service?',
      'What could improve about your appointment or service?',
    ],
    ar: ['تقييم الخدمة', 'كيف كانت الخدمة؟', 'ما الذي يمكن تحسينه في الموعد أو الخدمة؟'],
  },
};
export const surveyTemplates = Object.entries(sectors).flatMap(([sector, content]) =>
  ['en', 'ar'].map((locale) => ({
    id: `${sector}-${locale}`,
    sector,
    title: content[locale][0],
    description: '',
    locale,
    questions: [
      {
        id: 'c89513f4-bb79-4ba4-86e4-0ae684eab680',
        type: 'rating',
        required: true,
        label: content[locale][1],
      },
      {
        id: '49d73741-2a8f-44cb-b068-5734bf314b7a',
        type: 'long_text',
        required: false,
        label: content[locale][2],
      },
      {
        id: 'bb1d1397-054e-492f-b50a-632c425cfac8',
        type: 'single_choice',
        required: false,
        segment: true,
        label: locale === 'ar' ? 'نوع الخدمة' : 'Service type',
        options: locale === 'ar' ? ['داخل الفرع', 'توصيل'] : ['Dine in', 'Delivery'],
      },
    ],
  })),
);
