import { EventAddons, EventData } from '@hawk.so/types';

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
   */
  projectId: string;

  /**
   * Get event repetition
   *
   * @param repetitionId - repetition id
   * @param originalEventId - original event id
   * @returns {Promise<EventData<EventAddons>>} - event repetition
   */
  getEventRepetition(repetitionId: string, originalEventId: string): Promise<Event>;
}
