import type { JwtPayload } from '../../auth/types/jwt-payload.js';
import type { CertificatesService } from '../../certificates/certificates.service.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { AttemptsService } from '../services/attempts.service.js';

const user: JwtPayload = {
  sub: 7,
  email: 's@example.com',
  roleId: 2,
  role: 'student',
  permissions: [],
};

// Course 1: lesson 1 (exam 10) then lesson 2 (exam 20), and a final exam 99.
// Exam 10 has one single-choice question worth 1 point; option 101 is right.
const question = {
  id: 1,
  textEn: 'q',
  textAr: 'q',
  questionType: 'single_choice' as const,
  points: 1,
  options: [
    { id: 101, optionTextEn: 'a', optionTextAr: 'a', isCorrect: true },
    { id: 102, optionTextEn: 'b', optionTextAr: 'b', isCorrect: false },
  ],
};

const make = (
  opts: {
    examId?: number;
    completed?: number[];
    passed?: number[];
    active?: object | null;
  } = {},
) => {
  const { examId = 10, completed = [1], passed = [], active = null } = opts;
  const lessonOf: Record<number, number | null> = { 10: 1, 20: 2, 99: null };
  const lessonId = lessonOf[examId];
  let stored: Record<string, unknown> | null = null;

  const prisma = {
    exam: {
      findFirst: vi.fn().mockResolvedValue({
        id: examId,
        durationSec: null,
        course: { id: 1, price: 0 },
        lesson:
          lessonId === null
            ? null
            : {
                id: lessonId,
                isPreview: false,
                isDeleted: false,
                section: { isDeleted: false },
              },
      }),
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        id: examId,
        titleEn: 'E',
        titleAr: 'E',
        courseId: 1,
        lessonId,
        passingScore: 1,
      }),
    },
    enrollment: {
      findFirst: vi.fn().mockResolvedValue({ id: 9, payment: null }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    courseSection: {
      findMany: vi.fn().mockResolvedValue([
        {
          lessons: [
            { id: 1, durationSec: 100, exams: [{ id: 10 }] },
            { id: 2, durationSec: 100, exams: [{ id: 20 }] },
          ],
        },
      ]),
    },
    lessonProgress: {
      findMany: vi
        .fn()
        .mockResolvedValue(completed.map((lessonId) => ({ lessonId }))),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    question: {
      count: vi.fn().mockResolvedValue(1),
      findMany: vi.fn().mockResolvedValue([question]),
    },
    examAttempt: {
      findFirst: vi.fn((args: { where: { status?: string } }) =>
        Promise.resolve(
          args.where.status === 'in_progress'
            ? active
            : {
                id: 5,
                examId,
                userId: 7,
                status: 'in_progress',
                expiresAt: null,
                startedAt: new Date(),
              },
        ),
      ),
      findMany: vi
        .fn()
        .mockResolvedValue(passed.map((examId) => ({ examId }))),
      create: vi.fn(({ data }: { data: object }) =>
        Promise.resolve({ id: 5, status: 'in_progress', ...data }),
      ),
      updateMany: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        stored = data;
        return Promise.resolve({ count: 1 });
      }),
      findUniqueOrThrow: vi.fn(() =>
        Promise.resolve({ id: 5, examId, userId: 7, ...stored }),
      ),
    },
  };
  const certificates = { issueIfEarned: vi.fn().mockResolvedValue(null) };
  const service = new AttemptsService(
    prisma as unknown as PrismaService,
    certificates as unknown as CertificatesService,
  );
  return { prisma, service };
};

describe('AttemptsService: lesson exams', () => {
  it('opens the exam once the lesson is watched', async () => {
    const { service, prisma } = make();
    const attempt = await service.start(10, user);
    expect(attempt).toMatchObject({ id: 5, lessonId: 1 });
    expect(prisma.examAttempt.create).toHaveBeenCalled();
  });

  it('refuses the exam until the lesson is watched', async () => {
    const { service, prisma } = make({ completed: [] });
    await expect(service.start(10, user)).rejects.toMatchObject({
      status: 403,
      response: { code: 'LESSON_NOT_WATCHED' },
    });
    expect(prisma.examAttempt.create).not.toHaveBeenCalled();
  });

  it('refuses the exam of a lesson that is still locked', async () => {
    // Lesson 2 is watched, but the exam of lesson 1 was never passed.
    const { service } = make({ examId: 20, completed: [1, 2] });
    await expect(service.start(20, user)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('does not let a passed lesson exam be taken again', async () => {
    const { service } = make({ passed: [10] });
    await expect(service.start(10, user)).rejects.toMatchObject({
      status: 409,
      response: { code: 'EXAM_ALREADY_PASSED' },
    });
  });

  it('resumes an unfinished attempt without checking the lesson again', async () => {
    const active = {
      id: 4,
      examId: 10,
      userId: 7,
      status: 'in_progress',
      expiresAt: null,
      startedAt: new Date(),
    };
    const { service, prisma } = make({ completed: [], active });
    await expect(service.start(10, user)).resolves.toMatchObject({ id: 4 });
    expect(prisma.examAttempt.create).not.toHaveBeenCalled();
  });

  it('sends the learner back to the lesson after a fail', async () => {
    const { service, prisma } = make();
    const result = await service.submit(5, user, {
      answers: [{ questionId: 1, optionIds: [102] }],
    });
    expect(result).toMatchObject({ passed: false, lessonId: 1 });
    expect(prisma.lessonProgress.updateMany).toHaveBeenCalledWith({
      where: { userId: 7, lessonId: 1 },
      data: { completed: false, progressSec: 0, completedAt: null },
    });
  });

  it('keeps the lesson watched after a pass', async () => {
    const { service, prisma } = make();
    const result = await service.submit(5, user, {
      answers: [{ questionId: 1, optionIds: [101] }],
    });
    expect(result).toMatchObject({ passed: true, lessonId: 1 });
    expect(prisma.lessonProgress.updateMany).not.toHaveBeenCalled();
  });

  it('completes the enrollment when the last lesson exam is passed', async () => {
    // After the pass, the gate sees both exams passed and both lessons watched.
    const { service, prisma } = make({
      examId: 20,
      completed: [1, 2],
      passed: [10, 20],
    });
    await service.submit(5, user, {
      answers: [{ questionId: 1, optionIds: [101] }],
    });
    expect(prisma.enrollment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'completed' }),
      }),
    );
  });
});

describe('AttemptsService: the final exam', () => {
  it('stays closed while a lesson exam is not passed', async () => {
    const { service } = make({ examId: 99, completed: [1, 2], passed: [10] });
    await expect(service.start(99, user)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('opens once every lesson is watched and its exam passed', async () => {
    const { service } = make({
      examId: 99,
      completed: [1, 2],
      passed: [10, 20],
    });
    await expect(service.start(99, user)).resolves.toMatchObject({
      lessonId: null,
    });
  });
});
