import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { JwtPayload } from '../../auth/types/jwt-payload.js';
import { CourseAccessService } from '../../courses/services/course-access.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { CreateCourseExamDto, SaveExamDto } from '../dto/exam.dto.js';
import { LIVE_EXAM_WHERE } from '../../courses/utils/lesson-gate.util.js';
import { validateExam } from '../utils/exam-validation.js';
import { ORDER } from '../../common/constants/ordering.js';

@Injectable()
export class ExamsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CourseAccessService,
  ) {}

  async listForCourse(courseId: number, user: JwtPayload) {
    await this.access.courseForManage(courseId, user);
    // The exams of deleted lessons are left out.
    const exams = await this.prisma.exam.findMany({
      where: { courseId, ...LIVE_EXAM_WHERE },
      orderBy: { id: 'asc' },
      include: {
        questions: { where: { isDeleted: false }, select: { id: true } },
        lesson: { select: { titleEn: true, titleAr: true } },
      },
    });
    return exams.map((exam) => ({
      id: exam.id,
      titleEn: exam.titleEn,
      titleAr: exam.titleAr,
      descriptionEn: exam.descriptionEn,
      descriptionAr: exam.descriptionAr,
      passingScore: Number(exam.passingScore),
      durationSec: exam.durationSec,
      questionCount: exam.questions.length,
      // null for a course (final) exam.
      lessonId: exam.lessonId,
      lessonTitleEn: exam.lesson?.titleEn ?? null,
      lessonTitleAr: exam.lesson?.titleAr ?? null,
    }));
  }

  async create(courseId: number, user: JwtPayload, dto: CreateCourseExamDto) {
    await this.access.courseForManage(courseId, user);
    if (dto.lessonId !== undefined) {
      await this.assertLessonFree(courseId, dto.lessonId);
    }
    try {
      const exam = await this.prisma.exam.create({
        data: {
          courseId,
          lessonId: dto.lessonId ?? null,
          titleEn: dto.titleEn,
          titleAr: dto.titleAr,
          descriptionEn: dto.descriptionEn,
          descriptionAr: dto.descriptionAr,
          passingScore: dto.passingScore ?? 0,
          durationSec: dto.durationSec,
        },
      });
      return this.load(exam.id);
    } catch (error) {
      // Two simultaneous creates for one lesson: the unique index lets one win.
      if ((error as { code?: string }).code === 'P2002') {
        throw new ConflictException('This lesson already has an exam');
      }
      throw error;
    }
  }

  // The lesson belongs to this course and has no exam yet.
  private async assertLessonFree(courseId: number, lessonId: number) {
    const lesson = await this.prisma.lesson.findFirst({
      where: {
        id: lessonId,
        isDeleted: false,
        section: { courseId, isDeleted: false },
      },
      select: {
        exams: { where: { isDeleted: false }, select: { id: true } },
      },
    });
    if (!lesson) {
      throw new BadRequestException('The lesson is not part of this course');
    }
    if (lesson.exams.length > 0) {
      throw new ConflictException('This lesson already has an exam');
    }
  }

  // Full exam including the correct answers: management view only.
  async get(id: number, user: JwtPayload) {
    await this.access.examForManage(id, user);
    return this.load(id);
  }

  async save(id: number, user: JwtPayload, dto: SaveExamDto) {
    await this.access.examForManage(id, user);
    validateExam(dto);

    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.question.findMany({
        where: { examId: id, isDeleted: false },
        include: { options: { where: { isDeleted: false } } },
      });
      const existingById = new Map(existing.map((q) => [q.id, q]));

      // Ids from the client must belong to this exam: never trust them blindly.
      for (const q of dto.questions) {
        if (q.id !== undefined && !existingById.has(q.id)) {
          throw new BadRequestException(`Unknown question id ${q.id}`);
        }
        const ownOptions = new Set(
          (q.id !== undefined ? existingById.get(q.id)!.options : []).map(
            (o) => o.id,
          ),
        );
        for (const o of q.options) {
          if (o.id !== undefined && !ownOptions.has(o.id)) {
            throw new BadRequestException(`Unknown option id ${o.id}`);
          }
        }
      }

      await tx.exam.update({
        where: { id },
        data: {
          titleEn: dto.titleEn,
          titleAr: dto.titleAr,
          descriptionEn: dto.descriptionEn ?? null,
          descriptionAr: dto.descriptionAr ?? null,
          passingScore: dto.passingScore ?? 0,
          durationSec: dto.durationSec ?? null,
        },
      });

      // Questions missing from the request were removed in the builder.
      const keptQuestionIds = new Set(
        dto.questions.flatMap((q) => (q.id !== undefined ? [q.id] : [])),
      );
      const removed = existing
        .filter((q) => !keptQuestionIds.has(q.id))
        .map((q) => q.id);
      if (removed.length) {
        await tx.questionOption.updateMany({
          where: { questionId: { in: removed } },
          data: { isDeleted: true },
        });
        await tx.question.updateMany({
          where: { id: { in: removed } },
          data: { isDeleted: true },
        });
      }

      for (const [qIndex, q] of dto.questions.entries()) {
        const questionData = {
          textEn: q.textEn,
          textAr: q.textAr,
          questionType: q.questionType,
          points: q.points,
          sortOrder: qIndex,
        };
        const questionId =
          q.id !== undefined
            ? (
                await tx.question.update({
                  where: { id: q.id },
                  data: questionData,
                })
              ).id
            : (
                await tx.question.create({
                  data: { ...questionData, examId: id },
                })
              ).id;

        const keptOptionIds = new Set(
          q.options.flatMap((o) => (o.id !== undefined ? [o.id] : [])),
        );
        if (q.id !== undefined) {
          await tx.questionOption.updateMany({
            where: {
              questionId,
              isDeleted: false,
              id: { notIn: [...keptOptionIds] },
            },
            data: { isDeleted: true },
          });
        }
        for (const [oIndex, o] of q.options.entries()) {
          const optionData = {
            optionTextEn: o.optionTextEn,
            optionTextAr: o.optionTextAr,
            isCorrect: o.isCorrect,
            sortOrder: oIndex,
          };
          if (o.id !== undefined) {
            await tx.questionOption.update({
              where: { id: o.id },
              data: optionData,
            });
          } else {
            await tx.questionOption.create({
              data: { ...optionData, questionId },
            });
          }
        }
      }
    });

    return this.load(id);
  }

  async remove(id: number, user: JwtPayload): Promise<void> {
    await this.access.examForManage(id, user);
    await this.prisma.exam.update({ where: { id }, data: { isDeleted: true } });
  }

  private async load(id: number) {
    const exam = await this.prisma.exam.findFirst({
      where: { id, isDeleted: false },
      include: {
        questions: {
          where: { isDeleted: false },
          orderBy: ORDER,
          include: { options: { where: { isDeleted: false }, orderBy: ORDER } },
        },
      },
    });
    if (!exam) throw new NotFoundException('Exam not found');
    return {
      id: exam.id,
      courseId: exam.courseId,
      lessonId: exam.lessonId,
      titleEn: exam.titleEn,
      titleAr: exam.titleAr,
      descriptionEn: exam.descriptionEn,
      descriptionAr: exam.descriptionAr,
      passingScore: Number(exam.passingScore),
      durationSec: exam.durationSec,
      questions: exam.questions.map((q) => ({
        id: q.id,
        textEn: q.textEn,
        textAr: q.textAr,
        questionType: q.questionType,
        points: Number(q.points),
        options: q.options.map((o) => ({
          id: o.id,
          optionTextEn: o.optionTextEn,
          optionTextAr: o.optionTextAr,
          isCorrect: o.isCorrect,
        })),
      })),
    };
  }
}
