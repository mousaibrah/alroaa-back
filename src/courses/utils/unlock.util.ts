import { COMPLETION_THRESHOLD } from '../constants/progress.constants.js';
import type { OrderedLesson } from '../types/ordered-lesson.types.js';

// True once `progressSec` reaches the completion threshold of the duration.
// Lessons without a duration (e.g. text) can't be measured, so they are never
// completed by progress alone: the client has to say so explicitly.
export const reachedThreshold = (
  progressSec: number,
  durationSec: number | null,
): boolean =>
  durationSec !== null &&
  durationSec > 0 &&
  progressSec >= durationSec * COMPLETION_THRESHOLD;

// A lesson is cleared once it is completed (watched) and, when it has an
// exam, that exam is passed.
export function clearedLessonIds(
  ordered: OrderedLesson[],
  completed: ReadonlySet<number>,
  passedExamIds: ReadonlySet<number>,
): Set<number> {
  return new Set(
    ordered
      .filter(
        (lesson) =>
          completed.has(lesson.id) &&
          (lesson.examId == null || passedExamIds.has(lesson.examId)),
      )
      .map((lesson) => lesson.id),
  );
}

// Lessons are taken in course order (sections, then lessons). A lesson is
// unlocked when it is the first one or the lesson before it is cleared
// (completed, and its exam passed: see clearedLessonIds).
export function unlockedLessonIds(
  ordered: OrderedLesson[],
  cleared: ReadonlySet<number>,
): Set<number> {
  const unlocked = new Set<number>();
  ordered.forEach((lesson, index) => {
    if (index === 0 || cleared.has(ordered[index - 1].id)) {
      unlocked.add(lesson.id);
    }
  });
  return unlocked;
}
