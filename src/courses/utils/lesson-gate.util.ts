import type { Prisma } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { ORDER } from '../../common/constants/ordering.js';
import type { OrderedLesson } from '../types/ordered-lesson.types.js';
import { clearedLessonIds, unlockedLessonIds } from './unlock.util.js';

// A lesson exam gates the next lesson only once it has questions: an empty one
// (still being written) must not block the learner.
export const GATING_EXAM_WHERE = {
  isDeleted: false,
  questions: { some: { isDeleted: false } },
} satisfies Prisma.ExamWhereInput;

// Exams that are still part of the course: the course exams, and the exams of
// lessons that were not deleted.
export const LIVE_EXAM_WHERE = {
  isDeleted: false,
  OR: [
    { lessonId: null },
    { lesson: { isDeleted: false, section: { isDeleted: false } } },
  ],
} satisfies Prisma.ExamWhereInput;

// The attempts that count as passing an exam (an expired attempt never does).
export const PASSED_ATTEMPT_WHERE = {
  passed: true,
  status: 'submitted',
  isDeleted: false,
} satisfies Prisma.ExamAttemptWhereInput;

export interface LearnerGate {
  ordered: OrderedLesson[];
  completed: Set<number>;
  passedExamIds: Set<number>;
  cleared: Set<number>;
  unlocked: Set<number>;
}

// All lessons of the course in play order, with the exam each one gates on.
export async function orderedLessons(
  prisma: PrismaService,
  courseId: number,
): Promise<OrderedLesson[]> {
  const sections = await prisma.courseSection.findMany({
    where: { courseId, isDeleted: false },
    orderBy: ORDER,
    select: {
      lessons: {
        where: { isDeleted: false },
        orderBy: ORDER,
        select: {
          id: true,
          durationSec: true,
          exams: { where: GATING_EXAM_WHERE, select: { id: true }, take: 1 },
        },
      },
    },
  });
  return sections.flatMap((s) =>
    s.lessons.map((l) => ({
      id: l.id,
      durationSec: l.durationSec,
      examId: l.exams?.[0]?.id ?? null,
    })),
  );
}

export async function passedExamIds(
  prisma: PrismaService,
  userId: number,
  examIds: number[],
): Promise<Set<number>> {
  if (examIds.length === 0) return new Set();
  const rows = await prisma.examAttempt.findMany({
    where: { ...PASSED_ATTEMPT_WHERE, userId, examId: { in: examIds } },
    distinct: ['examId'],
    select: { examId: true },
  });
  return new Set(rows.map((r) => r.examId));
}

// Where a learner stands in a course: what is watched, which lesson exams are
// passed, and which lessons are open.
export async function loadLearnerGate(
  prisma: PrismaService,
  courseId: number,
  userId: number,
): Promise<LearnerGate> {
  const ordered = await orderedLessons(prisma, courseId);
  const done = await prisma.lessonProgress.findMany({
    where: {
      userId,
      completed: true,
      isDeleted: false,
      lessonId: { in: ordered.map((l) => l.id) },
    },
    select: { lessonId: true },
  });
  const completed = new Set(done.map((p) => p.lessonId));
  const passed = await passedExamIds(
    prisma,
    userId,
    ordered.flatMap((l) => (l.examId != null ? [l.examId] : [])),
  );
  const cleared = clearedLessonIds(ordered, completed, passed);
  return {
    ordered,
    completed,
    passedExamIds: passed,
    cleared,
    unlocked: unlockedLessonIds(ordered, cleared),
  };
}
