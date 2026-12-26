import { rm } from 'node:fs/promises';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  MediaService,
  type TempFile,
} from '../../media/services/media.service.js';
import { contentStatus } from '../../media/utils/lesson-content.util.js';
import type { JwtPayload } from '../../auth/types/jwt-payload.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { CourseAccessService } from './course-access.service.js';
import { UserRole } from '../../users/types/user-role.enum.js';
import { isCoursePaid } from '../../enrollments/utils/access.util.js';
import { ACTIVE_ENROLLMENT } from '../../enrollments/constants/enrollment.constants.js';
import { clearedLessonIds, unlockedLessonIds } from '../utils/unlock.util.js';
import type {
  CreateCourseDto,
  ListCoursesQueryDto,
  UpdateCourseDto,
} from '../dto/course.dto.js';
import { ORDER } from '../../common/constants/ordering.js';
import { toCourse, examResults } from '../utils/course.mapper.js';
import { slugify, isSlugConflict } from '../utils/slug.util.js';

// Files sent with the course form (multer puts each field in an array).
export interface CourseUploads {
  thumbnail?: TempFile[];
  introVideo?: TempFile[];
}

type CourseFileFields = {
  thumbnailUrl?: string;
  thumbnailMediaId?: string;
  introVideoUrl?: string;
  introVideoMediaId?: string;
};

@Injectable()
export class CoursesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CourseAccessService,
    private readonly media: MediaService,
  ) {}

  private present(course: Parameters<typeof toCourse>[0]) {
    return toCourse(course, (key) => this.media.publicUrl(key));
  }

  // A file the browser uploaded itself, sent as its media id instead of in
  // the form.
  private async uploaded(
    mediaId: string | undefined,
    file: TempFile | undefined,
    type: 'image' | 'video',
    user: JwtPayload,
  ) {
    if (!mediaId) return undefined;
    if (file) {
      throw new BadRequestException(
        `Send either the ${type === 'image' ? 'thumbnail' : 'introVideo'} file or its media id, not both`,
      );
    }
    return this.media.attachable(mediaId, type, user);
  }

  // Stores the cover image and intro video that were sent (or attaches the
  // ones uploaded beforehand), then runs `save` with their fields. Their URLs
  // are set right away and switch to the processed copies (resized WebP, web
  // MP4) in the background.
  private async withFiles<T>(
    files: CourseUploads,
    dto: Pick<CreateCourseDto, 'thumbnailMediaId' | 'introVideoMediaId'>,
    user: JwtPayload,
    save: (data: CourseFileFields) => Promise<T>,
  ): Promise<T> {
    const thumbnail = files.thumbnail?.[0];
    const introVideo = files.introVideo?.[0];
    try {
      const uploadedCover = await this.uploaded(
        dto.thumbnailMediaId,
        thumbnail,
        'image',
        user,
      );
      const uploadedIntro = await this.uploaded(
        dto.introVideoMediaId,
        introVideo,
        'video',
        user,
      );
      return await this.media.withUpload(
        thumbnail,
        'image',
        user,
        (cover = uploadedCover) =>
          this.media.withUpload(
            introVideo,
            'video',
            user,
            (intro = uploadedIntro) =>
              save({
                ...(cover
                  ? { thumbnailUrl: cover.url, thumbnailMediaId: cover.mediaId }
                  : {}),
                ...(intro
                  ? {
                      introVideoUrl: intro.url,
                      introVideoMediaId: intro.mediaId,
                    }
                  : {}),
              }),
          ),
      );
    } finally {
      // A rejected first file leaves the second one's temp file behind.
      await Promise.all(
        [thumbnail, introVideo].map(
          (file) => file && rm(file.path, { force: true }),
        ),
      );
    }
  }

  create(user: JwtPayload, dto: CreateCourseDto, files: CourseUploads = {}) {
    return this.withFiles(files, dto, user, async (fileFields) => {
      const base = slugify(dto.titleEn);
      for (let attempt = 0; ; attempt++) {
        const slug =
          attempt === 0
            ? base
            : `${base}-${Math.random().toString(36).slice(2, 8)}`;
        try {
          const course = await this.prisma.course.create({
            include: {
              thumbnailMedia: {
                select: { key: true, status: true, variants: true },
              },
            },
            data: {
              titleEn: dto.titleEn,
              titleAr: dto.titleAr,
              slug,
              descriptionEn: dto.descriptionEn,
              descriptionAr: dto.descriptionAr,
              price: dto.price,
              currency: dto.currency,
              ...fileFields,
              authorId: user.sub,
            },
          });
          return this.present(course);
        } catch (error) {
          if (!isSlugConflict(error) || attempt >= 5) throw error;
        }
      }
    });
  }

  // `user` is undefined for guests, who only see the published catalogue.
  async list(user: JwtPayload | undefined, query: ListCoursesQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    if ((query.all || query.mine) && !user) {
      throw new UnauthorizedException('Log in to list your courses');
    }
    if (query.all && user?.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only admins can list all courses');
    }
    const where = query.all
      ? { isDeleted: false }
      : query.mine
        ? { isDeleted: false, authorId: user?.sub }
        : { isDeleted: false, status: 'published' as const };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.course.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          author: { select: { firstName: true, lastName: true } },
          thumbnailMedia: {
            select: { key: true, status: true, variants: true },
          },
        },
      }),
      this.prisma.course.count({ where }),
    ]);
    return {
      items: rows.map((row) => ({
        ...this.present(row),
        authorName: `${row.author.firstName} ${row.author.lastName}`,
      })),
      total,
      page,
      limit,
    };
  }

  // Course with its curriculum. Drafts are only visible to the author/admin,
  // and lesson content is only exposed to those who may access it.
  async get(id: number, user: JwtPayload | undefined) {
    const course = await this.prisma.course.findFirst({
      where: { id, isDeleted: false },
      include: {
        thumbnailMedia: { select: { key: true, status: true, variants: true } },
        sections: {
          where: { isDeleted: false },
          orderBy: ORDER,
          include: {
            lessons: {
              where: { isDeleted: false },
              orderBy: ORDER,
              include: {
                contentMedia: { select: { status: true } },
                // The lesson's exam (summary only, never the questions).
                exams: {
                  where: { isDeleted: false },
                  take: 1,
                  include: {
                    _count: {
                      select: { questions: { where: { isDeleted: false } } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!course) throw new NotFoundException('Course not found');

    const manages = user ? this.access.canManage(user, course.authorId) : false;
    if (course.status !== 'published' && !manages) {
      throw new NotFoundException('Course not found');
    }

    // Nothing opens without an enrollment, free lessons included.
    const enrollment =
      manages || !user
        ? null
        : await this.prisma.enrollment.findFirst({
            where: {
              userId: user.sub,
              courseId: id,
              isDeleted: false,
              status: { in: [...ACTIVE_ENROLLMENT] },
            },
            include: { payment: { select: { status: true } } },
          });
    const hasAccess = manages || enrollment !== null;
    // The enrolled learner (never a guest, author or admin).
    const learner = hasAccess && !manages ? user : undefined;
    // Free (preview) lessons need only the enrollment; the rest need payment.
    const paid =
      manages || isCoursePaid(course.price, enrollment?.payment?.status);

    // Enrolled learners (not the author/admin) get sequential unlocking: a
    // lesson opens once the one before it is completed and, when that lesson
    // has an exam, the exam is passed.
    const lessons = course.sections.flatMap((s) => s.lessons);
    // A lesson exam without questions yet doesn't gate (nor show to learners).
    const lessonExam = (lesson: (typeof lessons)[number]) => {
      const exam = lesson.exams[0];
      return exam && exam._count.questions > 0 ? exam : null;
    };
    const progressRows = learner
      ? await this.prisma.lessonProgress.findMany({
          where: {
            userId: learner.sub,
            isDeleted: false,
            lessonId: { in: lessons.map((l) => l.id) },
          },
        })
      : [];
    const progressByLesson = new Map(progressRows.map((p) => [p.lessonId, p]));

    // Course (final) exams only; lesson exams are shown with their lesson.
    // Summaries only: questions and answers are never sent here.
    const examRows = await this.prisma.exam.findMany({
      where: { courseId: id, isDeleted: false, lessonId: null },
      orderBy: { id: 'asc' },
      include: {
        _count: { select: { questions: { where: { isDeleted: false } } } },
      },
    });
    const lessonExamIds = lessons.flatMap((l) => l.exams.map((e) => e.id));
    // The learner's own results per exam (none for authors/admins).
    const attemptRows =
      learner && examRows.length + lessonExamIds.length > 0
        ? await this.prisma.examAttempt.findMany({
            where: {
              userId: learner.sub,
              isDeleted: false,
              examId: { in: [...examRows.map((e) => e.id), ...lessonExamIds] },
            },
            orderBy: { id: 'desc' },
            select: {
              id: true,
              examId: true,
              status: true,
              score: true,
              maxScore: true,
              passed: true,
            },
          })
        : [];
    const attemptsOf = (examId: number) =>
      attemptRows.filter((a) => a.examId === examId);
    const passedExamIds = new Set(
      attemptRows
        .filter((a) => a.passed === true && a.status === 'submitted')
        .map((a) => a.examId),
    );

    const ordered = lessons.map((l) => ({
      id: l.id,
      durationSec: l.durationSec,
      examId: lessonExam(l)?.id ?? null,
    }));
    const cleared = clearedLessonIds(
      ordered,
      new Set(progressRows.filter((p) => p.completed).map((p) => p.lessonId)),
      passedExamIds,
    );
    const unlocked = unlockedLessonIds(ordered, cleared);
    const isLocked = (lessonId: number) =>
      hasAccess && !manages && !unlocked.has(lessonId);

    // Learners see the final exams as locked until they are enrolled and every
    // lesson is cleared (watched, and its exam passed).
    const allLessonsCleared = lessons.every((l) => cleared.has(l.id));
    const examsLocked = !manages && (!hasAccess || !paid || !allLessonsCleared);

    const examSummary = (exam: (typeof examRows)[number]) => ({
      id: exam.id,
      titleEn: exam.titleEn,
      titleAr: exam.titleAr,
      descriptionEn: exam.descriptionEn,
      descriptionAr: exam.descriptionAr,
      passingScore: Number(exam.passingScore),
      durationSec: exam.durationSec,
      questionCount: exam._count.questions,
      ...examResults(attemptsOf(exam.id)),
    });

    // The exam of one lesson: open once the lesson is watched (and paid for,
    // unless it is a free lesson); failing it means watching the lesson again.
    const lessonExamView = (lesson: (typeof lessons)[number]) => {
      const exam = manages ? lesson.exams[0] : lessonExam(lesson);
      if (!exam) return null;
      const completed = progressByLesson.get(lesson.id)?.completed ?? false;
      return {
        ...examSummary(exam),
        locked:
          !manages &&
          (!hasAccess ||
            isLocked(lesson.id) ||
            (!paid && !lesson.isPreview) ||
            !completed),
      };
    };

    return {
      ...this.present(course),
      hasAccess,
      // Enrolled, but the paid lessons still need a payment.
      paymentRequired: hasAccess && !paid,
      enrollment: enrollment
        ? { id: enrollment.id, status: enrollment.status }
        : null,
      exams: examRows.map((exam) => ({
        ...examSummary(exam),
        locked: examsLocked,
      })),
      sections: course.sections.map((section) => ({
        id: section.id,
        titleEn: section.titleEn,
        titleAr: section.titleAr,
        descriptionEn: section.descriptionEn,
        descriptionAr: section.descriptionAr,
        sortOrder: section.sortOrder,
        lessons: section.lessons.map((lesson) => ({
          id: lesson.id,
          titleEn: lesson.titleEn,
          titleAr: lesson.titleAr,
          descriptionEn: lesson.descriptionEn,
          descriptionAr: lesson.descriptionAr,
          lessonType: lesson.lessonType,
          durationSec: lesson.durationSec,
          sortOrder: lesson.sortOrder,
          isPreview: lesson.isPreview,
          progressSec: progressByLesson.get(lesson.id)?.progressSec ?? 0,
          completed: progressByLesson.get(lesson.id)?.completed ?? false,
          locked: isLocked(lesson.id),
          // Its exam, or null. Passing it opens the next lesson.
          exam: lessonExamView(lesson),
          // Open to the learner, but only after paying.
          paymentRequired: hasAccess && !paid && !lesson.isPreview,
          // The learner may watch it now (the player then asks for a signed,
          // short-lived URL at GET /lessons/:id/playback).
          playable:
            (lesson.contentUrl !== null || lesson.contentMediaId !== null) &&
            hasAccess &&
            !isLocked(lesson.id) &&
            (paid || lesson.isPreview),
          // The stored video address is private: only the people who edit the
          // course get it (the lesson form needs it). Learners never do.
          contentUrl: manages ? lesson.contentUrl : null,
          contentMediaId: manages ? lesson.contentMediaId : null,
          // processing / ready / failed, while the uploaded file is handled.
          contentStatus: manages ? contentStatus(lesson) : null,
        })),
      })),
    };
  }

  // A new cover or intro video replaces the old one, whose files are deleted.
  async update(
    id: number,
    user: JwtPayload,
    dto: UpdateCourseDto,
    files: CourseUploads = {},
  ) {
    const current = await this.access.courseForManage(id, user);
    const course = await this.withFiles(files, dto, user, (fileFields) =>
      this.prisma.course.update({
        where: { id },
        include: {
          thumbnailMedia: {
            select: { key: true, status: true, variants: true },
          },
        },
        data: {
          titleEn: dto.titleEn,
          titleAr: dto.titleAr,
          descriptionEn: dto.descriptionEn,
          descriptionAr: dto.descriptionAr,
          price: dto.price,
          currency: dto.currency,
          status: dto.status,
          ...fileFields,
        },
      }),
    );
    const replaced = [
      course.thumbnailMediaId !== current.thumbnailMediaId
        ? current.thumbnailMediaId
        : null,
      course.introVideoMediaId !== current.introVideoMediaId
        ? current.introVideoMediaId
        : null,
    ];
    for (const mediaId of replaced) {
      if (mediaId) {
        await this.media.removeIfUnused(mediaId).catch(() => undefined);
      }
    }
    return this.present(course);
  }

  async remove(id: number, user: JwtPayload): Promise<void> {
    await this.access.courseForManage(id, user);
    await this.prisma.course.update({
      where: { id },
      data: { isDeleted: true },
    });
  }
}
