import { describe, expect, it } from "vitest";
import { createEmptyStudyState } from "./storage";
import { exportTopicCatalogCsv, importTopicCatalogText, TOPIC_CSV_HEADERS } from "./csvImport";
import type { StudyMvpState } from "./types";

function ids() {
  let value = 0;
  return (prefix: string) => `${prefix}_import_${++value}`;
}

function csvCell(value: unknown): string {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function makeCsv(rows: Record<string, unknown>[]): string {
  return [
    TOPIC_CSV_HEADERS.join(","),
    ...rows.map((row) => TOPIC_CSV_HEADERS.map((header) => csvCell(row[header])).join(",")),
  ].join("\n");
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    course_code: "CS1",
    course_name: "Computer Science",
    unit_code: "U1",
    unit_name: "Programming",
    topic_number: 1,
    topic_title: "Variables",
    learning_objective: "Explain variables and their role in a program",
    objective_type: "explain",
    prerequisite_topic_numbers: "",
    topic_importance: "high",
    consolidation_estimated_duration_min: 30,
    task_prompt: "Define a variable",
    expected_answer_criteria: "Definition and a correct example",
    task_type: "definition",
    task_purpose: "gate",
    estimated_duration_min: 5,
    task_active: true,
    ...overrides,
  };
}

function state(): StudyMvpState {
  return createEmptyStudyState({
    timezone: "Africa/Nairobi",
    now: "2026-10-23T08:00:00.000Z",
  });
}

function options() {
  return { now: "2026-10-23T08:00:00.000Z", idFactory: ids() };
}

describe("topic catalog CSV/TSV import", () => {
  it("creates courses, units, topics, and retrieval tasks from multiple rows per topic", () => {
    const input = makeCsv([
      row({ task_prompt: "Define a variable" }),
      row({ task_prompt: "Explain variable scope", task_type: "explanation" }),
      row({ task_prompt: "Compare local and global variables", task_type: "comparison" }),
    ]);
    const result = importTopicCatalogText(state(), input, options());

    expect(result.ok).toBe(true);
    expect(result.counts).toEqual({
      courses_created: 1,
      units_created: 1,
      topics_created: 1,
      topics_renamed: 0,
      existing_topics_reused: 0,
      tasks_created: 3,
      duplicate_tasks_skipped: 0,
      placeholder_topics_completed: 0,
      duplicate_tasks_quarantined: 0,
    });
    expect(result.state.topics[0]).toMatchObject({
      status: "not_started",
      gate_result: "pending",
      gate_passed: false,
      initial_study_date: null,
      topic_importance: "high",
    });
    expect(result.state.retrieval_tasks).toHaveLength(3);
    expect(result.state.task_events).toHaveLength(0);
  });

  it("inherits the active period for new courses but does not move existing matches", () => {
    const activeState = state();
    activeState.settings.active_academic_year = 3;
    activeState.settings.active_academic_semester = 2;
    const input = makeCsv([row()]);

    const first = importTopicCatalogText(activeState, input, options());
    expect(first.ok).toBe(true);
    expect(first.state.courses[0]).toMatchObject({
      academic_year: 3,
      academic_semester: 2,
    });

    const nextPeriodState = {
      ...first.state,
      settings: {
        ...first.state.settings,
        active_academic_year: 4,
        active_academic_semester: 1 as const,
      },
    };
    const second = importTopicCatalogText(nextPeriodState, input, options());
    expect(second.ok).toBe(true);
    expect(second.state.courses[0]).toMatchObject({
      academic_year: 3,
      academic_semester: 2,
    });
  });

  it("detects pasted tab-separated spreadsheet rows", () => {
    const headers = TOPIC_CSV_HEADERS.join("\t");
    const cells = TOPIC_CSV_HEADERS.map((header) => String(row()[header] ?? ""));
    const result = importTopicCatalogText(state(), `${headers}\n${cells.join("\t")}`, options());
    expect(result.ok).toBe(true);
    expect(result.state.topics).toHaveLength(1);
    expect(result.state.retrieval_tasks).toHaveLength(1);
  });

  it("preserves quoted commas, doubled quotes, and embedded newlines", () => {
    const input = makeCsv([row({
      topic_title: "Variables, values, and names",
      task_prompt: 'Explain the phrase "variable scope"\nusing a small example',
      expected_answer_criteria: "Mention scope, lifetime, and a\nvalid example",
    })]);
    const result = importTopicCatalogText(state(), input, options());
    expect(result.ok).toBe(true);
    expect(result.state.topics[0].title).toBe("Variables, values, and names");
    expect(result.state.retrieval_tasks[0].prompt).toBe('Explain the phrase "variable scope"\nusing a small example');
    expect(result.state.retrieval_tasks[0].expected_answer_criteria).toBe("Mention scope, lifetime, and a\nvalid example");
  });

  it("fails atomically when required data or enum values are invalid", () => {
    const original = state();
    const result = importTopicCatalogText(original, makeCsv([row({ objective_type: "memorize" })]), options());
    expect(result.ok).toBe(false);
    expect(result.state).toBe(original);
    expect(result.state.courses).toHaveLength(0);
    expect(result.counts.courses_created).toBe(0);
    expect(result.diagnostics.some((item) => item.severity === "error" && item.message.includes("objective_type"))).toBe(true);
  });

  it("fails atomically if a prerequisite topic number cannot be resolved", () => {
    const original = state();
    const result = importTopicCatalogText(original, makeCsv([row({ prerequisite_topic_numbers: "99" })]), options());
    expect(result.ok).toBe(false);
    expect(result.state).toBe(original);
    expect(result.diagnostics.some((item) => item.message.includes("Prerequisite topic number 99"))).toBe(true);
  });

  it("rejects inconsistent topic metadata across task rows", () => {
    const original = state();
    const result = importTopicCatalogText(original, makeCsv([
      row({ task_prompt: "Question one" }),
      row({ task_prompt: "Question two", topic_title: "Different title" }),
    ]), options());
    expect(result.ok).toBe(false);
    expect(result.state).toBe(original);
    expect(result.diagnostics.some((item) => item.message.includes("conflicting course/unit/topic metadata"))).toBe(true);
  });

  it("is idempotent when the identical catalog is imported twice", () => {
    const input = makeCsv([
      row({ task_prompt: "Question one" }),
      row({ task_prompt: "Question two" }),
    ]);
    const first = importTopicCatalogText(state(), input, options());
    expect(first.ok).toBe(true);
    const second = importTopicCatalogText(first.state, input, options());
    expect(second.ok).toBe(true);
    expect(second.state.courses).toHaveLength(1);
    expect(second.state.units).toHaveLength(1);
    expect(second.state.topics).toHaveLength(1);
    expect(second.state.retrieval_tasks).toHaveLength(2);
    expect(second.counts.courses_created).toBe(0);
    expect(second.counts.units_created).toBe(0);
    expect(second.counts.topics_created).toBe(0);
    expect(second.counts.topics_renamed).toBe(0);
    expect(second.counts.tasks_created).toBe(0);
    expect(second.counts.duplicate_tasks_skipped).toBe(2);
  });

  it("reuses an existing topic and appends only a genuinely new task", () => {
    const first = importTopicCatalogText(state(), makeCsv([row({ task_prompt: "Question one" })]), options());
    expect(first.ok).toBe(true);
    const second = importTopicCatalogText(first.state, makeCsv([
      row({ task_prompt: "Question one" }),
      row({ task_prompt: "Question two" }),
    ]), options());
    expect(second.ok).toBe(true);
    expect(second.counts.existing_topics_reused).toBe(1);
    expect(second.counts.tasks_created).toBe(1);
    expect(second.state.topics[0].id).toBe(first.state.topics[0].id);
    expect(second.state.retrieval_tasks).toHaveLength(2);
  });

  it("rejects conflicting course codes rather than renaming existing courses", () => {
    const original = state();
    const result = importTopicCatalogText(original, makeCsv([
      row({ task_prompt: "Question one" }),
      row({ course_name: "A different course", topic_number: 2, topic_title: "Arrays", task_prompt: "Question two" }),
    ]), options());
    expect(result.ok).toBe(false);
    expect(result.state).toBe(original);
    expect(result.diagnostics.some((item) => item.message.includes("more than one course name"))).toBe(true);
  });

  it("rejects a task row with a prompt but no answer criteria", () => {
    const original = state();
    const result = importTopicCatalogText(original, makeCsv([row({ expected_answer_criteria: "" })]), options());
    expect(result.ok).toBe(false);
    expect(result.state).toBe(original);
    expect(result.diagnostics.some((item) => item.message.includes("both task_prompt and expected_answer_criteria"))).toBe(true);
  });

  it("renames a topic from CSV when only its title changes, preserving study history", () => {
    const first = importTopicCatalogText(state(), makeCsv([row()]), options());
    expect(first.ok).toBe(true);
    const studiedState = {
      ...first.state,
      topics: first.state.topics.map((topic) => ({
        ...topic,
        status: "active" as const,
        initial_study_date: "2026-11-23",
      })),
    };

    const result = importTopicCatalogText(
      studiedState,
      makeCsv([row({ topic_title: "Variables and Values" })]),
      options(),
    );

    expect(result.ok).toBe(true);
    expect(result.counts.topics_renamed).toBe(1);
    expect(result.state.topics[0]).toMatchObject({
      id: first.state.topics[0].id,
      title: "Variables and Values",
      learning_objective: first.state.topics[0].learning_objective,
      initial_study_date: "2026-11-23",
      status: "active",
    });
    expect(result.state.retrieval_tasks).toEqual(first.state.retrieval_tasks);
  });

  it("does not overwrite an existing topic when its learning objective or type differs", () => {
    const first = importTopicCatalogText(state(), makeCsv([row()]), options());
    expect(first.ok).toBe(true);
    const changed = makeCsv([row({ learning_objective: "A different objective that conflicts with existing topic content." })]);
    const result = importTopicCatalogText(first.state, changed, options());
    expect(result.ok).toBe(false);
    expect(result.state).toBe(first.state);
    expect(result.state.topics[0].title).toBe("Variables");
  });

  it("completes an untouched placeholder topic while preserving its ID", () => {
    const placeholder = row({
      topic_title: "General",
      learning_objective: "[Missing information]",
      objective_type: "recall",
      task_prompt: "",
      expected_answer_criteria: "",
      task_type: "",
      task_purpose: "",
      estimated_duration_min: "",
      task_active: "",
    });

    const first = importTopicCatalogText(
      state(),
      makeCsv([placeholder]),
      options(),
    );
    expect(first.ok).toBe(true);

    const originalTopicId = first.state.topics[0].id;

    const completed = importTopicCatalogText(
      first.state,
      makeCsv([row()]),
      options(),
    );

    expect(completed.ok).toBe(true);
    expect(completed.counts.placeholder_topics_completed).toBe(1);
    expect(completed.state.topics[0]).toMatchObject({
      id: originalTopicId,
      title: "Variables",
      learning_objective: "Explain variables and their role in a program",
      preparation_status: "draft",
    });
  });

  it("does not complete a placeholder once study has started", () => {
    const placeholder = row({
      topic_title: "General",
      learning_objective: "[Missing information]",
      objective_type: "recall",
      task_prompt: "",
      expected_answer_criteria: "",
      task_type: "",
      task_purpose: "",
      estimated_duration_min: "",
      task_active: "",
    });

    const first = importTopicCatalogText(
      state(),
      makeCsv([placeholder]),
      options(),
    );
    expect(first.ok).toBe(true);

    const usedState = {
      ...first.state,
      topics: first.state.topics.map((topic) => ({
        ...topic,
        initial_study_date: "2026-10-24",
      })),
    };

    const result = importTopicCatalogText(
      usedState,
      makeCsv([row()]),
      options(),
    );

    expect(result.ok).toBe(false);
    expect(result.state).toBe(usedState);
    expect(result.state.topics[0].title).toBe("General");
  });

  it("quarantines identical existing duplicate questions without deleting their records", () => {
    const first = importTopicCatalogText(state(), makeCsv([row()]), options());
    expect(first.ok).toBe(true);

    const originalTask = first.state.retrieval_tasks[0];
    const duplicateTask = {
      ...originalTask,
      id: "duplicate-task-preserved",
    };

    const duplicatedState = {
      ...first.state,
      retrieval_tasks: [...first.state.retrieval_tasks, duplicateTask],
    };

    const result = importTopicCatalogText(
      duplicatedState,
      makeCsv([row()]),
      options(),
    );

    expect(result.ok).toBe(true);
    expect(result.counts.duplicate_tasks_quarantined).toBe(1);
    expect(result.state.retrieval_tasks).toHaveLength(2);
    expect(result.state.retrieval_tasks.map((task) => task.id)).toContain(originalTask.id);
    expect(result.state.retrieval_tasks[1]).toMatchObject({
      id: duplicateTask.id,
      active: false,
      available_for_new_sessions: false,
    });
  });

  it("rejects existing duplicate prompts when their answer criteria conflict", () => {
    const first = importTopicCatalogText(state(), makeCsv([row()]), options());
    expect(first.ok).toBe(true);

    const duplicateTask = {
      ...first.state.retrieval_tasks[0],
      id: "conflicting-duplicate",
      expected_answer_criteria: "A different and conflicting marking standard.",
    };

    const duplicatedState = {
      ...first.state,
      retrieval_tasks: [...first.state.retrieval_tasks, duplicateTask],
    };

    const result = importTopicCatalogText(
      duplicatedState,
      makeCsv([row()]),
      options(),
    );

    expect(result.ok).toBe(false);
    expect(result.state).toBe(duplicatedState);
    expect(result.diagnostics.some(
      (item) => item.message.includes("conflicting criteria or settings"),
    )).toBe(true);
  });

  it("exports a CSV catalog that can be imported again without duplicate tasks", () => {
    const imported = importTopicCatalogText(state(), makeCsv([
      row({ task_prompt: "Question, with comma", task_active: false }),
      row({ task_prompt: "Question two", task_type: "application", task_purpose: "review" }),
    ]), options());
    expect(imported.ok).toBe(true);
    const csv = exportTopicCatalogCsv(imported.state);
    expect(csv.startsWith(TOPIC_CSV_HEADERS.join(","))).toBe(true);

    const roundTrip = importTopicCatalogText(imported.state, csv, options());
    expect(roundTrip.ok).toBe(true);
    expect(roundTrip.state.retrieval_tasks).toHaveLength(2);
    expect(roundTrip.state.retrieval_tasks[0].active).toBe(false);
    expect(roundTrip.counts.tasks_created).toBe(0);
  });

  it("demotes Ready topics to Draft when an import invalidates the question bank", () => {
    const baseRows = [
      row({ task_prompt: "Gate question one", task_purpose: "gate" }),
      row({ task_prompt: "Gate question two", task_purpose: "gate" }),
      row({ task_prompt: "Gate question three", task_purpose: "gate" }),
      row({ task_prompt: "Review question one", task_purpose: "review" }),
      row({ task_prompt: "Review question two", task_purpose: "review" }),
    ];
    const first = importTopicCatalogText(state(), makeCsv(baseRows), options());
    expect(first.ok).toBe(true);

    const readyState = {
      ...first.state,
      topics: first.state.topics.map((topic) => ({
        ...topic,
        preparation_status: "ready" as const,
      })),
    };
    const expanded = importTopicCatalogText(
      readyState,
      makeCsv([
        ...baseRows,
        row({ task_prompt: "Extra mixed question", task_purpose: "mixed" }),
      ]),
      options(),
    );

    expect(expanded.ok).toBe(true);
    expect(expanded.state.topics[0].preparation_status).toBe("draft");
  });

  it("rejects prerequisite cycles atomically", () => {
    const original = state();
    const result = importTopicCatalogText(original, makeCsv([
      row({
        topic_number: 1,
        topic_title: "Topic one",
        prerequisite_topic_numbers: "2",
      }),
      row({
        topic_number: 2,
        topic_title: "Topic two",
        task_prompt: "Explain topic two",
        prerequisite_topic_numbers: "1",
      }),
    ]), options());

    expect(result.ok).toBe(false);
    expect(result.state).toBe(original);
    expect(result.diagnostics.some((item) => item.message.includes("Prerequisite cycle detected"))).toBe(true);
  });

  it("allows unrelated imports when existing topics contain a legacy prerequisite cycle", () => {
    const first = importTopicCatalogText(state(), makeCsv([
      row({ topic_number: 1, topic_title: "Topic one" }),
      row({ topic_number: 2, topic_title: "Topic two" }),
    ]), options());
    expect(first.ok).toBe(true);

    const [topicOne, topicTwo] = first.state.topics;
    const legacyCycleState = {
      ...first.state,
      topics: first.state.topics.map((topic) => ({
        ...topic,
        prerequisite_topic_ids: topic.id === topicOne.id
          ? [topicTwo.id]
          : [topicOne.id],
      })),
    };

    const result = importTopicCatalogText(
      legacyCycleState,
      makeCsv([row({ topic_number: 3, topic_title: "Topic three" })]),
      options(),
    );

    expect(result.ok).toBe(true);
    expect(result.state.topics).toHaveLength(3);
  });

  it("rejects malformed quoted input without modifying state", () => {
    const original = state();
    const result = importTopicCatalogText(original, `${TOPIC_CSV_HEADERS.join(",")}\n"unterminated`, options());
    expect(result.ok).toBe(false);
    expect(result.state).toBe(original);
    expect(result.diagnostics[0].message).toContain("unterminated quoted field");
  });
});
