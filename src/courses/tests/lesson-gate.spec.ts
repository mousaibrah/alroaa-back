import type { JwtPayload } from '../../auth/types/jwt-payload.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { ProgressService } from '../services/progress.service.js';
import { clearedLessonIds, unlockedLessonIds } from '../utils/unlock.util.js';

const user: JwtPayload = {
  sub: 7,
  email: 's@example.com',
  roleId: 2,
  role: 'student',
  permissions: [],
};

// Lesson 1 has exam 10, lesson 2 has none, lesson 3 has exam 30.
const lessons = [
  { id: 1, durationSec: 100, examId: 10 },
  { id: 2, durationSec: 100, examId: null },
  { id: 3, durationSec: 100, examId: 30 },
];

describe('clearedLessonIds', () => {
  it('needs the lesson watched and its exam passed', () => {
    expect([...clearedLessonIds(lessons, new Set([1, 2]), new Set())]).toEqual(
      [2],
    );
    expect([
      ...clearedLessonIds(lessons, new Set([1, 2]), new Set([10])),
    ]).toEqual([1, 2]);
  });

  it('does not clear a lesson whose exam is passed but that is not watched', () => {
    // A failed exam resets the lesson: passing an older attempt is not enough.
    expect([...clearedLessonIds(lessons, new Set(), new Set([10]))]).toEqual(
      [],
    );
  });
});

describe('unlockedLessonIds with lesson exams', () => {
  it('keeps the next lesson locked until the exam is passed', () => {
    const watched = clearedLessonIds(lessons, new Set([1]), new Set());
    expect([...unlockedLessonIds(lessons, watched)]).toEqual([1]);

    const passed = clearedLessonIds(lessons, new Set([1]), new Set([10]));
    expect([...unlockedLessonIds(lessons, passed)]).toEqual([1, 2]);
  });

  it('opens the lesson after one without an exam once it is watched', () => {
    const cleared = clearedLessonIds(lessons, new Set([1, 2]), new Set([10]));
    expect([...unlockedLessonIds(lessons, cleared)]).toEqual([1, 2, 3]);
  });
});

describe('ProgressService.report with a lesson exam', () => {
  const make = (opts: { passed?: number[]; completed?: number[] } = {}) => {
    const prisma = {
      lesson: {
        findFirst: vi.fn().mockResolvedValue({
          id: 1,
          durationSec: 100,
          isPreview: false,
          section: { courseId: 1, course: { price: 0 } },
        }),
      },
      enrollment: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ id: 9, status: 'active', payment: null }),
        update: vi.fn(),
      },
      courseSection: {
        findMany: vi.fn().mockResolvedValue([
          {
            lessons: [
              { id: 1, durationSec: 100, exams: [{ id: 10 }] },
              { id: 2, durationSec: 100, exams: [] },
            ],
          },
        ]),
      },
      lessonProgress: {
        findMany: vi
          .fn()
          .mockResolvedValue(
            (opts.completed ?? []).map((lessonId) => ({ lessonId })),
          ),
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn(
          (args: { create: { progressSec: number; completed: boolean } }) =>
            Promise.resolve(args.create),
        ),
      },
      examAttempt: {
        findMany: vi
          .fn()
          .mockResolvedValue((opts.passed ?? []).map((examId) => ({ examId }))),
      },
    };
    return {
      prisma,
      service: new ProgressService(prisma as unknown as PrismaService),
    };
  };

  it('asks for the exam instead of unlocking the next lesson', async () => {
    const { service } = make();
    const result = await service.report(1, user, { progressSec: 96 });
    expect(result).toMatchObject({
      completed: true,
      newlyCompleted: true,
      unlockedLessonId: null,
      examRequired: true,
      examId: 10,
      courseCompleted: false,
    });
  });

  it('unlocks the next lesson when the exam is already passed', async () => {
    const { service } = make({ passed: [10] });
    const result = await service.report(1, user, { progressSec: 96 });
    expect(result).toMatchObject({
      unlockedLessonId: 2,
      examRequired: false,
    });
  });
});
