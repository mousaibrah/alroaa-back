import type { ReviewQuestion } from './grading.types.js';

// The graded snapshot saved with the attempt.
export interface StoredResult {
  examTitleEn: string;
  examTitleAr: string;
  courseId: number;
  // The lesson of a lesson exam (missing in results stored before lesson exams).
  lessonId?: number | null;
  passingScore: number;
  questions: ReviewQuestion[];
}
