const { withEventsDatabase } = require('./helpers/withEventsDatabase');

/**
 * Its own copy of the score index specs: a migration does not depend on the application code
 */
const IMPACT_SCORE_INDEXES = [
  {
    name: 'impactScoreDescAndId',
    key: {
      'impactScore.score': -1,
      _id: 1,
    },
  },
  {
    name: 'impactScoreAscAndId',
    key: {
      'impactScore.score': 1,
      _id: 1,
    },
  },
];

/**
 * Lists the event collections of all projects.
 *
 * @param {Db} db - events database
 * @returns {Promise<Collection[]>} Collections named events:<projectId>, views excluded
 */
async function listEventCollections(db) {
  const collections = await db.listCollections({ name: /^events:/, type: 'collection' }, { nameOnly: true }).toArray();

  return collections.map(({ name }) => db.collection(name));
}

module.exports = {
  async up() {
    await withEventsDatabase(async db => {
      for (const collection of await listEventCollections(db)) {
        await collection.createIndexes(IMPACT_SCORE_INDEXES);
      }
    });
  },

  async down() {
    await withEventsDatabase(async db => {
      for (const collection of await listEventCollections(db)) {
        for (const { name } of IMPACT_SCORE_INDEXES) {
          await collection.dropIndex(name)
            .catch(error => {
              if (error.codeName !== 'IndexNotFound') {
                throw error;
              }
            });
        }
      }
    });
  },
};
