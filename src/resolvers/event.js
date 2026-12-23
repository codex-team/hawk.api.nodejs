const getEventsFactory = require('./helpers/eventsFactory').default;
const {
  parseBulkEventIds,
  enqueueAssigneeNotification,
} = require('./helpers/bulkEventUtils');
const { askAiService } = require('../services/askAi');
const { UserInputError } = require('apollo-server-express');
const { ObjectId } = require('mongodb');
const { normalizeReleaseName } = require('../utils/releaseName');

/**
 * See all types and fields here {@see ../typeDefs/event.graphql}
 */
module.exports = {
  EventMarks: {
    starred(marks) {
      return 'starred' in marks;
    },
    ignored(marks) {
      return 'ignored' in marks;
    },
    resolved(marks) {
      return 'resolved' in marks;
    },
  },
  Event: {
    /**
     * Impact score of the owning event group, or null until its first scoring
     *
     * @param {Object} event - original event or composed repetition
     * @returns {Object|null} Stored impact score of the group
     */
    impactScore(event) {
      const { impactScore } = event;

      return impactScore ? impactScore.score : null;
    },

    /**
     * Returns the original release name, preserving null for repetitions of legacy events.
     *
     * @param {Object} event - original event or composed repetition
     * @param {*} event.firstSeenInRelease - original release name; explicit null preserves legacy absence
     * @param {Object} event.payload - selected occurrence payload, used only when original metadata is undefined
     * @returns {string|null} normalized original release name
     */
    firstSeenInRelease(event) {
      const { firstSeenInRelease, payload } = event;

      return normalizeReleaseName(firstSeenInRelease !== undefined ? firstSeenInRelease : payload && payload.release);
    },

    /**
     * Compare the original release name with the newest valid registered release.
     * @param {Object} event - original event or composed repetition
     * @param {Object} _args - query arguments
     * @param {Object} context - request context owning the lazy per-project release cache, independent of factory lifetime
     * @returns {Promise<boolean>} whether the original first appeared in the newest valid registered release
     */
    isNew(event, _args, context) {
      const { projectId, firstSeenInRelease, payload } = event;

      if (!context.latestRegisteredReleaseByProject) {
        context.latestRegisteredReleaseByProject = new Map();
      }

      return context.factories.releasesFactory.isNewInLatestRelease(
        projectId,
        firstSeenInRelease !== undefined ? firstSeenInRelease : payload && payload.release,
        context.latestRegisteredReleaseByProject
      );
    },

    /**
     * Return the stored resolution release name.
     * @param {Object} event - event with stored lifecycle metadata
     * @returns {string|null} normalized resolution release
     */
    resolvedInRelease(event) {
      return normalizeReleaseName(event.resolvedInRelease);
    },

    /**
     * Return the stored regression release name.
     * @param {Object} event - event with stored lifecycle metadata
     * @returns {string|null} normalized regression release
     */
    regressionInRelease(event) {
      return normalizeReleaseName(event.regressionInRelease);
    },

    /**
     * Returns repetitions portion of the event
     *
     * @param {String} projectId - id of the project got from the parent node (event)
     * @param {String} originalEventId - id of the original event of the repetitions to get, got from parent node (event)
     * @param {Number} limit - argument of the query, maximal count of the repetitions in one portion
     * @param {Number|null} cursor - pointer to the next portion of repetition, could be null if we want to get first portion
     *
     * @return {RepetitionsPortion}
     */
    async repetitionsPortion({ projectId, originalEventId }, { limit, cursor }, context) {
      const factory = getEventsFactory(context, projectId);

      return factory.getEventRepetitions(originalEventId, limit, cursor);
    },

    /**
     * Returns users who visited event
     * @param {string[]} visitedBy - id's users who visited event
     * @param _args - query args (empty)
     * @param factories - factories for working with models
     * @return {Promise<UserModel[]> | null}
     */
    async visitedBy({ visitedBy, projectId }, _args, { factories, user }) {
      /**
       * Crutch for Demo Workspace
       */
      const project = await factories.projectsFactory.findById(projectId);

      if (project.workspaceId.toString() === '6213b6a01e6281087467cc7a') {
        return [ await factories.usersFactory.findById(user.id) ];
      }

      if (!visitedBy || !visitedBy.length) {
        return [];
      }

      return visitedBy.map(userId => factories.usersFactory.findById(userId));
    },

    /**
     * Returns the user assigneed to the event
     *
     * @param {string} assignee - user id
     * @param _args - query args (empty)
     * @param factories - factories for working with models
     * @return {Promise<UserModel> | null}
     */
    async assignee({ assignee }, _args, { factories }) {
      if (!assignee || !assignee.length) {
        return null;
      }

      return factories.usersFactory.dataLoaders.userById.load(assignee);
    },

    /**
     * Return chart data for target event occured in last few days
     *
     * @param {string} projectId - event's project
     * @param {string} groupHash - event's groupHash
     * @param {number} days - how many days we need to fetch for displaying in a charts
     * @param {number} timezoneOffset - user's local timezone offset in minutes
     * @returns {Promise<ProjectChartItem[]>}
     */
    async chartData({ projectId, groupHash }, { days, timezoneOffset }, context) {
      const factory = getEventsFactory(context, projectId);

      return factory.getEventDailyChart(groupHash, days, timezoneOffset);
    },

    /**
     * Return AI suggestion for the event
     *
     * @param {string} projectId - event's project
     * @param {string} eventId - event id
     * @param {string} originalEventId - original event id
     * @returns {Promise<string>} AI suggestion for the event
     */
    async aiSuggestion({ projectId, _id: eventId, originalEventId }, _args, context) {
      const factory = getEventsFactory(context, projectId);

      return askAiService.generateSuggestion(factory, eventId, originalEventId);
    },

    /**
     * Return release data for the event
     *
     * @param {string} projectId - event's project
     * @param {String} eventId - event id
     * @returns {Promise<Release>}
     */
    async release({ projectId, id: eventId }, _args, context) {
      const factory = getEventsFactory(context, projectId);
      const release = await factory.getEventRelease(eventId);

      return release;
    },
  },
  Mutation: {
    /**
     * Mark event as visited for current user
     *
     * @param {ResolverObj} _obj - resolver context
     * @param {string} projectId - project id
     * @param {string} eventId - event id
     * @param {UserInContext} user - user context
     * @return {Promise<boolean>}
     */
    async visitEvent(_obj, { projectId, eventId }, { user, ...context }) {
      const factory = getEventsFactory(context, projectId);

      const result = await factory.visitEvent(eventId, user.id);

      return !!result.acknowledged;
    },
    /**
     * Mark many original events as visited for current user
     *
     * @param {ResolverObj} _obj - resolver context
     * @param {string} projectId - project id
     * @param {string[]} eventIds - original event ids
     * @param {UserInContext} user - user context
     * @returns {Promise<{ success: boolean, modifiedCount: number }>}
     */
    async bulkVisitEvents(_obj, { projectId, eventIds }, { user, ...context }) {
      const validEventIds = parseBulkEventIds(eventIds);

      const factory = getEventsFactory(context, projectId);
      const result = await factory.bulkVisitEvents(validEventIds, user.id);

      return {
        success: !!result.acknowledged,
        modifiedCount: result.modifiedCount || 0,
      };
    },

    /**
     * Mark event with one of the event marks
     *
     * @param {ResolverObj} _obj - resolver context
     * @param {string} project - project id
     * @param {string} id - event id
     * @param {string} mark - mark to set
     * @return {Promise<boolean>}
     */
    async toggleEventMark(_obj, { project, eventId, mark }, context) {
      const factory = getEventsFactory(context, project);

      const result = await factory.toggleEventMark(eventId, mark);

      return !!result.acknowledged;
    },

    /**
     * Bulk set or clear mark for original events.
     *
     * @param {ResolverObj} _obj - resolver context
     * @param {string} projectId - project id
     * @param {string[]} eventIds - original event ids
     * @param {string} mark - EventMark enum value
     * @param {boolean} enabled - true to set mark, false to remove
     * @param {object} context - gql context
     * @return {Promise<{ success: boolean, modifiedCount: number }>}
     */
    async bulkSetEventMarks(_obj, { projectId, eventIds, mark, enabled }, context) {
      const validEventIds = parseBulkEventIds(eventIds);

      const factory = getEventsFactory(context, projectId);
      const result = await factory.bulkSetEventMarks(validEventIds, mark, enabled);

      return {
        success: !!result.acknowledged,
        modifiedCount: result.modifiedCount || 0,
      };
    },

    /**
     * Remove event and all related data (repetitions, daily events)
     *
     * @param {ResolverObj} _obj - resolver context
     * @param {string} projectId - project id
     * @param {string} eventId - event id to remove
     * @return {Promise<boolean>}
     */
    async removeEvent(_obj, { projectId, eventId }, context) {
      const factory = getEventsFactory(context, projectId);

      const result = await factory.removeEvent(eventId);

      return result;
    },

    /**
     * Mutations namespace
     *
     * @return {Function()}
     */
    events: () => ({}),
  },
  EventsMutations: {
    /**
     * Update assignee to selected event
     *
     * @param {ResolverObj} _obj - resolver context
     * @param {UpdateAssigneeInput} input - object of arguments
     * @param factories - factories for working with models
     * @return {Promise<boolean>}
     */
    async updateAssignee(_obj, { input }, { factories, user, ...context }) {
      const { projectId, eventId, assignee } = input;
      const factory = getEventsFactory(context, projectId);

      const userExists = await factories.usersFactory.findById(assignee);

      if (!userExists) {
        return {
          success: false,
        };
      }

      const project = await factories.projectsFactory.findById(projectId);
      const workspaceId = project.workspaceId;
      const workspace = await factories.workspacesFactory.findById(workspaceId);
      const assigneeExistsInWorkspace = await workspace.getMemberInfo(assignee);

      if (!assigneeExistsInWorkspace) {
        return {
          success: false,
        };
      }

      const result = await factory.updateAssignee(eventId, assignee);

      const assigneeData = await factories.usersFactory.dataLoaders.userById.load(assignee);

      enqueueAssigneeNotification({
        assigneeData,
        assigneeId: assignee,
        projectId,
        whoAssignedId: user.id,
        eventId,
      });

      return {
        success: !!result.acknowledged,
        record: assigneeData,
      };
    },

    /**
     * Remove an assignee from the selected event
     *
     * @param {ResolverObj} _obj - resolver context
     * @param {RemoveAssigneeInput} input - object of arguments
     * @param factories - factories for working with models
     * @return {Promise<boolean>}
     */
    async removeAssignee(_obj, { input }, context) {
      const { projectId, eventId } = input;
      const factory = getEventsFactory(context, projectId);

      const result = await factory.updateAssignee(eventId, '');

      return {
        success: !!result.acknowledged,
      };
    },

    /**
     * Bulk set/clear assignee for selected original events
     *
     * @param {ResolverObj} _obj - resolver context
     * @param {BulkUpdateAssigneeInput} input - object of arguments
     * @param factories - factories for working with models
     * @return {Promise<{ success: boolean, modifiedCount: number }>}
     */
    async bulkUpdateAssignee(_obj, { input }, { factories, user, ...context }) {
      const { projectId, eventIds, assignee } = input;
      const validEventIds = parseBulkEventIds(eventIds);
      let assigneeData = null;

      const factory = getEventsFactory(context, projectId);

      if (assignee) {
        if (!ObjectId.isValid(String(assignee))) {
          throw new UserInputError('assignee must be a valid id or null');
        }

        const userExists = await factories.usersFactory.findById(assignee);

        if (!userExists) {
          throw new UserInputError('assignee not found');
        }

        assigneeData = userExists;

        const project = await factories.projectsFactory.findById(projectId);
        const workspace = await factories.workspacesFactory.findById(project.workspaceId);
        const assigneeExistsInWorkspace = await workspace.getMemberInfo(assignee);

        if (!assigneeExistsInWorkspace) {
          throw new UserInputError('assignee is not a workspace member');
        }
      }

      const result = await factory.bulkUpdateAssignee(validEventIds, assignee);

      if (assignee && result.modifiedCount > 0) {
        validEventIds.forEach((eventId) => {
          enqueueAssigneeNotification({
            assigneeData,
            assigneeId: assignee,
            projectId,
            whoAssignedId: user.id,
            eventId,
          });
        });
      }

      return {
        success: !!result.acknowledged,
        modifiedCount: result.modifiedCount || 0,
      };
    },
  },
};
