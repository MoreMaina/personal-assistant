import { describe, expect, it } from "vitest";
import { buildStudyDailyPlan } from "./dashboard";
import {
  appendDailyPlanSnapshot,
  completeDailyPlanItem,
  getNextInitialLearningItem,
} from "./dailyPlanHistory";
import {
  createEmptyStudyState,
  normalizeLegacyDailyPlanExecutions,
} from "./storage";
import type { PlannedItem } from "./dailyPlanner";
import type { DailyPlanExecution } from "./types";

const SAVED_AT = "2026-10-26T08:00:00.000+03:00";

function fixtureState() {
  return createEmptyStudyState({
    now: SAVED_AT,
    timezone: "Africa/Nairobi",
  });
}

function initialLearningItem(
  id: string,
  subjectId: string,
  minutes: number,
): PlannedItem {
  return {
    id,
    subject_id: subjectId,
    kind: "initial_learning",
    subject_type: "initial_learning",
    review_event_id: null,
    priority: 2,
    priority_at_scheduling: null,
    intended_due_date: null,
    current_due_date: null,
    defer_count: 0,
    estimated_minutes: minutes,
    allocated_minutes: minutes,
    remaining_minutes: minutes,
    selected_question_ids: [],
    allocated_question_ids: [],
    remaining_question_ids: [],
    analysis_minutes: 0,
    disposition: null,
    category: null,
    reason: null,
    re_entry_condition: null,
    forced_disposition: null,
    decision_source: null,
    decision_required: false,
    cap_override_used: false,
  };
}

function savedPlanWithTwoInitialLearningItems() {
  const state = fixtureState();
  const plan = buildStudyDailyPlan(state, "2026-10-26").plan;
  const items = [
    initialLearningItem("initial-learning-one", "topic-one", 20),
    initialLearningItem("initial-learning-two", "topic-two", 25),
  ];
  const multiTopicPlan = {
    ...plan,
    items,
    allocated_minutes: 45,
    remaining_budget_minutes: plan.budget_minutes - 45,
  };

  return appendDailyPlanSnapshot(state, multiTopicPlan, SAVED_AT);
}

describe("saved daily plan snapshots", () => {
  it("appends sequential versions for an explicitly replanned day", () => {
    const state = fixtureState();
    const plan = buildStudyDailyPlan(state, "2026-10-26").plan;
    const first = appendDailyPlanSnapshot(state, plan, SAVED_AT);
    const second = appendDailyPlanSnapshot(
      first.state,
      plan,
      "2026-10-26T09:00:00.000+03:00",
    );

    expect(first.snapshot).toMatchObject({
      id: "daily-plan-2026-10-26-v1",
      date: "2026-10-26",
      version: 1,
    });
    expect(second.snapshot).toMatchObject({
      id: "daily-plan-2026-10-26-v2",
      date: "2026-10-26",
      version: 2,
    });
    expect(second.state.daily_plan_history).toHaveLength(2);
    expect(second.state.daily_plan_history?.[0]).toEqual(first.snapshot);
    expect(state.daily_plan_history).toEqual([]);
  });

  it("starts version 1 for a new Study day", () => {
    const state = fixtureState();
    const firstPlan = buildStudyDailyPlan(state, "2026-10-26").plan;
    const nextPlan = buildStudyDailyPlan(state, "2026-10-27").plan;
    const first = appendDailyPlanSnapshot(state, firstPlan, SAVED_AT);
    const nextDay = appendDailyPlanSnapshot(
      first.state,
      nextPlan,
      "2026-10-27T08:00:00.000+03:00",
    );

    expect(nextDay.snapshot.version).toBe(1);
    expect(nextDay.snapshot.date).toBe("2026-10-27");
    expect(nextDay.state.daily_plan_history).toHaveLength(2);
  });

  it("supports a rest-day snapshot with no work items", () => {
    const state = fixtureState();
    const restPlan = buildStudyDailyPlan(state, "2026-10-25").plan;

    expect(restPlan.items).toHaveLength(0);
    const result = appendDailyPlanSnapshot(state, restPlan, SAVED_AT);
    expect(result.snapshot.plan.items).toHaveLength(0);
  });

  it("completes Initial Learning items independently and closes the section only after the last item", () => {
    const saved = savedPlanWithTwoInitialLearningItems();

    expect(
      getNextInitialLearningItem(saved.snapshot)?.id,
    ).toBe("initial-learning-one");

    const afterFirst = completeDailyPlanItem(
      saved.state,
      saved.snapshot.id,
      "initial-learning-one",
      "2026-10-26T09:00:00.000+03:00",
    );
    const firstExecution = afterFirst.daily_plan_executions?.[0];

    expect(firstExecution?.completed_item_ids).toEqual([
      "initial-learning-one",
    ]);
    expect(firstExecution?.completed_section_ids).not.toContain(
      "initial_learning",
    );
    expect(
      getNextInitialLearningItem(saved.snapshot, firstExecution),
    ).toMatchObject({ id: "initial-learning-two" });
    expect(saved.state.daily_plan_executions).toHaveLength(0);

    const afterSecond = completeDailyPlanItem(
      afterFirst,
      saved.snapshot.id,
      "initial-learning-two",
      "2026-10-26T09:30:00.000+03:00",
    );
    const finalExecution = afterSecond.daily_plan_executions?.[0];

    expect(finalExecution?.completed_item_ids).toEqual([
      "initial-learning-one",
      "initial-learning-two",
    ]);
    expect(finalExecution?.completed_section_ids).toContain(
      "initial_learning",
    );
    expect(
      getNextInitialLearningItem(saved.snapshot, finalExecution),
    ).toBeNull();
  });

  it("preserves partial and complete legacy item-level progress", () => {
    const saved = savedPlanWithTwoInitialLearningItems();
    const legacyExecution = {
      id: "legacy-execution",
      date: saved.snapshot.date,
      plan_snapshot_id: saved.snapshot.id,
      completed_item_ids: ["initial-learning-one"],
      updated_at: SAVED_AT,
    } as unknown as DailyPlanExecution;
    const partialLegacyState = {
      ...saved.state,
      daily_plan_executions: [legacyExecution],
    };

    const normalizedPartial = normalizeLegacyDailyPlanExecutions(
      partialLegacyState,
    );
    const partialExecution = normalizedPartial.daily_plan_executions?.[0];

    expect(partialExecution?.completed_item_ids).toEqual([
      "initial-learning-one",
    ]);
    expect(partialExecution?.completed_section_ids).toEqual([]);
    expect(
      getNextInitialLearningItem(saved.snapshot, partialExecution),
    ).toMatchObject({ id: "initial-learning-two" });

    const completeLegacyState = {
      ...saved.state,
      daily_plan_executions: [
        {
          ...legacyExecution,
          completed_item_ids: [
            "initial-learning-one",
            "initial-learning-two",
          ],
        },
      ],
    };
    const normalizedComplete = normalizeLegacyDailyPlanExecutions(
      completeLegacyState,
    );

    expect(
      normalizedComplete.daily_plan_executions?.[0].completed_section_ids,
    ).toEqual(["initial_learning"]);
    expect(
      normalizedComplete.daily_plan_executions?.[0].completed_item_ids,
    ).toEqual(["initial-learning-one", "initial-learning-two"]);
  });
});
