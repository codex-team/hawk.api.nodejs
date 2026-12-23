import { gql } from 'apollo-server-express';

export default gql`
"""
Source code line representation
"""
type SourceCodeLine {
  """
  Line number
  """
  line: Int

  """
  Line's content
  """
  content: String
}

"""
Release commit
"""
type Commit {
  """
  Hash of the commit
  """
  hash: String!

  """
  Commit author
  """
  author: String!

  """
  Commit title
  """
  title: String!

  """
  Commit creation date
  """
  date: DateTime!
}

"""
Release data of the corresponding event
"""
type Release {
  """
  Release name
  """
  releaseName: String! @renameFrom(name: "release")

  """
  Release commits
  """
  commits: [Commit!]
}

"""
Event backtrace representation
"""
type EventBacktraceFrame {
  """
  Source filepath
  """
  file: String

  """
  Called line
  """
  line: Int

  """
  Called column
  """
  column: Int

  """
  Part of source code file near the called line
  """
  sourceCode: [SourceCodeLine]

  """
  Function name extracted from current stack frame
  """
  function: String

  """
  Function arguments extracted from current stack frame
  """
  arguments: [String]
}

"""
Event user representation
"""
type EventUser {
  """
  Internal user's identifier inside an app
  """
  id: ID

  """
  User public name
  """
  name: String

  """
  URL for user's details page
  """
  url: String

  """
  User's public picture
  """
  photo: String
}

"""
Single breadcrumb entry - represents an event that occurred before the error
"""
type Breadcrumb {
  """
  Timestamp when the breadcrumb occurred (Unix timestamp in milliseconds)
  """
  timestamp: Float!

  """
  Type of breadcrumb - controls UI categorization.
  Common values: default, request, ui, navigation, logic, error.
  Accepts any string since SDK users may send custom types.
  """
  type: String

  """
  Category of the event - more specific than type
  """
  category: String

  """
  Human-readable message describing the event
  """
  message: String

  """
  Severity level of the breadcrumb.
  Common values: fatal, error, warning, info, debug.
  Accepts any string since SDK users may send custom levels.
  """
  level: String

  """
  Arbitrary key-value data associated with the breadcrumb
  """
  data: JSONObject
}

"""
Type representing Event payload
"""
type EventPayload {
  """
  Event title
  """
  title: String!

  """
  Event type: TypeError, ReferenceError etc.
  """
  type: String

  """
  Event severity level
  """
  level: Int

  """
  Event stack array from the latest call to the earliest
  """
  backtrace: [EventBacktraceFrame]

  """
  Additional data about GET request
  """
  get: JSONObject

  """
  Additional data about POST request
  """
  post: JSONObject

  """
  HTTP headers
  """
  headers: JSONObject

  """
  Source code version identifier
  """
  release: String

  """
  Current authenticated user
  """
  user: EventUser

  """
  Any additional data of Event
  """
  context: EncodedJSON

  """
  Custom data provided by project users
  """
  addons: EncodedJSON

  """
  Breadcrumbs - chronological trail of events before the error
  """
  breadcrumbs: [Breadcrumb!]
}


"""
Possible event marks
"""
enum EventMark {
  resolved
  starred
  ignored
}

"""
Object returned in marks property of event object
"""
type EventMarks {
  resolved: Boolean!
  starred: Boolean!
  ignored: Boolean!
}

"""
Object returned in repetitions property of event object
"""
type RepetitionsPortion {
  repetitions: [Event!]
  nextCursor: String
}

"""
Type representing Hawk single Event
"""
type Event {
  """
  Impact score of the event group, from 0 to 1, or null until its first scoring
  """
  impactScore: Float

  """
  Event id
  """
  id: ID! @renameFrom(name: "_id")

  """
  Catcher type
  """
  catcherType: String!

  """
  Event group hash
  """
  groupHash: String!

  """
  Event occurrence count
  """
  totalCount: Int!

  """
  User assigneed to the event
  """
  assignee: User

  """
  Event payload
  """
  payload: EventPayload!

  """
  Event timestamp
  """
  timestamp: Float!

  """
  First occurrence timestamp
  """
  originalTimestamp: Float!

  """
  Id of the original event
  """
  originalEventId: ID!

  """
  Release data
  """
  release: Release

  """
  Release of the original event, regardless of the selected repetition
  """
  firstSeenInRelease: String

  """
  Whether the original event first appeared in the newest valid registered release for its project
  """
  isNew: Boolean!

  """
  Release in which the event was resolved
  """
  resolvedInRelease: String

  """
  Release in which the event regressed
  """
  regressionInRelease: String

  """
  Event repetitions portion
  """
  repetitionsPortion(cursor: String = null, limit: Int = 10): RepetitionsPortion!

  """
  AI suggestion for the event
  """
  aiSuggestion: String

  """
  Array of users who visited event
  """
  visitedBy: [User!]

  """
  Event label for current user
  """
  marks: EventMarks! @default(value: "{}")

  """
  How many users catch this error
  """
  usersAffected: Int

  """
  Task Manager item linked to this event (e.g., GitHub Issue)
  """
  taskManagerItem: TaskManagerItem

  """
  Return graph of the error rate for the specified period
  """
  chartData(
    """
    How many days we need to fetch for displaying in a chart
    """
    days: Int! = 0

    """
    User's local timezone offset in minutes
    """
    timezoneOffset: Int! = 0
  ): [ChartLine!]!
}

"""
Information about event per day
"""
type DailyEventInfo {
  """
  Event hash for grouping
  """
  groupHash: String!

  """
  Event occurrence count
  """
  count: Int!

  """
  Event occurrence datetime (in unixtime)
  """
  groupingTimestamp: Float!

  """
  Event's last repetition ID
  """
  lastRepetitionId: ID

  """
  Last event occurrence timestamp
  """
  lastRepetitionTime: Float!

  """
  How many users catch this error per day
  """
  affectedUsers: Int
}

type Subscription {
  """
  Sends new events from all user projects
  """
  eventOccurred: Event!
}

"""
Event information per day with these events
"""
type RecentEvents {
  """
  Occured events list
  """
  events: [Event!]

  """
  Information about occurred events per day
  """
  dailyInfo: [DailyEventInfo]
}

input UpdateAssigneeInput {
  """
  ID of project event is related to
  """
  projectId: ID!

  """
  ID of the selected event
  """
  eventId: ID!

  """
  Assignee id to set
  """
  assignee: ID!
}

type UpdateAssigneeResponse {
  """
  Response status
  """
  success: Boolean!

  """
  User assigned to the event
  """
  record: User!
}

input RemoveAssigneeInput {
  """
  ID of project event is related to
  """
  projectId: ID!

  """
  ID of the selected event
  """
  eventId: ID!
}

input BulkUpdateAssigneeInput {
  """
  ID of project event is related to
  """
  projectId: ID!

  """
  Original event ids to update
  """
  eventIds: [ID!]!

  """
  Assignee id to set. Pass null to clear assignee.
  """
  assignee: ID
}

type RemoveAssigneeResponse {
  """
  Response status
  """
  success: Boolean!
}

type BulkUpdateAssigneeResponse {
  """
  True when database accepted mutation
  """
  success: Boolean!

  """
  Number of original events actually modified
  """
  modifiedCount: Int!
}

"""
Response of bulk toggling event marks (resolve / ignore / starred)
"""
type BulkSetEventMarksResponse {
  """
  True when database accepted mutation
  """
  success: Boolean!

  """
  Number of original events actually modified
  """
  modifiedCount: Int!
}

"""
Response of bulk marking events as viewed
"""
type BulkVisitEventsResponse {
  """
  True when database accepted mutation
  """
  success: Boolean!

  """
  Number of original events actually modified
  """
  modifiedCount: Int!
}

type EventsMutations {
  """
  Set an assignee for the selected event
  """
  updateAssignee(
    input: UpdateAssigneeInput!
  ): UpdateAssigneeResponse!  @requireUserInWorkspace(projectArg: "input.projectId")

  """
  Remove an assignee from the selected event
  """
  removeAssignee(
    input: RemoveAssigneeInput!
  ): RemoveAssigneeResponse!  @requireUserInWorkspace(projectArg: "input.projectId")

  """
  Bulk set/clear assignee on many original events
  """
  bulkUpdateAssignee(
    input: BulkUpdateAssigneeInput!
  ): BulkUpdateAssigneeResponse! @requireUserInWorkspace(projectArg: "input.projectId")
}

extend type Mutation {
  """
  Mutation marks event as visited for current user
  """
  visitEvent(
    """
    ID of project event is related to
    """
    projectId: ID!

    """
    ID of the event to visit
    """
    eventId: ID!
  ): Boolean! @requireUserInWorkspace(projectArg: "projectId")

  """
  Mark many original events as visited for current user
  """
  bulkVisitEvents(
    """
    ID of project event is related to
    """
    projectId: ID!

    """
    Original event ids
    """
    eventIds: [ID!]!
  ): BulkVisitEventsResponse! @requireUserInWorkspace(projectArg: "projectId")

  """
  Mutation sets or unsets passed mark to event
  """
  toggleEventMark(
    """
    ID of project event is related to
    """
    project: ID!

    """
    EvenID of the event to set the mark
    """
    eventId: ID!

    """
    Mark to set
    """
    mark: EventMark!
  ): Boolean! @requireUserInWorkspace(projectArg: "project")

  """
  Set or clear one mark on many original events at once (resolved, ignored or starred).
  """
  bulkSetEventMarks(
    """
    Project id
    """
    projectId: ID!

    """
    Original event ids (grouped event keys in Hawk)
    """
    eventIds: [ID!]!

    """
    Mark (resolved, ignored or starred) to update
    """
    mark: EventMark!

    """
    True - set mark, false - remove mark
    """
    enabled: Boolean!
  ): BulkSetEventMarksResponse! @requireUserInWorkspace(projectArg: "projectId")

  """
  Remove event and all related data (repetitions, daily events)
  """
  removeEvent(
    """
    ID of project event is related to
    """
    projectId: ID!

    """
    ID of the event to remove
    """
    eventId: ID!
  ): Boolean! @requireAdmin(projectArg: "projectId")

  """
  Namespace that contains only mutations related to the events
  """
  events: EventsMutations!
}
`;
