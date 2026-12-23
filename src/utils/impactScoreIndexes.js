/**
 * Indexes that serve the impact score orders of the project event list.
 * Ties are ordered by ascending group ID in both score directions.
 */
const IMPACT_SCORE_INDEXES = {
  BY_IMPACT_SCORE_DESC: {
    name: 'impactScoreDescAndId',
    key: {
      'impactScore.score': -1,
      _id: 1,
    },
  },
  BY_IMPACT_SCORE_ASC: {
    name: 'impactScoreAscAndId',
    key: {
      'impactScore.score': 1,
      _id: 1,
    },
  },
};

/**
 * Sort orders that list one row per event group by impact score.
 */
const IMPACT_SCORE_SORTS = new Set([
  'BY_IMPACT_SCORE_DESC',
  'BY_IMPACT_SCORE_ASC',
]);

/**
 * Creates both score indexes on the events collection of a new project.
 *
 * @param {Collection} collection - events:<projectId> of the new project
 * @returns {Promise<string[]>} Names of the created indexes
 */
async function createImpactScoreIndexes(collection) {
  return collection.createIndexes(Object.values(IMPACT_SCORE_INDEXES));
}

module.exports = {
  IMPACT_SCORE_SORTS,
  IMPACT_SCORE_INDEXES,
  createImpactScoreIndexes,
};
