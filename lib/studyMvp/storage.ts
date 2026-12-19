import {
  preserveStoredValue,
} from "../storageRecovery";

import {
  addCalendarDays,
  defaultIdFactory,
  localDateOfTimestamp,
} from "./reviewEngine";

import type {
  EngineChangeRecord,
  EntityId,
  ISODate,
  ISODateTime,
  ReviewEvent,
  SettingsChangeRecord,
  StudyMvpState,
  StudySettings,
  TaskEvent,
  WeekMetrics,
  WorkSession,
  StudySessionSectionId,
} from "./types";

/**
 * Study MVP local persistence.
 *
 * The new framework intentionally has its own storage key. The legacy
 * Study storage key is not overwritten, migrated, or removed here.
 *
 * This implementation uses a single localStorage document as the
 * persistence equivalent for the existing single-user application.
 * Historical records are append-only and every state update is
 * checked before the replacement document is written.
 */

export const STUDY_MVP_STORAGE_KEY =
  "personal-assistant-study-mvp-v1";

export const STUDY_MVP_SCHEMA_VERSION = 1 as const;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CreateStudyStateOptions {
  now?: ISODateTime;
  timezone?: string;
}

export interface StudyStorageIntegrityError {
  code:
    | "invalid-json"
    | "invalid-shape"
    | "immutable-history"
    | "invalid-event"
    | "duplicate-id";
  message: string;
}

export class StudyStorageError extends Error {
  readonly code: StudyStorageIntegrityError["code"];

  constructor(
    code: StudyStorageIntegrityError["code"],
    message: string,
  ) {
    super(message);
    this.name = "StudyStorageError";
    this.code = code;
  }
}

function browserStorage(): StorageLike {
  if (typeof window === "undefined") {
    throw new StudyStorageError(
      "invalid-shape",
      "Study MVP persistence is only available in the browser.",
    );
  }

  return window.localStorage;
}

function resolveTimezone(): string {
  try {
    return (
      Intl.DateTimeFormat().resolvedOptions().timeZone ||
      "UTC"
    );
  } catch {
    return "UTC";
  }
}

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value)
  );
}

function isPositiveNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function hasTimezone(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isDateOnly(value: unknown): value is ISODate {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    return false;
  }

  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return date.toISOString().slice(0, 10) === value;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string")
  );
}

function isTaskEventType(value: unknown): value is TaskEvent["event_type"] {
  return [
    "review_scheduled",
    "attempt",
    "gate_attempt",
    "defer",
    "skip",
    "relearn",
    "work_session",
    "forced_disposition",
    "priority_change",
    "skip_resolution",
    "content_preparation",
    "guided_practice_attempt",
    "guided_practice_unavailable",
  ].includes(String(value));
}

function isAttemptResult(value: unknown): value is TaskEvent["result"] {
  return (
    value === "green" ||
    value === "yellow" ||
    value === "red" ||
    value === null
  );
}

function isPriority(value: unknown): boolean {
  return (
    Number.isInteger(value) &&
    typeof value === "number" &&
    value >= 1 &&
    value <= 5
  );
}

function validateTaskEventShape(
  event: unknown,
): asserts event is TaskEvent {
  if (!isRecord(event)) {
    throw new StudyStorageError(
      "invalid-event",
      "TaskEvent must be an object.",
    );
  }

  const requiredStrings = [
    "id",
    "event_type",
    "subject_type",
    "subject_id",
    "logged_at",
  ];

  for (const key of requiredStrings) {
    if (!isNonEmptyString(event[key])) {
      throw new StudyStorageError(
        "invalid-event",
        `TaskEvent.${key} must be a non-empty string.`,
      );
    }
  }

  if (!hasTimezone(event.logged_at)) {
    throw new StudyStorageError(
      "invalid-event",
      "TaskEvent.logged_at must be an ISO 8601 timestamp with a timezone.",
    );
  }

  if (!isTaskEventType(event.event_type)) {
    throw new StudyStorageError(
      "invalid-event",
      `Unsupported TaskEvent type: ${String(event.event_type)}`,
    );
  }

  if (
    event.result !== null &&
    event.result !== "green" &&
    event.result !== "yellow" &&
    event.result !== "red"
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "TaskEvent.result must be Green, Yellow, Red, or null.",
    );
  }

  if (
    event.actual_duration_min !== null &&
    !isFiniteNumber(event.actual_duration_min)
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "TaskEvent actual duration must be numeric or null.",
    );
  }

  const isRetrievalAttempt =
    event.event_type === "attempt" ||
    event.event_type === "gate_attempt";

  if (event.review_selected_task_ids_snapshot !== undefined) {
    const selected = event.review_selected_task_ids_snapshot;
    if (
      !isStringArray(selected) ||
      selected.length < 2 ||
      selected.length > 3 ||
      new Set(selected).size !== selected.length ||
      (
        event.event_type === "attempt" &&
        (
          !isNonEmptyString(event.retrieval_task_id) ||
          !selected.includes(event.retrieval_task_id)
        )
      )
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A review event must preserve its original selected task IDs.",
      );
    }
  }

  if (isRetrievalAttempt) {
    if (!isAttemptResult(event.result) || event.result === null) {
      throw new StudyStorageError(
        "invalid-event",
        "A completed retrieval attempt requires a G/Y/R result.",
      );
    }

    if (!isPositiveNumber(event.actual_duration_min)) {
      throw new StudyStorageError(
        "invalid-event",
        "A retrieval attempt requires a positive actual duration.",
      );
    }

    if (
      event.event_type === "attempt" &&
      (
        !isNonEmptyString(event.retrieval_task_id) ||
        !isNonEmptyString(event.review_event_id)
      )
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A review attempt must link to its review and retrieval task.",
      );
    }

    if (
      event.event_type === "gate_attempt" &&
      !isNonEmptyString(event.gate_session_id)
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A gate attempt requires a shared gate_session_id.",
      );
    }

    if (
      event.event_type === "gate_attempt" &&
      !isNonEmptyString(event.retrieval_task_id) &&
      event.skill_demonstrated_without_hints !== true
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A gate attempt requires a retrieval task or a recorded skill demonstration.",
      );
    }

    if (
      isNonEmptyString(event.retrieval_task_id) &&
      !isNonEmptyString(event.task_type_at_event)
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A retrieval attempt requires its task type snapshot.",
      );
    }

    if (
      event.event_type === "gate_attempt" &&
      !isStringArray(event.gate_selected_task_ids_snapshot)
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "Each gate attempt requires the selected gate-task snapshot.",
      );
    }
  } else if (
    event.event_type === "guided_practice_attempt"
  ) {
    if (!isAttemptResult(event.result) || event.result === null) {
      throw new StudyStorageError(
        "invalid-event",
        "A guided-practice attempt requires a G/Y/R result.",
      );
    }

    if (
      event.subject_type !== "mixed_practice" &&
      event.subject_type !== "sampler"
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A guided-practice attempt must belong to mixed practice or sampler.",
      );
    }

    if (
      !isNonEmptyString(event.retrieval_task_id) ||
      !isNonEmptyString(event.task_type_at_event) ||
      !isPositiveNumber(event.estimated_duration_min_at_event)
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A guided-practice attempt requires its retrieval task and task snapshots.",
      );
    }

    if (
      !isNonEmptyString(event.prompt_snapshot) ||
      event.prompt_snapshot.length > 10_000 ||
      !isNonEmptyString(event.expected_answer_criteria_snapshot) ||
      event.expected_answer_criteria_snapshot.length > 10_000 ||
      !isNonEmptyString(event.response_text) ||
      event.response_text.length > 20_000
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A guided-practice attempt requires valid question, criteria, and response snapshots.",
      );
    }

    const selectedSnapshot =
      event.guided_practice_selected_task_ids_snapshot;

    const minimumSelected =
      event.subject_type === "mixed_practice" ? 2 : 1;

    if (
      !isStringArray(selectedSnapshot) ||
      selectedSnapshot.length < minimumSelected ||
      new Set(selectedSnapshot).size !==
        selectedSnapshot.length ||
      !selectedSnapshot.includes(
        String(event.retrieval_task_id),
      )
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A guided-practice attempt requires a valid frozen question selection.",
      );
    }

    if (
      event.actual_duration_min !== null ||
      event.yellow_gap_severity !== null ||
      event.review_event_id !== null ||
      event.gate_session_id !== null ||
      event.gate_selected_task_ids_snapshot !== null ||
      event.work_session_id !== null
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "Guided-practice attempts must not be linked to review, gate, or duration records.",
      );
    }
  } else if (event.result !== null) {
    throw new StudyStorageError(
      "invalid-event",
      "Only attempt, gate_attempt, and guided_practice_attempt events may contain a G/Y/R result.",
    );
  }

  if (event.event_type === "work_session") {
    if (!isNonEmptyString(event.work_session_id)) {
      throw new StudyStorageError(
        "invalid-event",
        "A work_session event requires a work_session_id.",
      );
    }

    if (!isPositiveNumber(event.actual_duration_min)) {
      throw new StudyStorageError(
        "invalid-event",
        "A work_session event requires a positive actual duration.",
      );
    }
  }

  if (event.event_type === "content_preparation") {
    if (!isPositiveNumber(event.actual_duration_min)) {
      throw new StudyStorageError(
        "invalid-event",
        "Content preparation must record a positive duration.",
      );
    }
  }

  if (
    event.event_type === "defer" ||
    event.event_type === "skip" ||
    event.event_type === "relearn" ||
    event.event_type === "forced_disposition"
  ) {
    if (!isNonEmptyString(event.reason)) {
      throw new StudyStorageError(
        "invalid-event",
        `${event.event_type} events require a reason.`,
      );
    }

    if (
      event.actual_duration_min !== null &&
      event.actual_duration_min !== 0
    ) {
      throw new StudyStorageError(
        "invalid-event",
        `${event.event_type} decisions must not record study duration.`,
      );
    }
  }

  if (
    event.event_type === "skip" &&
    (
      ![
        "later_failure",
        "upcoming_exam",
        "time_available",
        "never",
      ].includes(String(event.re_entry_condition))
    )
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "A SKIP event requires a valid re-entry condition.",
    );
  }

  if (
    event.event_type === "priority_change" &&
    (
      !isPriority(event.old_priority) ||
      !isPriority(event.new_priority)
    )
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "Priority-change events require old and new priority snapshots.",
    );
  }

  if (event.event_type === "review_scheduled") {
    if (
      !isNonEmptyString(event.review_event_id) ||
      !isDateOnly(event.intended_due_date_at_event) ||
      !isDateOnly(event.current_due_date_at_event) ||
      !isPriority(event.priority_at_event)
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A review_scheduled event requires its review ID, dates, and priority snapshot.",
      );
    }

    if (
      event.actual_duration_min !== null &&
      event.actual_duration_min !== 0
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A scheduling event must not record study duration.",
      );
    }
  }

  if (
    event.intended_due_date_at_event !== null &&
    !isDateOnly(event.intended_due_date_at_event)
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "Intended due-date snapshots must be ISO calendar dates.",
    );
  }

  if (
    event.current_due_date_at_event !== null &&
    !isDateOnly(event.current_due_date_at_event)
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "Current due-date snapshots must be ISO calendar dates.",
    );
  }

  if (
    event.estimated_duration_min_at_event !== null &&
    (
      !isFiniteNumber(event.estimated_duration_min_at_event) ||
      event.estimated_duration_min_at_event < 0
    )
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "Estimated duration snapshots must be non-negative.",
    );
  }
}

function duplicateIds(
  values: readonly { id: string }[],
): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];

  for (const value of values) {
    if (seen.has(value.id)) {
      duplicates.push(value.id);
    }

    seen.add(value.id);
  }

  return duplicates;
}

function assertUniqueIds(
  values: readonly { id: string }[],
  label: string,
): void {
  const duplicates = duplicateIds(values);

  if (duplicates.length > 0) {
    throw new StudyStorageError(
      "duplicate-id",
      `${label} contains duplicate IDs: ${duplicates.join(", ")}`,
    );
  }
}

function assertDailyPlanHistory(value: unknown): void {
  // Older schema-v1 records predate saved daily plans.
  if (value === undefined) return;

  if (!Array.isArray(value)) {
    throw new StudyStorageError(
      "invalid-shape",
      "Daily plan history must be an array when present.",
    );
  }

  const seenIds = new Set<string>();
  const nextVersionByDate = new Map<string, number>();

  for (const raw of value as unknown[]) {
    if (!isRecord(raw)) {
      throw new StudyStorageError(
        "invalid-shape",
        "A saved daily plan snapshot must be an object.",
      );
    }

    const id = raw.id;
    const date = raw.date;
    const version = raw.version;
    const savedAt = raw.saved_at;
    const plan = raw.plan;

    if (
      !isNonEmptyString(id) ||
      seenIds.has(id) ||
      !isDateOnly(date) ||
      !Number.isSafeInteger(version) ||
      (version as number) < 1 ||
      !hasTimezone(savedAt) ||
      !isRecord(plan) ||
      plan.date !== date ||
      !Array.isArray(plan.items) ||
      !Array.isArray(plan.warnings) ||
      !Array.isArray(plan.unresolved_decisions) ||
      typeof plan.can_finalize !== "boolean" ||
      !isFiniteNumber(plan.budget_minutes) ||
      !isFiniteNumber(plan.allocated_minutes) ||
      !isFiniteNumber(plan.remaining_budget_minutes) ||
      plan.budget_minutes < 0 ||
      plan.allocated_minutes < 0 ||
      plan.remaining_budget_minutes < 0 ||
      plan.allocated_minutes > plan.budget_minutes
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        "A saved daily plan snapshot has invalid identity, date, version, timestamp, or plan data.",
      );
    }

    const expectedVersion = (nextVersionByDate.get(date) ?? 0) + 1;
    if (version !== expectedVersion) {
      throw new StudyStorageError(
        "invalid-shape",
        `Saved plan versions for ${date} must be sequential, starting at version 1.`,
      );
    }

    const itemIds = new Set<string>();
    for (const rawItem of plan.items as unknown[]) {
      if (
        !isRecord(rawItem) ||
        !isNonEmptyString(rawItem.id) ||
        itemIds.has(rawItem.id) ||
        !isNonEmptyString(rawItem.kind) ||
        !isNonEmptyString(rawItem.subject_id) ||
        !isFiniteNumber(rawItem.allocated_minutes) ||
        rawItem.allocated_minutes < 0 ||
        !isFiniteNumber(rawItem.remaining_minutes) ||
        rawItem.remaining_minutes < 0 ||
        !Array.isArray(rawItem.selected_question_ids) ||
        !Array.isArray(rawItem.allocated_question_ids) ||
        !Array.isArray(rawItem.remaining_question_ids)
      ) {
        throw new StudyStorageError(
          "invalid-shape",
          `Saved plan "${id}" contains an invalid work item.`,
        );
      }

      itemIds.add(rawItem.id);
    }

    seenIds.add(id);
    nextVersionByDate.set(date, version as number);
  }
}

function legacySectionId(
  kind: unknown,
): StudySessionSectionId | null {
  switch (kind) {
    case "initial_learning":
      return "initial_learning";
    case "gate":
      return "topic_gate";
    case "review":
      return "reviews";
    case "assignment":
      return "assignments";
    case "topic_consolidation":
      return "topic_consolidation";
    case "corrective":
      return "corrective";
    case "recovery":
      return "recovery";
    case "mixed_practice":
      return "mixed_practice";
    case "sampler":
      return "sampler";
    default:
      return null;
  }
}

/**
 * Migrate the older item-level completion format.
 * Keep the original item IDs; mark a section complete only when all
 * its saved plan items were completed.
 */
export function normalizeLegacyDailyPlanExecutions(
  state: StudyMvpState,
): StudyMvpState {
  const executions = state.daily_plan_executions;

  if (!Array.isArray(executions) || executions.length === 0) {
    return state;
  }

  const snapshotsById = new Map<string, Record<string, unknown>>();

  for (const snapshot of state.daily_plan_history ?? []) {
    if (isRecord(snapshot) && isNonEmptyString(snapshot.id)) {
      snapshotsById.set(snapshot.id, snapshot);
    }
  }

  let changed = false;

  const normalized = (executions as unknown[]).map((raw) => {
    if (
      !isRecord(raw) ||
      Array.isArray(raw.completed_section_ids) ||
      !Array.isArray(raw.completed_item_ids) ||
      !raw.completed_item_ids.every(
        (id) => typeof id === "string",
      ) ||
      !isNonEmptyString(raw.plan_snapshot_id)
    ) {
      return raw;
    }

    const snapshot = snapshotsById.get(raw.plan_snapshot_id);

    if (
      !snapshot ||
      !isRecord(snapshot.plan) ||
      !Array.isArray(snapshot.plan.items)
    ) {
      return raw;
    }

    const itemsBySection = new Map<StudySessionSectionId, string[]>();

    for (const item of snapshot.plan.items) {
      if (!isRecord(item) || !isNonEmptyString(item.id)) {
        return raw;
      }

      const sectionId = legacySectionId(item.kind);

      if (!sectionId) {
        return raw;
      }

      const ids = itemsBySection.get(sectionId) ?? [];
      ids.push(item.id);
      itemsBySection.set(sectionId, ids);
    }

    const completedItemIds = new Set(
      raw.completed_item_ids as string[],
    );

    const completedSectionIds = Array.from(
      itemsBySection.entries(),
    )
      .filter(([, ids]) =>
        ids.length > 0 &&
        ids.every((id) => completedItemIds.has(id)),
      )
      .map(([sectionId]) => sectionId);

    changed = true;

    return {
      ...raw,
      completed_section_ids: completedSectionIds,
    };
  });

  if (!changed) {
    return state;
  }

  return {
    ...state,
    daily_plan_executions: normalized as NonNullable<
      StudyMvpState["daily_plan_executions"]
    >,
  };
}

function assertDailyPlanExecutions(
  value: unknown,
  history: StudyMvpState["daily_plan_history"],
): void {
  if (value === undefined) return;

  if (!Array.isArray(value)) {
    throw new StudyStorageError(
      "invalid-shape",
      "Daily plan executions must be an array when present.",
    );
  }

  const snapshotsById = new Map(
    (history ?? []).map((snapshot) => [
      snapshot.id,
      snapshot,
    ]),
  );
  const seenIds = new Set<string>();

  for (const raw of value as unknown[]) {
    if (!isRecord(raw)) {
      throw new StudyStorageError(
        "invalid-shape",
        "A daily plan execution must be an object.",
      );
    }

    const {
      id,
      date,
      plan_snapshot_id: planSnapshotId,
      completed_section_ids: completedSectionIds,
      completed_item_ids: completedItemIds,
      updated_at: updatedAt,
    } = raw;

    if (
      !isNonEmptyString(id) ||
      seenIds.has(id) ||
      !isDateOnly(date) ||
      !isNonEmptyString(planSnapshotId) ||
      !isStringArray(completedSectionIds) ||
      !hasTimezone(updatedAt)
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        "A daily plan execution has invalid identity, date, completion IDs, or timestamp.",
      );
    }

    const snapshot = snapshotsById.get(planSnapshotId);

    if (!snapshot || snapshot.date !== date) {
      throw new StudyStorageError(
        "invalid-shape",
        "A daily plan execution must reference a saved plan for the same date.",
      );
    }

    const snapshotItemIds = new Set(
      snapshot.plan.items.map((item) => item.id),
    );

    if (
      completedItemIds !== undefined &&
      (
        !isStringArray(completedItemIds) ||
        new Set(completedItemIds).size !== completedItemIds.length ||
        completedItemIds.some((itemId) => !snapshotItemIds.has(itemId))
      )
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        "Completed item IDs must be unique and belong to the saved plan.",
      );
    }

    const snapshotSectionIds = new Set<StudySessionSectionId>(
      snapshot.plan.items.map((item): StudySessionSectionId => {
        switch (item.kind) {
          case "initial_learning":
            return "initial_learning";
          case "gate":
            return "topic_gate";
          case "review":
            return "reviews";
          case "assignment":
            return "assignments";
          case "topic_consolidation":
            return "topic_consolidation";
          case "corrective":
            return "corrective";
          case "recovery":
            return "recovery";
          case "mixed_practice":
            return "mixed_practice";
          case "sampler":
            return "sampler";
        }
      }),
    );

    if (
      new Set(completedSectionIds).size !== completedSectionIds.length ||
      completedSectionIds.some(
        (sectionId) => !snapshotSectionIds.has(
  sectionId as StudySessionSectionId,
),
      )
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        "Completed section IDs must be unique and belong to the saved plan.",
      );
    }

    seenIds.add(id);
  }
}


export function assertStudyStateIntegrity(
  state: StudyMvpState,
): void {
  if (state.schema_version !== STUDY_MVP_SCHEMA_VERSION) {
    throw new StudyStorageError(
      "invalid-shape",
      `Unsupported Study schema version: ${String(state.schema_version)}`,
    );
  }

  const trialPeriods = state.trial_periods ?? [];

  if (!Array.isArray(trialPeriods)) {
    throw new StudyStorageError(
      "invalid-shape",
      "Trial period history must be an array.",
    );
  }

  for (const period of trialPeriods) {
    if (
      !isRecord(period) ||
      typeof period.id !== "string" ||
      !period.id.trim() ||
      !isDateOnly(period.start_date) ||
      !isDateOnly(period.end_date) ||
      !isDateOnly(period.week4_evaluation_start) ||
      !isDateOnly(period.week4_evaluation_end) ||
      period.end_date !== addCalendarDays(period.start_date, 27) ||
      period.week4_evaluation_start !== addCalendarDays(period.start_date, 21) ||
      period.week4_evaluation_end !== period.end_date ||
      typeof period.created_at !== "string" ||
      !hasTimezone(period.created_at) ||
      (period.engine_version !== undefined && (typeof period.engine_version !== "string" || !period.engine_version.trim())) ||
      (period.creation_reason !== undefined && (typeof period.creation_reason !== "string" || !period.creation_reason.trim())) ||
      !["legacy", "user_confirmed"].includes(String(period.source))
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        "A trial period has invalid dates or metadata.",
      );
    }
  }

  const orderedPeriods = [...trialPeriods].sort(
    (left, right) => left.start_date.localeCompare(right.start_date),
  );
  for (let index = 1; index < orderedPeriods.length; index += 1) {
    const previous = orderedPeriods[index - 1];
    const current = orderedPeriods[index];
    if (current.start_date <= previous.end_date) {
      throw new StudyStorageError(
        "invalid-shape",
        "Trial periods cannot overlap.",
      );
    }
  }

  if (
    state.current_trial_id !== undefined &&
    state.current_trial_id !== null &&
    !trialPeriods.some((period) => period.id === state.current_trial_id)
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "The current trial ID does not reference a stored period.",
    );
  }

  assertDailyPlanHistory(state.daily_plan_history);
  const dailyPlanHistory = state.daily_plan_history ?? [];

  assertDailyPlanExecutions(
    state.daily_plan_executions,
    dailyPlanHistory,
  );

  const dailyPlanExecutions =
    state.daily_plan_executions ?? [];

  const collections: Array<[
    string,
    readonly { id: string }[],
  ]> = [
    ["courses", state.courses],
    ["units", state.units],
    ["topics", state.topics],
    ["lectures", state.lectures],
    ["retrieval_tasks", state.retrieval_tasks],
    ["review_events", state.review_events],
    ["task_events", state.task_events],
    ["work_sessions", state.work_sessions],
    ["assignments", state.assignments],
    ["exams", state.exams],
    ["settings_change_history", state.settings_change_history],
    ["trial_periods", trialPeriods],
    ["daily_plan_history", dailyPlanHistory],
    ["daily_plan_executions", dailyPlanExecutions],
  ];

  for (const [name, values] of collections) {
    if (!Array.isArray(values)) {
      throw new StudyStorageError(
        "invalid-shape",
        `${name} must be an array.`,
      );
    }

    assertUniqueIds(values, name);
  }

    for (const course of state.courses) {
    if (
      course.archived_at !== undefined &&
      course.archived_at !== null &&
      !hasTimezone(course.archived_at)
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        `Course "${course.id}" archived_at must be a valid ISO 8601 timestamp with a timezone.`,
      );
    }

    const academicYear = course.academic_year ?? null;
    const academicSemester = course.academic_semester ?? null;
    if (
      (academicYear !== null &&
        (!Number.isSafeInteger(academicYear) || academicYear < 1)) ||
      (academicSemester !== null && ![1, 2, 3].includes(academicSemester)) ||
      ((academicYear === null) !== (academicSemester === null))
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        `Course "${course.id}" must have both a valid academic year and semester, or remain Unassigned.`,
      );
    }
  }

  const intervals = state.settings.intervals_days;

  if (
    !Array.isArray(intervals) ||
    intervals.length !== 5 ||
    intervals.some((days) => !Number.isSafeInteger(days) || days < 1) ||
    intervals.some(
      (days, index) =>
        index > 0 && days <= (intervals[index - 1] ?? 0),
    )
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "Review intervals must be five positive, strictly increasing whole-day values.",
    );
  }

  const settings = state.settings;

  if (
    !Number.isSafeInteger(settings.daily_budget_min) ||
    settings.daily_budget_min < 1
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "Daily study budget must be a positive whole number of minutes.",
    );
  }

  if (
    !Number.isSafeInteger(settings.review_reserve_min) ||
    settings.review_reserve_min < 0 ||
    settings.review_reserve_min > settings.daily_budget_min
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "Review reserve must be a whole number between zero and the daily budget.",
    );
  }

  if (
    !Number.isSafeInteger(settings.repair_recovery_cap_min) ||
    settings.repair_recovery_cap_min < 0 ||
    settings.repair_recovery_cap_min > settings.daily_budget_min
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "Repair and recovery cap must be a whole number between zero and the daily budget.",
    );
  }

  if (
    !Number.isSafeInteger(settings.gate_threshold_pct) ||
    settings.gate_threshold_pct < 60 ||
    settings.gate_threshold_pct > 100
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "Gate threshold must be a whole percentage from 60 to 100.",
    );
  }

  if (
    !Number.isSafeInteger(settings.defer_limit) ||
    settings.defer_limit < 1
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "Defer limit must be a positive whole number.",
    );
  }

  if (
    settings.last_final_exam_date !== null &&
    !isDateOnly(settings.last_final_exam_date)
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "Last final exam date must be a valid calendar date or left blank.",
    );
  }

  const activeAcademicYear = state.settings.active_academic_year ?? null;
  const activeAcademicSemester = state.settings.active_academic_semester ?? null;
  if (
    (activeAcademicYear !== null &&
      (!Number.isSafeInteger(activeAcademicYear) || activeAcademicYear < 1)) ||
    (activeAcademicSemester !== null && ![1, 2, 3].includes(activeAcademicSemester)) ||
    ((activeAcademicYear === null) !== (activeAcademicSemester === null))
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "The active academic period must contain both a positive year and Semester 1, 2, or 3, or be unset.",
    );
  }
  
  for (const event of state.task_events) {
    validateTaskEventShape(event);
  }

  const retrievalTasksById = new Map(
    state.retrieval_tasks.map((task) => [
      task.id,
      task,
    ]),
  );

  const supersededTaskIds = new Set<string>();
  for (const task of state.retrieval_tasks) {
    if (task.available_for_new_sessions !== undefined && typeof task.available_for_new_sessions !== "boolean") {
      throw new StudyStorageError(
        "invalid-shape",
        `RetrievalTask "${task.id}" has an invalid new-session availability value.`,
      );
    }

    if (task.version_number !== undefined &&
        (!Number.isSafeInteger(task.version_number) || task.version_number < 1)) {
      throw new StudyStorageError(
        "invalid-shape",
        `RetrievalTask "${task.id}" has an invalid version number.`,
      );
    }

    const supersedesId = task.supersedes_task_id ?? null;
    if (supersedesId !== null) {
      const previous = retrievalTasksById.get(supersedesId);
      if (
        !previous ||
        previous.id === task.id ||
        previous.topic_id !== task.topic_id ||
        (task.version_number ?? 1) <= (previous.version_number ?? 1) ||
        supersededTaskIds.has(supersedesId)
      ) {
        throw new StudyStorageError(
          "invalid-shape",
          `RetrievalTask "${task.id}" has an invalid or duplicate question-version link.`,
        );
      }
      supersededTaskIds.add(supersedesId);
    }
  }

  for (const topic of state.topics) {
    if (
      topic.preparation_status !== undefined &&
      !["draft", "ready", "excluded"].includes(topic.preparation_status)
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        `Topic "${topic.id}" has an invalid preparation status.`,
      );
    }
  }

  for (const unit of state.units) {
    if (unit.planner_excluded !== undefined && typeof unit.planner_excluded !== "boolean") {
      throw new StudyStorageError(
        "invalid-shape",
        `Unit "${unit.id}" has an invalid planner-exclusion value.`,
      );
    }
  }

  const guidedPracticeSnapshots = new Map<
    string,
    string
  >();

  for (const event of state.task_events) {
    if (
      event.event_type !== "guided_practice_attempt"
    ) {
      continue;
    }

    const task = event.retrieval_task_id
      ? retrievalTasksById.get(event.retrieval_task_id)
      : undefined;

    const selectedIds =
      event.guided_practice_selected_task_ids_snapshot ?? [];

    if (
      !task ||
      selectedIds.some(
        (id) => !retrievalTasksById.has(id),
      )
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "Every guided-practice attempt and its frozen selection must reference existing retrieval tasks.",
      );
    }

    const selectedTopicIds = new Set(
      selectedIds.map(
        (id) => retrievalTasksById.get(id)!.topic_id,
      ),
    );

    if (
      event.subject_type === "mixed_practice" &&
      selectedTopicIds.size < 2
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A mixed-practice selection must include at least two topics.",
      );
    }

    const sessionDate = localDateOfTimestamp(
      event.logged_at,
      state.settings.timezone,
    );

    const sessionKey =
      `${event.subject_type}:${event.subject_id}:${sessionDate}`;

    const snapshotJson = JSON.stringify(selectedIds);
    const previousSnapshot =
      guidedPracticeSnapshots.get(sessionKey);

    if (
      previousSnapshot !== undefined &&
      previousSnapshot !== snapshotJson
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "A guided-practice block cannot change its frozen question selection.",
      );
    }

    guidedPracticeSnapshots.set(
      sessionKey,
      snapshotJson,
    );
  }

  const workSessionIds = new Set(
    state.work_sessions.map((session) => session.id),
  );

  for (const event of state.task_events) {
    if (
      event.event_type === "work_session" &&
      (
        !event.work_session_id ||
        !workSessionIds.has(event.work_session_id)
      )
    ) {
      throw new StudyStorageError(
        "invalid-event",
        "Every work_session event must reference a stored WorkSession.",
      );
    }
  }

  /*
   * Gate attempts from the same session must share exactly one
   * selected-task snapshot. This prevents the gate definition
   * from changing halfway through a session.
   */
  const gateSnapshots = new Map<string, string>();

  for (const event of state.task_events) {
    if (event.event_type !== "gate_attempt") {
      continue;
    }

    const sessionId = event.gate_session_id;

    if (!sessionId) {
      throw new StudyStorageError(
        "invalid-event",
        "Gate attempt is missing its session ID.",
      );
    }

    const snapshot = JSON.stringify(
      event.gate_selected_task_ids_snapshot,
    );

    const previous = gateSnapshots.get(sessionId);

    if (previous !== undefined && previous !== snapshot) {
      throw new StudyStorageError(
        "invalid-event",
        `Gate session "${sessionId}" contains conflicting selected-task snapshots.`,
      );
    }

    gateSnapshots.set(sessionId, snapshot);
  }

  for (const metric of state.weekly_metrics) {
    if (
      !Number.isSafeInteger(metric.week_number) ||
      metric.week_number < 1 ||
      !isDateOnly(metric.week_start) ||
      !isDateOnly(metric.week_end) ||
      !Array.isArray(metric.source_event_ids) ||
      !Array.isArray(metric.source_snapshot) ||
      (
        metric.trial_id !== undefined &&
        metric.trial_id !== null &&
        (typeof metric.trial_id !== "string" || !metric.trial_id.trim())
      )
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        "A weekly metrics snapshot has an invalid structure.",
      );
    }
  }

  const metricWeeks = state.weekly_metrics.map(
    (metric) =>
      `${metric.trial_id ?? "legacy-unassigned"}:${metric.week_number}:${metric.week_start}`,
  );

  if (new Set(metricWeeks).size !== metricWeeks.length) {
    throw new StudyStorageError(
      "duplicate-id",
      "Weekly metric snapshots must be unique per week and start date.",
    );
  }
}

function hasRequiredStateShape(
  value: unknown,
): value is StudyMvpState {
  if (!isRecord(value)) {
    return false;
  }

  if (value.schema_version !== STUDY_MVP_SCHEMA_VERSION) {
    return false;
  }

  const requiredArrays = [
    "courses",
    "units",
    "topics",
    "lectures",
    "retrieval_tasks",
    "review_events",
    "task_events",
    "work_sessions",
    "assignments",
    "exams",
    "weekly_metrics",
    "settings_change_history",
  ];

  if (
    !requiredArrays.every(
      (key) => Array.isArray(value[key]),
    )
  ) {
    return false;
  }

  if (
    value.daily_plan_history !== undefined &&
    !Array.isArray(value.daily_plan_history)
  ) {
    return false;
  }

  if (
    value.daily_plan_executions !== undefined &&
    !Array.isArray(value.daily_plan_executions)
  ) {
    return false;
  }

  if (!isRecord(value.settings)) {
    return false;
  }

  return true;
}

function preserveInvalidValue(
  rawValue: string,
  reason: "invalid-json" | "invalid-shape",
): void {
  preserveStoredValue(
    STUDY_MVP_STORAGE_KEY,
    rawValue,
    reason,
  );
}


/**
 * Reconstruct one legacy trial identity from the old settings fields.
 * Existing metrics deliberately remain unassigned.
 */
export function normalizeLegacyStudyTrialPeriods(
  state: StudyMvpState,
): StudyMvpState {
  const periods = state.trial_periods ?? [];
  const settings = state.settings;

  if (!Array.isArray(periods)) return state;

  if (
    state.current_trial_id &&
    periods.some((period) => period.id === state.current_trial_id)
  ) {
    return state;
  }

  const start = settings.trial_start_date;
  const end = settings.trial_end_date;
  const week4Start = settings.week4_evaluation_start;
  const week4End = settings.week4_evaluation_end;

  const datesAreComplete =
    isDateOnly(start) &&
    isDateOnly(end) &&
    isDateOnly(week4Start) &&
    isDateOnly(week4End) &&
    end === addCalendarDays(start, 27) &&
    week4Start === addCalendarDays(start, 21) &&
    week4End === end;

  if (!datesAreComplete) {
    return {
      ...state,
      trial_periods: periods,
      current_trial_id: state.current_trial_id ?? null,
    };
  }

  const matching = periods.find(
    (period) =>
      period.start_date === start &&
      period.end_date === end,
  );

  if (matching) {
    return {
      ...state,
      trial_periods: periods,
      current_trial_id: matching.id,
    };
  }

  if (periods.length > 0) {
    return {
      ...state,
      trial_periods: periods,
      current_trial_id: null,
    };
  }

  const audit = state.settings_change_history.find(
    (record) =>
      record.new_values.trial_start_date === start &&
      record.new_values.trial_end_date === end,
  );

  const legacyPeriod: import("./types").StudyTrialPeriod = {
    id: `legacy-trial-${start}`,
    start_date: start,
    end_date: end,
    week4_evaluation_start: week4Start,
    week4_evaluation_end: week4End,
    created_at: audit?.changed_at ?? `${start}T00:00:00.000Z`,
    source: "legacy",
    engine_version: settings.engine_version,
    creation_reason: audit?.reason ?? "Reconstructed from legacy trial settings; original trial identity was not recorded.",
  };

  return {
    ...state,
    trial_periods: [legacyPeriod],
    current_trial_id: legacyPeriod.id,
  };
}

export function getStudyTrialPeriods(
  state: StudyMvpState,
): import("./types").StudyTrialPeriod[] {
  return normalizeLegacyStudyTrialPeriods(state).trial_periods ?? [];
}

export function getCurrentStudyTrialPeriod(
  state: StudyMvpState,
): import("./types").StudyTrialPeriod | null {
  const normalized = normalizeLegacyStudyTrialPeriods(state);
  const id = normalized.current_trial_id;
  if (!id) return null;

  return (normalized.trial_periods ?? []).find(
    (period) => period.id === id,
  ) ?? null;
}

function parseState(
  rawValue: string,
): StudyMvpState {
  let parsed: unknown;

  try {
    parsed = JSON.parse(rawValue);
  } catch {
    preserveInvalidValue(rawValue, "invalid-json");

    throw new StudyStorageError(
      "invalid-json",
      "Study MVP data is malformed. A recovery copy was preserved; the stored data has not been overwritten.",
    );
  }

  if (!hasRequiredStateShape(parsed)) {
    preserveInvalidValue(rawValue, "invalid-shape");

    throw new StudyStorageError(
      "invalid-shape",
      "Study MVP data has an invalid structure. A recovery copy was preserved; the stored data has not been overwritten.",
    );
  }

    let normalizedState: StudyMvpState;

  try {
    normalizedState = normalizeLegacyStudyTrialPeriods(
      normalizeLegacyDailyPlanExecutions(parsed),
    );
    assertStudyStateIntegrity(normalizedState);
  } catch (error) {
    preserveInvalidValue(rawValue, "invalid-shape");

    throw new StudyStorageError(
      "invalid-shape",
      `Study MVP integrity validation failed. The original data was preserved. ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return normalizedState;
}

export function createDefaultSettings(
  timezone = resolveTimezone(),
): StudySettings {
  return {
    timezone,
    active_academic_year: null,
    active_academic_semester: null,

    study_days: [1, 2, 3, 4, 5, 6],
    rest_day: 0,

    daily_budget_min: 180,
    review_reserve_min: 30,
    min_mixed_practice_min: 10,

    mixed_practice_target_mon_wed: 30,
    mixed_practice_target_thu_fri: 25,

    repair_recovery_cap_min: 30,
    recovery_block_min: 25,

    default_assignment_session_target_min: 30,

    intervals_days: [1, 3, 7, 14, 30],
    gate_threshold_pct: 60,
    defer_limit: 3,
    skip_rate_threshold_pct_p45: 15,

    trial_start_date: null,
    trial_end_date: null,

    last_final_exam_date: null,

    week4_evaluation_start: null,
    week4_evaluation_end: null,

    engine_version: "1.2.0",
    engine_change_history: [],
  };
}

export function createEmptyStudyState(
  options: CreateStudyStateOptions = {},
): StudyMvpState {
  const now =
    options.now ?? new Date().toISOString();

  if (!hasTimezone(now)) {
    throw new StudyStorageError(
      "invalid-shape",
      "The Study state creation timestamp must include a timezone.",
    );
  }

  return {
    schema_version: STUDY_MVP_SCHEMA_VERSION,

    courses: [],
    units: [],
    topics: [],
    lectures: [],
    retrieval_tasks: [],

    review_events: [],
    task_events: [],
    work_sessions: [],

    assignments: [],
    exams: [],

    settings: createDefaultSettings(
      options.timezone ?? resolveTimezone(),
    ),

    weekly_metrics: [],
    trial_periods: [],
    current_trial_id: null,
    settings_change_history: [],
    daily_plan_history: [],
    daily_plan_executions: [],
  };
}


/**
 * Remove only the untouched demo scaffold created by the former onboarding
 * action. Any edited catalogue or associated learning history is preserved.
 */
export function removeUnusedStarterScaffold(
  state: StudyMvpState,
): StudyMvpState {
  const expectedCourses = [
    { name: "Course I", code: "C1", color: "#557C8A" },
    { name: "Course II", code: "C2", color: "#A46D51" },
    { name: "Course III", code: "C3", color: "#71845C" },
    { name: "Course IV", code: "C4", color: "#8173A5" },
  ];
  const letters = "abcdefghijkl";

  const exactCourses = state.courses.length === expectedCourses.length &&
    expectedCourses.every((expected, index) => {
      const course = state.courses[index];
      return course.name === expected.name &&
        course.code === expected.code &&
        course.color === expected.color;
    });

  const exactUnits = state.units.length === 12 &&
    state.courses.every((course, courseIndex) =>
      state.units
        .filter((unit) => unit.course_id === course.id)
        .every((unit, offset) => {
          const letterIndex = courseIndex * 3 + offset;
          return unit.code === letters[letterIndex] &&
            unit.name === `Unit ${letters[letterIndex]}` &&
            unit.order_index === offset + 1;
        }) &&
      state.units.filter((unit) => unit.course_id === course.id).length === 3,
    );

  const hasLearningRecords =
    state.topics.length > 0 ||
    state.lectures.length > 0 ||
    state.retrieval_tasks.length > 0 ||
    state.review_events.length > 0 ||
    state.task_events.length > 0 ||
    state.work_sessions.length > 0 ||
    state.assignments.length > 0 ||
    state.exams.length > 0 ||
    state.weekly_metrics.length > 0 ||
    state.settings_change_history.length > 0 ||
    (state.settings.engine_change_history?.length ?? 0) > 0 ||
    (state.daily_plan_history?.length ?? 0) > 0 ||
    (state.daily_plan_executions?.length ?? 0) > 0;

  if (!exactCourses || !exactUnits || hasLearningRecords) return state;
  return { ...state, courses: [], units: [] };
}

export function loadStudyMvpState(
  storage: StorageLike = browserStorage(),
): StudyMvpState {
  const raw = storage.getItem(STUDY_MVP_STORAGE_KEY);

  if (raw === null) {
    return createEmptyStudyState();
  }

  return parseState(raw);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }

  const object = value as Record<string, unknown>;

  return `{${Object.keys(object)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableJson(object[key])}`,
    )
    .join(",")}}`;
}

function assertAppendOnlyHistory<T>(
  previous: readonly T[],
  next: readonly T[],
  label: string,
): void {
  if (next.length < previous.length) {
    throw new StudyStorageError(
      "immutable-history",
      `${label} is append-only; existing records cannot be deleted.`,
    );
  }

  for (let index = 0; index < previous.length; index += 1) {
    if (
      stableJson(previous[index]) !==
      stableJson(next[index])
    ) {
      throw new StudyStorageError(
        "immutable-history",
        `${label} is immutable; record at index ${index} cannot be changed.`,
      );
    }
  }
}

function assertStableEntityIds<T extends { id: string }>(
  previous: readonly T[],
  next: readonly T[],
  label: string,
): void {
  const nextById = new Map(
    next.map((entity) => [entity.id, entity]),
  );

  for (const entity of previous) {
    const replacement = nextById.get(entity.id);

    if (!replacement) {
      throw new StudyStorageError(
        "immutable-history",
        `${label} "${entity.id}" cannot be deleted; archive it instead.`,
      );
    }

    if (replacement.id !== entity.id) {
      throw new StudyStorageError(
        "immutable-history",
        `${label} IDs must remain stable.`,
      );
    }
  }
}

function assertReviewIdentity(
  previous: readonly ReviewEvent[],
  next: readonly ReviewEvent[],
): void {
  const nextById = new Map(
    next.map((review) => [review.id, review]),
  );

  for (const oldReview of previous) {
    const newReview = nextById.get(oldReview.id);

    if (!newReview) {
      throw new StudyStorageError(
        "immutable-history",
        `ReviewEvent "${oldReview.id}" cannot be deleted.`,
      );
    }

    const immutableFields: Array<keyof ReviewEvent> = [
      "id",
      "topic_id",
      "stage",
      "event_kind",
      "holds_stage",
      "selected_task_ids",
      "source_review_id",
      "intended_due_date",
      "priority_at_scheduling",
      "moved_from_sunday",
    ];

    for (const field of immutableFields) {
      if (
        stableJson(oldReview[field]) !==
        stableJson(newReview[field])
      ) {
        throw new StudyStorageError(
          "immutable-history",
          `ReviewEvent "${oldReview.id}" cannot change immutable field "${field}".`,
        );
      }
    }

    if (
      oldReview.completed_at !== null &&
      (
        oldReview.completed_at !== newReview.completed_at ||
        oldReview.overall_result !== newReview.overall_result ||
        oldReview.yellow_gap_severity !== newReview.yellow_gap_severity
      )
    ) {
      throw new StudyStorageError(
        "immutable-history",
        `Completed ReviewEvent "${oldReview.id}" cannot have its terminal result rewritten.`,
      );
    }
  }
}

function assertReferencedQuestionContentImmutable(
  previous: StudyMvpState,
  next: StudyMvpState,
): void {
  const referencedIds = new Set<string>();

  for (const review of previous.review_events) {
    for (const id of review.selected_task_ids) referencedIds.add(id);
  }
  for (const event of previous.task_events) {
    if (event.retrieval_task_id) referencedIds.add(event.retrieval_task_id);
    for (const id of event.review_selected_task_ids_snapshot ?? []) referencedIds.add(id);
    for (const id of event.gate_selected_task_ids_snapshot ?? []) referencedIds.add(id);
    for (const id of event.guided_practice_selected_task_ids_snapshot ?? []) referencedIds.add(id);
  }

  const nextById = new Map(next.retrieval_tasks.map((task) => [task.id, task]));
  const immutableFields = [
    "topic_id",
    "prompt",
    "expected_answer_criteria",
    "task_type",
    "purpose",
    "version_number",
    "supersedes_task_id",
  ] as const;

  for (const oldTask of previous.retrieval_tasks) {
    if (!referencedIds.has(oldTask.id)) continue;
    const replacement = nextById.get(oldTask.id);
    if (!replacement) continue; // Stable-ID checks report deletion with the canonical error.

    for (const field of immutableFields) {
      if (stableJson(oldTask[field]) !== stableJson(replacement[field])) {
        throw new StudyStorageError(
          "immutable-history",
          `RetrievalTask "${oldTask.id}" is referenced by a saved session or attempt and cannot change "${field}". Create a new question version instead.`,
        );
      }
    }
  }
}

function assertSafeStateReplacement(
  previous: StudyMvpState,
  next: StudyMvpState,
): void {
  assertAppendOnlyHistory(
    previous.task_events,
    next.task_events,
    "TaskEvent history",
  );

  assertAppendOnlyHistory(
    previous.work_sessions,
    next.work_sessions,
    "WorkSession history",
  );

  assertAppendOnlyHistory(
    previous.weekly_metrics,
    next.weekly_metrics,
    "Weekly metrics snapshots",
  );

  assertAppendOnlyHistory(
    previous.trial_periods ?? [],
    next.trial_periods ?? [],
    "Trial period history",
  );

  assertAppendOnlyHistory(
    previous.daily_plan_history ?? [],
    next.daily_plan_history ?? [],
    "Daily plan history",
  );

  assertAppendOnlyHistory(
    previous.settings_change_history,
    next.settings_change_history,
    "Settings change history",
  );

  assertAppendOnlyHistory(
    previous.settings.engine_change_history,
    next.settings.engine_change_history,
    "Engine change history",
  );

  assertStableEntityIds(previous.courses, next.courses, "Course");
  assertStableEntityIds(previous.units, next.units, "Unit");
  assertStableEntityIds(previous.topics, next.topics, "Topic");
  assertStableEntityIds(previous.lectures, next.lectures, "Lecture");
  assertStableEntityIds(
    previous.retrieval_tasks,
    next.retrieval_tasks,
    "RetrievalTask",
  );
  assertReferencedQuestionContentImmutable(previous, next);

  assertStableEntityIds(
    previous.review_events,
    next.review_events,
    "ReviewEvent",
  );

  assertStableEntityIds(
    previous.assignments,
    next.assignments,
    "Assignment",
  );

  assertStableEntityIds(previous.exams, next.exams, "Exam");

  assertReviewIdentity(
    previous.review_events,
    next.review_events,
  );
}

/**
 * Save an existing state without allowing event or metrics history
 * to be rewritten. Use updateStudyMvpState for ordinary mutations.
 */
export function saveStudyMvpState(
  next: StudyMvpState,
  storage: StorageLike = browserStorage(),
): void {
  assertStudyStateIntegrity(next);

  const raw = storage.getItem(STUDY_MVP_STORAGE_KEY);

  if (raw !== null) {
    const previous = parseState(raw);
    assertSafeStateReplacement(previous, next);
  }

  /*
   * One localStorage value is replaced atomically by the browser.
   * A thrown quota/security error propagates; it is never ignored.
   */
  storage.setItem(
    STUDY_MVP_STORAGE_KEY,
    JSON.stringify(next),
  );
}

/**
 * Reversibly archive or restore a course.
 *
 * Pass an ISO timestamp to archive it, or null to restore it.
 * All associated catalog and historical records remain unchanged.
 */
export function setCourseArchivedAt(
  state: StudyMvpState,
  courseId: EntityId,
  archivedAt: ISODateTime | null,
): StudyMvpState {
  if (archivedAt !== null && !hasTimezone(archivedAt)) {
    throw new StudyStorageError(
      "invalid-shape",
      "Course archive timestamp must be a valid ISO 8601 timestamp with a timezone.",
    );
  }

  const course = state.courses.find(
    (item) => item.id === courseId,
  );

  if (!course) {
    throw new StudyStorageError(
      "invalid-shape",
      `Course "${courseId}" was not found.`,
    );
  }

  if ((course.archived_at ?? null) === archivedAt) {
    return state;
  }

  return {
    ...state,
    courses: state.courses.map((item) =>
      item.id === courseId
        ? { ...item, archived_at: archivedAt }
        : item,
    ),
  };
}

/**
 * Explicitly replace the local Study state after preserving its exact
 * previous value under a separate recovery key.
 *
 * If preserving the recovery copy fails, the original state is untouched.
 */
export function replaceStudyMvpStateWithRecovery(
  next: StudyMvpState,
  storage: StorageLike = browserStorage(),
): void {
  assertStudyStateIntegrity(next);

  const raw = storage.getItem(STUDY_MVP_STORAGE_KEY);

  if (raw !== null) {
    const baseKey =
      `${STUDY_MVP_STORAGE_KEY}.recovery.${Date.now()}`;
    let recoveryKey = baseKey;
    let suffix = 1;

    while (storage.getItem(recoveryKey) !== null) {
      recoveryKey = `${baseKey}.${suffix}`;
      suffix += 1;
    }

    storage.setItem(
      recoveryKey,
      JSON.stringify({
        format: "personal-assistant-study-mvp-local-recovery",
        saved_at: new Date().toISOString(),
        original_storage_key: STUDY_MVP_STORAGE_KEY,
        raw_value: raw,
      }),
    );
  }

  storage.setItem(
    STUDY_MVP_STORAGE_KEY,
    JSON.stringify(next),
  );
}

export function updateStudyMvpState(
  updater: (current: StudyMvpState) => StudyMvpState,
  storage: StorageLike = browserStorage(),
): StudyMvpState {
  const current = loadStudyMvpState(storage);
  const next = updater(current);

  if (next === current) {
    return current;
  }

  saveStudyMvpState(next, storage);

  return next;
}

/**
 * Append immutable TaskEvents. Replaying an identical event ID with
 * identical payload is idempotent. Reusing an event ID for different
 * evidence is rejected.
 */
export function appendTaskEvents(
  incoming: readonly TaskEvent[],
  storage: StorageLike = browserStorage(),
): StudyMvpState {
  for (const event of incoming) {
    validateTaskEventShape(event);
  }

  return updateStudyMvpState((current) => {
    const byId = new Map(
      current.task_events.map((event) => [event.id, event]),
    );

    const additions: TaskEvent[] = [];

    for (const event of incoming) {
      const existing = byId.get(event.id);

      if (existing) {
        if (stableJson(existing) !== stableJson(event)) {
          throw new StudyStorageError(
            "immutable-history",
            `TaskEvent ID "${event.id}" already exists with different evidence.`,
          );
        }

        continue;
      }

      additions.push(event);
      byId.set(event.id, event);
    }

    if (additions.length === 0) {
      return current;
    }

    return {
      ...current,
      task_events: [
        ...current.task_events,
        ...additions,
      ],
    };
  }, storage);
}

/**
 * Persist a WorkSession and its event together.
 *
 * A caller must supply an explicit, truthful actual duration.
 * Partial work sessions never imply assignment completion,
 * gate completion, or corrective readiness.
 */
export function recordWorkSession(
  session: WorkSession,
  event: TaskEvent,
  storage: StorageLike = browserStorage(),
): StudyMvpState {
  if (
    !isNonEmptyString(session.id) ||
    !isNonEmptyString(session.subject_id) ||
    !isPositiveNumber(session.planned_duration_min) ||
    !isPositiveNumber(session.actual_duration_min) ||
    !hasTimezone(session.logged_at)
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "WorkSession requires IDs, positive planned and actual durations, and a timestamp with timezone.",
    );
  }

  if (
    event.event_type !== "work_session" ||
    event.work_session_id !== session.id ||
    event.subject_id !== session.subject_id ||
    event.actual_duration_min !== session.actual_duration_min ||
    event.result !== null
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "WorkSession and TaskEvent do not describe the same completed work session.",
    );
  }

    if (
    event.subject_type !== (
      session.subject_type === "initial_learning"
        ? "initial_learning"
        : session.subject_type === "assignment"
          ? "assignment"
                  : (
              session.subject_type === "corrective" ||
              session.subject_type === "recovery"
            )
            ? "corrective_task"
          : session.subject_type === "mixed_practice"
            ? "mixed_practice"
            : session.subject_type === "sampler"
              ? "sampler"
              : "topic_consolidation"
    )
  ) {
    throw new StudyStorageError(
      "invalid-event",
      "WorkSession subject type does not match its TaskEvent.",
    );
  }

  validateTaskEventShape(event);

  return updateStudyMvpState((current) => {
    const existingSession = current.work_sessions.find(
      (item) => item.id === session.id,
    );

    const existingEvent = current.task_events.find(
      (item) => item.id === event.id,
    );

    if (existingSession) {
      if (stableJson(existingSession) !== stableJson(session)) {
        throw new StudyStorageError(
          "immutable-history",
          `WorkSession "${session.id}" already exists with different data.`,
        );
      }

      if (
        !existingEvent ||
        stableJson(existingEvent) !== stableJson(event)
      ) {
        throw new StudyStorageError(
          "immutable-history",
          "An existing WorkSession must retain its matching immutable TaskEvent.",
        );
      }

      return current;
    }

    if (existingEvent) {
      throw new StudyStorageError(
        "immutable-history",
        `TaskEvent "${event.id}" already exists without this WorkSession.`,
      );
    }

    const next: StudyMvpState = {
      ...current,
      work_sessions: [
        ...current.work_sessions,
        session,
      ],
      task_events: [
        ...current.task_events,
        event,
      ],
    };

    return next;
  }, storage);
}

/**
 * Snapshot one completed evaluation period. A previously stored
 * week cannot be replaced with recalculated metrics.
 */
export function appendWeeklyMetricsSnapshot(
  snapshot: WeekMetrics,
  storage: StorageLike = browserStorage(),
): StudyMvpState {
  return updateStudyMvpState((current) => {
    const alreadyExists = current.weekly_metrics.some(
      (metric) =>
        (metric.trial_id ?? null) === (snapshot.trial_id ?? null) &&
        metric.week_number === snapshot.week_number &&
        metric.week_start === snapshot.week_start,
    );

    if (alreadyExists) {
      const existing = current.weekly_metrics.find(
        (metric) =>
          (metric.trial_id ?? null) === (snapshot.trial_id ?? null) &&
          metric.week_number === snapshot.week_number &&
          metric.week_start === snapshot.week_start,
      )!;

      if (stableJson(existing) === stableJson(snapshot)) {
        return current;
      }

      throw new StudyStorageError(
        "immutable-history",
        `Metrics snapshot for Week ${snapshot.week_number} already exists and cannot be rewritten.`,
      );
    }

    return {
      ...current,
      weekly_metrics: [
        ...current.weekly_metrics,
        snapshot,
      ],
    };
  }, storage);
}

const LOCKED_TRIAL_ENGINE_SETTINGS = new Set<
  keyof StudySettings
>([
  "study_days",
  "rest_day",
  "daily_budget_min",
  "review_reserve_min",
  "min_mixed_practice_min",
  "mixed_practice_target_mon_wed",
  "mixed_practice_target_thu_fri",
  "repair_recovery_cap_min",
  "recovery_block_min",
  "default_assignment_session_target_min",
  "intervals_days",
  "gate_threshold_pct",
  "last_final_exam_date",
  "defer_limit",
  "skip_rate_threshold_pct_p45",
]);

export interface ApprovedEngineBugFix {
  bug: string;
  why_trial_could_not_continue: string;
  change: string;
  newVersion: string;
}

export interface StudyTrialReadinessConfirmation {
  backupReviewed: boolean;
  preparationReviewed: boolean;
  metricsAndPlannerVerified: boolean;
  phoneAndRecoveryVerified: boolean;
}

export interface StudySettingsChangeOptions {
  now?: ISODateTime;
  idFactory?: (prefix: string) => EntityId;
  approvedEngineBugFix?: ApprovedEngineBugFix;
}

export interface StudyTrialStartOptions extends StudySettingsChangeOptions {
  /** All four manual checks are required to start a real trial. */
  trialReadinessConfirmation: StudyTrialReadinessConfirmation;
}

/**
 * Apply an audited settings change to a supplied state without writing
 * to browser storage. Cloud-backed callers persist the returned state
 * through their normal state persistence path.
 */
export function applyStudySettingsChange(
  current: StudyMvpState,
  patch: Partial<StudySettings>,
  reason: string,
  options: StudySettingsChangeOptions = {},
): StudyMvpState {
  const cleanReason = reason.trim();

  if (!cleanReason) {
    throw new StudyStorageError(
      "invalid-shape",
      "Settings changes require an audit reason.",
    );
  }

  const now = options.now ?? new Date().toISOString();
  const idFactory = options.idFactory ?? defaultIdFactory;

  if (!hasTimezone(now)) {
    throw new StudyStorageError(
      "invalid-shape",
      "Settings changes require an ISO 8601 timestamp with timezone.",
    );
  }

  const changedFields = (
    Object.keys(patch) as Array<keyof StudySettings>
  ).filter(
    (key) =>
      stableJson(current.settings[key]) !==
      stableJson(patch[key]),
  );

  if (changedFields.length === 0) return current;

  const localDate = localDateOfTimestamp(
    now,
    current.settings.timezone,
  );

  const trialActive =
    current.settings.trial_start_date !== null &&
    current.settings.trial_end_date !== null &&
    localDate >= current.settings.trial_start_date &&
    localDate <= current.settings.trial_end_date;

  const lockedChangedFields = changedFields.filter(
    (field) => LOCKED_TRIAL_ENGINE_SETTINGS.has(field),
  );

  const bugFix = options.approvedEngineBugFix;

  if (trialActive && lockedChangedFields.length > 0) {
    if (!bugFix) {
      throw new StudyStorageError(
        "immutable-history",
        `The engine is frozen during the trial. Locked settings cannot change: ${lockedChangedFields.join(", ")}.`,
      );
    }

    if (
      !bugFix.bug.trim() ||
      !bugFix.why_trial_could_not_continue.trim() ||
      !bugFix.change.trim() ||
      !bugFix.newVersion.trim()
    ) {
      throw new StudyStorageError(
        "invalid-shape",
        "An approved in-trial engine fix requires the bug, reason the trial cannot continue, change description, and new version.",
      );
    }
  }

  const previousValues: Partial<StudySettings> = {};
  const newValues: Partial<StudySettings> = {};

  for (const field of changedFields) {
    (previousValues as Record<string, unknown>)[field] =
      structuredClone(current.settings[field]);

    (newValues as Record<string, unknown>)[field] =
      structuredClone(patch[field]);
  }

  let nextSettings: StudySettings = {
    ...current.settings,
    ...patch,
  };

  let engineChangeHistory = current.settings.engine_change_history;

  if (trialActive && lockedChangedFields.length > 0 && bugFix) {
    const record: EngineChangeRecord = {
      id: idFactory("engine-change"),
      date: now,
      previous_version: current.settings.engine_version,
      new_version: bugFix.newVersion,
      bug: bugFix.bug.trim(),
      why_trial_could_not_continue:
        bugFix.why_trial_could_not_continue.trim(),
      change: bugFix.change.trim(),
    };

    engineChangeHistory = [...engineChangeHistory, record];

    nextSettings = {
      ...nextSettings,
      engine_version: bugFix.newVersion,
      engine_change_history: engineChangeHistory,
    };
  }

  const auditRecord: SettingsChangeRecord = {
    id: idFactory("settings-change"),
    changed_at: now,
    reason: cleanReason,
    changed_fields: changedFields.map(String),
    previous_values: previousValues,
    new_values: newValues,
  };

  const next: StudyMvpState = {
    ...current,
    settings: nextSettings,
    settings_change_history: [
      ...current.settings_change_history,
      auditRecord,
    ],
  };

  assertStudyStateIntegrity(next);
  return next;
}

/**
 * Build a new Study state for the user-confirmed trial start.
 * Calculates all four trial dates and records the change
 * through the standard settings audit mechanism.
 *
 * This function does not persist anything.
 */
export function startStudyTrial(
  current: StudyMvpState,
  startDate: ISODate,
  today: ISODate,
  options: StudyTrialStartOptions,
): StudyMvpState {
  if (!isDateOnly(startDate) || !isDateOnly(today)) {
    throw new StudyStorageError(
      "invalid-shape",
      "Trial dates must be valid ISO calendar dates.",
    );
  }

  if (startDate > today) {
    throw new StudyStorageError(
      "invalid-shape",
      "Future dates cannot start the trial yet.",
    );
  }

  const readiness = options.trialReadinessConfirmation;
  if (
    !readiness ||
    readiness.backupReviewed !== true ||
    readiness.preparationReviewed !== true ||
    readiness.metricsAndPlannerVerified !== true ||
    readiness.phoneAndRecoveryVerified !== true
  ) {
    throw new StudyStorageError(
      "invalid-shape",
      "The trial cannot start until the user confirms the backup/evidence, preparation, metrics/planner, and phone/persistence/recovery readiness checks.",
    );
  }

  const normalized = normalizeLegacyStudyTrialPeriods(current);
  const periods = normalized.trial_periods ?? [];

  const hasConfiguredDates = [
    normalized.settings.trial_start_date,
    normalized.settings.trial_end_date,
    normalized.settings.week4_evaluation_start,
    normalized.settings.week4_evaluation_end,
  ].some((value) => value !== null);

  if (periods.length === 0 && hasConfiguredDates) {
    throw new StudyStorageError(
      "immutable-history",
      "Existing trial dates are incomplete or cannot be safely attributed. Review them before starting another trial.",
    );
  }

  const latestPeriod = [...periods].sort(
    (left, right) => right.end_date.localeCompare(left.end_date),
  )[0];

  if (latestPeriod) {
    if (today <= latestPeriod.end_date) {
      throw new StudyStorageError(
        "immutable-history",
        "The previous trial has not finished. A new trial cannot overlap it.",
      );
    }

    if (startDate <= latestPeriod.end_date) {
      throw new StudyStorageError(
        "invalid-shape",
        "A new trial must start after the previous trial's end date.",
      );
    }

    const configuredPeriodMatches =
      normalized.settings.trial_start_date === latestPeriod.start_date &&
      normalized.settings.trial_end_date === latestPeriod.end_date;

    if (hasConfiguredDates && !configuredPeriodMatches) {
      throw new StudyStorageError(
        "immutable-history",
        "Configured trial dates do not match the latest recorded period.",
      );
    }
  }

  const now = options.now ?? new Date().toISOString();
  const idFactory = options.idFactory ?? defaultIdFactory;
  const trialId = idFactory("trial");

  if (!trialId || periods.some((period) => period.id === trialId)) {
    throw new StudyStorageError(
      "duplicate-id",
      "A unique trial ID could not be generated.",
    );
  }

  const endDate = addCalendarDays(startDate, 27);
  const weekFourStart = addCalendarDays(startDate, 21);

  const auditedState = applyStudySettingsChange(
    normalized,
    {
      trial_start_date: startDate,
      trial_end_date: endDate,
      week4_evaluation_start: weekFourStart,
      week4_evaluation_end: endDate,
    },
    `User-confirmed the actual first-use date ${startDate}; readiness checks were complete as attested by the user, including backup/evidence review, topic/question preparation, metrics/planner acceptance, and phone/persistence/recovery checks before starting the four-week Study MVP trial.`,
    options,
  );

  const period: import("./types").StudyTrialPeriod = {
    id: trialId,
    start_date: startDate,
    end_date: endDate,
    week4_evaluation_start: weekFourStart,
    week4_evaluation_end: endDate,
    created_at: now,
    source: "user_confirmed",
    engine_version: auditedState.settings.engine_version,
    creation_reason: `User-confirmed the actual first-use date ${startDate} and attested that the pre-trial readiness checks were complete.`,
  };

  return {
    ...auditedState,
    trial_periods: [...periods, period],
    current_trial_id: trialId,
  };
}

/**
 * Browser-storage wrapper retained for existing local callers and tests.
 */
export function changeStudySettings(
  patch: Partial<StudySettings>,
  reason: string,
  options: StudySettingsChangeOptions = {},
  storage: StorageLike = browserStorage(),
): StudyMvpState {
  return updateStudyMvpState(
    (current) =>
      applyStudySettingsChange(current, patch, reason, options),
    storage,
  );
}

/**
 * A manually configured final date takes precedence. Otherwise use
 * the latest recorded final examination, as specified in MVP v1.2.
 */
export function getLastFinalExamDate(
  state: StudyMvpState,
): ISODate | null {
  if (state.settings.last_final_exam_date) {
    return state.settings.last_final_exam_date;
  }

  const finals = state.exams.filter(
    (exam) => exam.type === "final",
  );

  if (finals.length === 0) {
    return null;
  }

  return finals.reduce(
    (latest, exam) =>
      exam.date > latest ? exam.date : latest,
    finals[0].date,
  );
}

/**
 * Return a JSON export without exposing mutable references to callers.
 */
export function exportStudyMvpJSON(
  state: StudyMvpState,
): string {
  assertStudyStateIntegrity(state);

  return JSON.stringify(
    structuredClone(state),
    null,
    2,
  );
}
