import { EventAddons, EventData } from '@hawk.so/types';
import type { ObjectId } from 'mongodb';

/**
 * Event type which is returned by events factory
 */
export type Event = {
    _id: string;
    payload: EventData<EventAddons>;
};

/**
 * Interface for interacting with events factory
 */
export interface EventsFactoryInterface {
  /**
   * Project the factory is scoped to: the identity of the events it resolves.
   * Carried as given by the caller: an ObjectId or its hexadecimal string.
   */
  projectId: string | ObjectId;

  /**
   * Get event repetition
   *
   * @param repetitionId - repetition id
   * @param originalEventId - original event id
   * @returns {Promise<EventData<EventAddons>>} - event repetition
   */
  getEventRepetition(repetitionId: string, originalEventId: string): Promise<Event>;
}
