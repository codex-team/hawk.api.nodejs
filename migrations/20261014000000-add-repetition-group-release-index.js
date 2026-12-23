const { withEventsDatabase } = require('./helpers/withEventsDatabase');

const REPETITIONS_INDEX_NAME = 'groupHashAndRelease';

module.exports = {
  async up() {
    await withEventsDatabase(async db => {
      const collections = await db.listCollections({ name: /^repetitions:/ }, { nameOnly: true }).toArray();

      for (const { name } of collections) {
        await db.collection(name).createIndex({
          groupHash: 1,
          release: 1,
        }, {
          name: REPETITIONS_INDEX_NAME,
        });
      }
    });
  },

  async down() {
    await withEventsDatabase(async db => {
      const collections = await db.listCollections({ name: /^repetitions:/ }, { nameOnly: true }).toArray();

      for (const { name } of collections) {
        await db.collection(name).dropIndex(REPETITIONS_INDEX_NAME)
          .catch(error => {
            if (error.codeName !== 'IndexNotFound' && error.code !== 27) {
              throw error;
            }
          });
      }
    });
  },
};
