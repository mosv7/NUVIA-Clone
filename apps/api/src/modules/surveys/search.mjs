export const normalizeSurveyTitle = (title) => title.normalize('NFKC').toLocaleLowerCase();

export async function searchSurveyTitles(query, branchId, access, deps) {
  const needle = normalizeSurveyTitle(query);
  const literal = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const workspaceId = access.workspace._id;
  const pipeline = [
    {
      $match: {
        workspaceId,
        deletedAt: null,
        status: { $ne: 'archived' },
        $or: [{ searchTitle: { $regex: literal } }, { searchTitle: null }],
      },
    },
    { $sort: { updatedAt: -1, _id: 1 } },
  ];
  // One indexed existence check per predicate. Historical disabled distributions
  // still participate in branch authorization, just as they do for findSurvey.
  const lookupLink = (as, match) => ({
    $lookup: {
      from: deps.models.SurveyLink.collection.name,
      localField: '_id',
      foreignField: 'surveyId',
      pipeline: [{ $match: { workspaceId, ...match } }, { $limit: 1 }, { $project: { _id: 1 } }],
      as,
    },
  });
  if (access.branchIds) {
    pipeline.push(lookupLink('outside', { branchId: { $nin: access.branchIds } }), {
      $match: { 'outside.0': { $exists: false } },
    });
  }
  if (branchId || access.branchIds) {
    const visible = [{ 'distribution.0': { $exists: true } }];
    if (!branchId && access.role === 'manager')
      visible.push({
        draftBranchIds: { $type: 'array', $not: { $elemMatch: { $nin: access.branchIds } } },
      });
    pipeline.push(lookupLink('distribution', branchId ? { branchId } : {}), {
      $match: { $or: visible },
    });
  }
  pipeline.push({ $project: { title: 1, status: 1 } });
  const cursor = deps.models.Survey.aggregate(pipeline).cursor({ batchSize: 4 });
  const results = [];
  try {
    for await (const survey of cursor) {
      // Existing records acquire a searchTitle when edited. Normalize their
      // small projected titles here to preserve the same Unicode search behavior.
      if (normalizeSurveyTitle(survey.title).includes(needle)) results.push(survey);
      if (results.length === 4) break;
    }
  } finally {
    await cursor.close();
  }
  return results;
}
