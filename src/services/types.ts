import { GroupedEventDBScheme } from '@hawk.so/types';
import { EventAddons, EventData } from '@hawk.so/types';
import { ObjectId, UpdateResult } from 'mongodb';
import { DailyEventsCursor, DaylyEventsPortionSchema, EventRepetitionsPortionSchema, EventsFilters, UpdateWriteOpResult } from '../models/eventsFactory';

/**
 * Event status
 */
export type EventStatus = 'resolved' | 'ignored' | 'starred';

/**
 * Events sort order
 */
export type EventSort = 'BY_DATE' | 'BY_COUNT' | 'BY_AFFECTED_USERS';

/**
 * Event type which is returned by events factory
 */
export type Event = Pick<
  GroupedEventDBScheme,
  'catcherType' | 'timestamp' | 'totalCount' | 'usersAffected' | 'payload'
> & {
  _id: string;

  /**
   * Synthesized in EventsFactory._composeEventWithRepetition from the original event's timestamp
   */
  originalTimestamp: GroupedEventDBScheme['timestamp'];
};

/**
 * Interface for interacting with events factory
 */
export interface EventsFactoryInterface {
  /**
   * Get event repetition
   *
   * @param repetitionId - repetition id
   * @param originalEventId - original event id
   * @returns {Promise<EventData<EventAddons>>} - event repetition
   */
  getEventRepetition(repetitionId: string, originalEventId: string): Promise<Event | null>;

  /**
   * Get original event
   * @param id event's id
   * @returns Promise<Event | null>
   */
  findById(id: string | ObjectId): Promise<Event | null>;

  /**
   * Sets the assignee of an original event.
   * @param eventId id of the original event to update
   * @param assigneeId assignee id for this event
   * @returns Promise<UpdateResult>
   */
  updateAssignee(eventId: string, assigneeId: string): Promise<UpdateResult>;

  /**
   * Bulk set or clear mark for original events.
   * @param eventIds original event ids
   * @param mark event status ('resolved' | 'ignored' | 'starred')
   * @param enabled true to set mark, false to clear
   * @returns Promise<UpdateResult>
   */
  bulkSetEventMarks(eventIds: string[], mark: EventStatus, enabled: boolean): Promise<UpdateResult>;

  /**
   * Returns Event repetitions
   * @param originalEventId id of the original event
   * @param limit count limitations
   * @param cursor pointer to the next repetition
   * @returns Promise<EventRepetitionsPortionSchema>
   */
  getEventRepetitions(originalEventId: string | ObjectId, limit: number, cursor: number | null): Promise<EventRepetitionsPortionSchema>;

  /**
   * Returns events that grouped by day
   * @param limit events count limitations
   * @param paginationCursor object that contains boundary values of the last event in the previous portion
   * @param sort events sort order
   * @param filters marks by which events should be filtered (resolved, starred, ignored only; assignee is separate)
   * @param search Search query
   * @param release release name
   * @param asignee user id or __filter_unassigned__ / __filter_any_assignee__
   *
   * @returns Promise<DaylyEventsPortionSchema>
   */
  findDailyEventsPortion(limit: number, paginationCursor: DailyEventsCursor | null, sort: EventSort, filters: EventsFilters, search: string, release: string | undefined, asignee: string | undefined): Promise<DaylyEventsPortionSchema>;
}
