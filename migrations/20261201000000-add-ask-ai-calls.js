module.exports = {
  async up(db) {
    await db.collection('askAiCalls').createIndex({ startedAt: 1 });
  },

  async down() {
    // Retain recorded facts and their index when rolling back the application.
  },
};
