const { MongoClient } = require('mongodb');

/**
 * Runs an operation against the events database and closes the connection afterwards.
 *
 * @param {Function} callback - operation that receives the database
 * @returns {Promise<*>} Result of the operation
 */
async function withEventsDatabase(callback) {
  const url = process.env.MONGO_EVENTS_DB_URL;

  if (!url) {
    throw new Error('MONGO_EVENTS_DB_URL must be set to migrate the events database');
  }

  const client = new MongoClient(url);

  try {
    await client.connect();

    return await callback(client.db());
  } finally {
    await client.close();
  }
}

module.exports = {
  withEventsDatabase,
};
